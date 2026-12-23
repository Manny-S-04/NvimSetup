// `pair bench`: run a few realistic C# tasks against the built-in ledger fixture and report how many
// compile first time / after retries, and how long they take. Use it to pick a model for your GPU.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runJob } from './job.mjs';
import { loadConfig, loadRules, pairHome } from './config.mjs';
import { applyRegion } from './output.mjs';
import { reviewCode } from './review.mjs';

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures', 'ledger');

export const TASKS = [
  { name: 'transfer', file: 'src/LedgerService.cs', find: 'throw new NotImplementedException();', occurrence: 1,
    prompt: 'Implement Transfer: move the amount from one account to the other, recording a debit entry on the source and a credit entry on the destination. Reject unknown accounts, mismatched currencies and insufficient funds.' },
  { name: 'balance-at', file: 'src/LedgerService.cs', find: 'throw new NotImplementedException();', occurrence: 2,
    prompt: "Return the account's balance as of `at`: credits minus debits of the entries at or before `at`, in the account's currency." },
  { name: 'statement (insert)', file: 'src/LedgerService.cs', find: '^}$', insertBefore: true, regex: true,
    prompt: 'Add a public method Statement(Guid accountId, DateTimeOffset from, DateTimeOffset to) returning IReadOnlyList<Entry>: the entries of that account with At between from and to inclusive, oldest first.' },
  { name: 'withdraw (insert)', file: 'src/LedgerService.cs', find: '    public void Transfer', insertBefore: true,
    prompt: 'Add a public Withdraw(Guid accountId, Money amount, string memo) method like Deposit, but as a debit. It must not let the balance go negative.' },
];

function locate(lines, t) {
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const hit = t.regex ? new RegExp(t.find).test(lines[i]) : lines[i].includes(t.find);
    if (hit && ++seen === (t.occurrence || 1)) return t.insertBefore ? { startLine: i, endLine: i - 1 } : { startLine: i, endLine: i };
  }
  throw new Error(`bench task ${t.name}: "${t.find}" not found`);
}

export async function runBench({ model, provider } = {}) {
  try { execSync('dotnet --version', { stdio: 'ignore' }); } catch {
    console.error('pair bench needs the .NET SDK (dotnet) on PATH: the tasks are C# and are verified by compiling.');
    process.exit(2);
  }
  const rows = [];
  for (const t of TASKS) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-bench-'));
    fs.cpSync(FIXTURE, dir, { recursive: true, filter: s => !/[\\/](bin|obj)([\\/]|$)/.test(s) });
    const file = path.join(dir, t.file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    process.stdout.write(`${t.name.padEnd(20)} `);
    try {
      const res = await runJob({ file, root: dir, prompt: t.prompt, ...locate(lines, t), options: { model, provider } });
      rows.push({ task: t.name, verified: res.verified, attempts: res.attempts, seconds: res.seconds, model: res.model });
      console.log(`${res.verified ? 'compiles' : 'FAILED  '}  attempts=${res.attempts}  ${res.seconds}s${res.notes.length ? '  notes: ' + res.notes.join(' | ') : ''}`);
      if (!res.verified) for (const e of res.remainingErrors.slice(0, 2)) console.log(`${''.padEnd(21)}${e.code} ${e.message}`);
    } catch (e) {
      rows.push({ task: t.name, verified: false, error: e.message });
      console.log(`ERROR ${e.message}`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const ok = rows.filter(r => r.verified).length;
  const first = rows.filter(r => r.verified && r.attempts === 1).length;
  const secs = rows.reduce((a, r) => a + (r.seconds || 0), 0);
  console.log(`\n${rows[0]?.model || model}: ${ok}/${rows.length} compile (${first} first try), ${secs}s total, ${Math.round(secs / rows.length)}s per task`);
  console.log('Compiling is the floor, not the bar: read the generated code (pair ask ... prints it) before trusting a model.');
  return rows;
}

// Answers real models gave to the tasks above, with what the review should say about each. `flag`: the finding must
// mention this. null: nothing is wrong, so any finding is a false alarm.
const UNKNOWN = '?? throw new LedgerException($"Unknown account {accountId}");';
export const REVIEW_CASES = [
  { name: 'silent empty list', task: 'statement (insert)', flag: /throw|LedgerException|exception/i, code: `    public IReadOnlyList<Entry> Statement(Guid accountId, DateTimeOffset from, DateTimeOffset to)
    {
        Account? account = _accounts.Find(accountId);
        if (account is null)
        {
            return Array.Empty<Entry>();
        }

        List<Entry> entries = new List<Entry>(account.Entries.Count);
        for (int i = 0; i < account.Entries.Count; i++)
        {
            Entry entry = account.Entries[i];
            if (entry.At >= from && entry.At <= to)
            {
                entries.Add(entry);
            }
        }

        entries.Sort((Entry a, Entry b) => a.At.CompareTo(b.At));
        return entries;
    }` },
  { name: 'explicit type', task: 'withdraw (insert)', flag: null, code: `    public void Withdraw(Guid accountId, Money amount, string memo)
    {
        Account account = _accounts.Find(accountId) ${UNKNOWN}
        if (account.Balance.Subtract(amount).IsNegative)
        {
            throw new LedgerException($"Insufficient funds in account {accountId}");
        }

        account.Apply(new Entry(Guid.NewGuid(), account.Id, amount, EntryKind.Debit, _clock.UtcNow, memo));
        _accounts.Save(account);
    }` },
  { name: 'correct transfer', task: 'transfer', flag: null, code: `        Account fromAccount = _accounts.Find(fromId) ?? throw new LedgerException($"Unknown account {fromId}");
        Account toAccount = _accounts.Find(toId) ?? throw new LedgerException($"Unknown account {toId}");

        if (fromAccount.Currency != amount.Currency || toAccount.Currency != amount.Currency)
        {
            throw new LedgerException("Currency mismatch");
        }

        if (fromAccount.Balance.MinorUnits < amount.MinorUnits)
        {
            throw new LedgerException("Insufficient funds");
        }

        DateTimeOffset at = _clock.UtcNow;
        fromAccount.Apply(new Entry(Guid.NewGuid(), fromAccount.Id, amount, EntryKind.Debit, at, memo));
        toAccount.Apply(new Entry(Guid.NewGuid(), toAccount.Id, amount, EntryKind.Credit, at, memo));

        _accounts.Save(fromAccount);
        _accounts.Save(toAccount);` },
];

// `pair bench --review`: only the review step, on those fixed answers, under your own global rules. No dotnet needed.
// Run it after changing the review prompt or your rules.
export async function runReviewBench({ model, provider } = {}) {
  let right = 0;
  const report = [];
  for (const c of REVIEW_CASES) {
    const task = TASKS.find(t => t.name === c.task);
    const file = path.join(FIXTURE, task.file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    const { startLine, endLine } = locate(lines, task);
    const code = c.code.split('\n');
    process.stdout.write(`${c.name.padEnd(20)} `);
    const rv = await reviewCode(loadConfig(null, { model, provider }), {
      rel: task.file, fence: 'csharp', patchedLines: applyRegion(lines, startLine, endLine, code),
      start: startLine, end: startLine + code.length - 1, prompt: task.prompt, rules: loadRules(null, file),
    });
    const ok = c.flag ? rv.issues.some(i => c.flag.test(i.change)) : !rv.issues.length;
    if (ok) right++;
    const line = `${ok ? 'right' : 'WRONG'}  ${rv.seconds}s  should ${c.flag ? 'object' : 'accept'}; found ${rv.issues.length}`;
    console.log(line);
    report.push(`## ${c.name}: ${line}\n${rv.reply}`);
  }
  const out = path.join(pairHome(), 'review-bench.txt');
  fs.writeFileSync(out, `${new Date().toISOString()} ${provider || 'default choice'} ${model || ''}\n${right}/${REVIEW_CASES.length} right\n\n${report.join('\n\n')}\n`);
  console.log(`\n${right}/${REVIEW_CASES.length} right (what it said: ${out})`);
  return right;
}
