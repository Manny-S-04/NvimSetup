// The verify loop and the server, end to end, with a scripted model and the real dotnet compiler.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runJob } from '../src/job.mjs';
import { startServer } from '../src/server.mjs';
import { tempFixture, hasDotnet, fakeOllama, lineOf } from './helpers.mjs';

const WRONG = '```csharp\nvar from = _accounts.Find(fromId) ?? throw new LedgerException("no");\nvar debit = amount.Negate();\n```';
const RIGHT = '```csharp\nvar from = _accounts.Find(fromId) ?? throw new LedgerException($"Unknown account {fromId}");\n'
  + 'var to = _accounts.Find(toId) ?? throw new LedgerException($"Unknown account {toId}");\n'
  + 'if (from.Currency != amount.Currency || to.Currency != amount.Currency) throw new LedgerException("Currency mismatch");\n'
  + 'if (from.Balance.Subtract(amount).IsNegative) throw new LedgerException("Insufficient funds");\n'
  + 'from.Apply(new Entry(Guid.NewGuid(), from.Id, amount, EntryKind.Debit, _clock.UtcNow, memo));\n'
  + 'to.Apply(new Entry(Guid.NewGuid(), to.Id, amount, EntryKind.Credit, _clock.UtcNow, memo));\n'
  + '_accounts.Save(from);\n_accounts.Save(to);\n```\nNOTE: Account.Apply does not check currency, so Transfer checks it.';

test('verify loop: a compile error is fed back with the real API, the fix is accepted', { skip: !hasDotnet() && 'dotnet not installed' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const line = lineOf(file, 'throw new NotImplementedException();', 1);
  const llm = await fakeOllama([WRONG, RIGHT]);
  try {
    const res = await runJob({ file, root: dir, startLine: line, endLine: line, prompt: 'Implement Transfer', options: { ollamaUrl: llm.url, model: 'fake' } });
    assert.equal(res.verified, true);
    assert.equal(res.attempts, 2);
    assert.match(res.code, /^ {8}var from = _accounts\.Find/);
    assert.deepEqual(res.notes, ['Account.Apply does not check currency, so Transfer checks it.']);
    // The second request carried the compiler error and Money's real members.
    const feedback = llm.requests[1].messages.at(-1).content;
    assert.match(feedback, /CS1061/);
    assert.match(feedback, /public Money Subtract\(Money other\);/);
    // The user's file was not touched; only the shadow copy was compiled.
    assert.match(fs.readFileSync(file, 'utf8'), /throw new NotImplementedException\(\);/);
  } finally { llm.close(); }
});

test('verify loop: errors that already existed in the user\'s code do not count', { skip: !hasDotnet() && 'dotnet not installed' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  // The user is mid-edit somewhere else: BalanceAt does not compile.
  const text = fs.readFileSync(file, 'utf8').replace('public Money BalanceAt(Guid accountId, DateTimeOffset at)\n    {\n        throw new NotImplementedException();',
    'public Money BalanceAt(Guid accountId, DateTimeOffset at)\n    {\n        return notWrittenYet;');
  assert.notEqual(text, fs.readFileSync(file, 'utf8'));
  const line = text.split('\n').findIndex(l => l.includes('throw new NotImplementedException();'));
  const llm = await fakeOllama([RIGHT]);
  try {
    const res = await runJob({ file, root: dir, text, startLine: line, endLine: line, prompt: 'Implement Transfer', options: { ollamaUrl: llm.url, model: 'fake' } });
    assert.equal(res.verified, true, JSON.stringify(res.remainingErrors));
    assert.equal(res.attempts, 1);
  } finally { llm.close(); }
});

test('whole-method rewrite is accepted by widening the region', { skip: !hasDotnet() && 'dotnet not installed' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const line = lineOf(file, 'throw new NotImplementedException();', 1);
  const whole = '```csharp\npublic void Transfer(Guid fromId, Guid toId, Money amount, string memo)\n{\n' + RIGHT.split('\n').slice(1, 9).join('\n') + '\n}\n```';
  const llm = await fakeOllama([whole]);
  try {
    const res = await runJob({ file, root: dir, startLine: line, endLine: line, prompt: 'Implement Transfer', options: { ollamaUrl: llm.url, model: 'fake' } });
    assert.equal(res.verified, true, JSON.stringify(res.remainingErrors));
    assert.equal(res.startLine, lineOf(file, 'public void Transfer'));
    assert.match(res.originalRegion, /^    public void Transfer[\s\S]*NotImplementedException[\s\S]*\}$/);
  } finally { llm.close(); }
});

test('no check available: returns the first answer, unverified', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const llm = await fakeOllama([RIGHT]);
  try {
    const res = await runJob({ file, root: dir, startLine: 5, endLine: 4, prompt: 'x', options: { ollamaUrl: llm.url, model: 'fake', check: false } });
    assert.equal(res.verified, null);
    assert.equal(res.attempts, 1);
    assert.equal(llm.requests[0].think, false);
    assert.equal(llm.requests[0].options.num_ctx, 16384);
  } finally { llm.close(); }
});

test('server: queue a job, poll it, get the result', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const llm = await fakeOllama([RIGHT]);
  const port = 17000 + Math.floor(Math.random() * 1000);
  const srv = await startServer({ port });
  try {
    const post = await fetch(`http://127.0.0.1:${port}/jobs`, { method: 'POST', body: JSON.stringify({ file, root: dir, startLine: 3, endLine: 2, prompt: 'x', options: { ollamaUrl: llm.url, model: 'fake', check: false } }) });
    assert.equal(post.status, 202);
    const { id } = await post.json();
    let job;
    for (let i = 0; i < 100; i++) {
      job = await (await fetch(`http://127.0.0.1:${port}/jobs/${id}`)).json();
      if (job.status === 'done' || job.status === 'failed') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(job.status, 'done', job.error);
    assert.match(job.result.code, /_accounts\.Find/);
    const list = await (await fetch(`http://127.0.0.1:${port}/jobs`)).json();
    assert.equal(list[0].id, id);
  } finally { srv.close(); llm.close(); }
});

test('expand: cursor on a line replaces the whole declaration, not inserts next to it', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/pixels.ts');
  fs.writeFileSync(file, 'let pixelArray: number[][] = Array.from({ length: 800 }, () => Array(600).fill(0));\n\nfunction drawPixel(x: number, y: number, color: number): void {\n    pixelArray[x][y] = color;\n}\n');
  const llm = await fakeOllama(['```ts\nfunction drawPixel(x: number, y: number, color: number): void {\n    pixelArray[y * 800 + x] = color;\n}\n```']);
  try {
    const res = await runJob({ file, root: dir, startLine: 3, endLine: 3, expand: true, prompt: 'use a 1D array', options: { ollamaUrl: llm.url, model: 'fake', check: false } });
    assert.equal(res.startLine, 2);
    assert.equal(res.endLine, 4);
    assert.equal(res.requestedStartLine, 3);
    assert.match(llm.requests[0].messages[1].content, />>> REGION START[^\n]*\nfunction drawPixel[\s\S]*\n}\n\/\/ <<< REGION END/);
  } finally { llm.close(); }
});

test('dropped code: a rewrite that silently loses a declaration or export is sent back', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/pixels.ts');
  const src = 'let pixelArray: number[][] = [];\n\nfunction drawPixel(x: number, y: number, c: number): void {\n    pixelArray[x][y] = c;\n}\n\nfunction clear(): void {}\n\nexport { drawPixel };\n';
  fs.writeFileSync(file, src);
  const lossy = '```ts\nlet pixelArray: number[] = [];\n\nfunction drawPixel(x: number, y: number, c: number): void {\n    pixelArray[y * 800 + x] = c;\n}\n```';
  const full = '```ts\nlet pixelArray: number[] = [];\n\nfunction drawPixel(x: number, y: number, c: number): void {\n    pixelArray[y * 800 + x] = c;\n}\n\nfunction clear(): void {}\n\nexport { drawPixel };\n```';
  const llm = await fakeOllama([lossy, full]);
  try {
    const res = await runJob({ file, root: dir, startLine: 0, endLine: 8, prompt: 'make pixelArray 1D', options: { ollamaUrl: llm.url, model: 'fake', check: false } });
    assert.equal(res.attempts, 2);
    assert.match(llm.requests[1].messages.at(-1).content, /removed `clear`, the line `export \{ drawPixel \};`/);
    assert.match(res.code, /export \{ drawPixel \};/);
    // Asking for a removal is allowed.
    const ok = await runJob({ file, root: dir, startLine: 0, endLine: 8, prompt: 'remove clear and the export', options: { ollamaUrl: llm.url, model: 'fake', check: false } });
    assert.equal(ok.attempts, 1);
  } finally { llm.close(); }
});

test('rules: ~/.pair/rules.md and <repo>/.pair/rules.md are added to the system prompt', async () => {
  const dir = tempFixture();
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'rules.md'), '- GLOBAL RULE: no busy waiting');
  fs.mkdirSync(path.join(dir, '.pair'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.pair', 'rules.md'), '- REPO RULE: readonly _camelCase fields');
  const llm = await fakeOllama(['PLAN: assign\n```csharp\nvar x = 1;\n```']);
  try {
    const res = await runJob({ file: path.join(dir, 'src/LedgerService.cs'), root: dir, startLine: 5, endLine: 4, prompt: 'x', options: { ollamaUrl: llm.url, model: 'fake', check: false } });
    const sys = llm.requests[0].messages[0].content;
    assert.match(sys, /GLOBAL RULE: no busy waiting/);
    assert.match(sys, /REPO RULE: readonly _camelCase fields/);
    assert.equal(res.plan, 'assign');
  } finally { llm.close(); }
});

test('server: /complete returns a cleaned inline suggestion', async () => {
  const dir = tempFixture();
  const llm = await fakeOllama(['_accounts = accounts;\n    }']);
  const port = 17000 + Math.floor(Math.random() * 1000);
  const srv = await startServer({ port });
  try {
    const text = 'class Svc\n{\n    private readonly IAccountRepository _accounts;\n    public Svc(IAccountRepository accounts)\n    {\n        \n    }\n}\n';
    const r = await fetch(`http://127.0.0.1:${port}/complete`, { method: 'POST', body: JSON.stringify({ file: path.join(dir, 'src/Svc.cs'), root: dir, text, line: 5, col: 8, options: { ollamaUrl: llm.url, model: 'fake', completeFamily: 'qwen' } }) });
    const data = await r.json();
    assert.equal(data.text, '_accounts = accounts;');
    assert.equal(llm.requests[0].raw, true);
    assert.match(llm.requests[0].prompt, /<\|fim_middle\|>$/);
  } finally { srv.close(); llm.close(); }
});

test('non-async Task method: the model is told to add async and the whole-method rewrite is accepted (no Task.Run)', { skip: !hasDotnet() && 'dotnet not installed' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const src = fs.readFileSync(file, 'utf8').replace('    public void Deposit(',
    '    public Task<int> CountAsync()\n    {\n        throw new NotImplementedException();\n    }\n\n    public void Deposit(');
  fs.writeFileSync(file, src);
  const line = lineOf(file, 'public Task<int> CountAsync()') + 2;
  const whole = '```csharp\npublic async Task<int> CountAsync()\n{\n    await Task.Yield();\n    return 1;\n}\n```';
  const llm = await fakeOllama([whole]);
  try {
    const res = await runJob({ file, root: dir, startLine: line, endLine: line, prompt: 'return 1', options: { ollamaUrl: llm.url, model: 'fake' } });
    assert.match(llm.requests[0].messages[1].content, /not `async`[\s\S]*Never use Task\.Run/);
    assert.equal(res.verified, true, JSON.stringify(res.remainingErrors));
    assert.equal(res.startLine, lineOf(file, 'public Task<int> CountAsync()'));
    assert.match(res.code, /^    public async Task<int> CountAsync\(\)/);
  } finally { llm.close(); }
});

test('server: /learn proposes a rule from a correction, /rules appends it under ## Learned [cs]', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const llm = await fakeOllama(['RULE: Write async methods with `async`/`await` and return results directly; never wrap the body in `Task.Run`.\nSCOPE: cs']);
  const port = 17000 + Math.floor(Math.random() * 1000);
  const srv = await startServer({ port });
  try {
    const p = await (await fetch(`http://127.0.0.1:${port}/learn`, { method: 'POST', body: JSON.stringify({ file, root: dir, feedback: "don't return a Task.Run, just do the work", code: 'return Task.Run(async () => 1);', options: { ollamaUrl: llm.url, model: 'fake' } }) })).json();
    assert.deepEqual(p.scope, ['cs']);
    assert.match(p.rule, /never wrap the body in `Task.Run`/);
    assert.match(llm.requests[0].messages[1].content, /Task\.Run\(async/);
    const add = await (await fetch(`http://127.0.0.1:${port}/rules`, { method: 'POST', body: JSON.stringify({ file, root: dir, rule: p.rule, scope: p.scope, where: 'project' }) })).json();
    assert.equal(add.added, true);
    const again = await (await fetch(`http://127.0.0.1:${port}/rules`, { method: 'POST', body: JSON.stringify({ file, root: dir, rule: p.rule, scope: p.scope, where: 'project' }) })).json();
    assert.equal(again.added, false);
    const text = fs.readFileSync(path.join(dir, '.pair', 'rules.md'), 'utf8');
    assert.match(text, /^## Learned \[cs\]\n- Write async methods/m);
  } finally { srv.close(); llm.close(); }
});

test('unchanged: an answer identical to the marked code is sent back, and never reported as a success', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/amount.ts');
  const src = 'export function tryParse(s: string): boolean {\n    return s.length > 0;\n}\n';
  fs.writeFileSync(file, src);
  const same = '```ts\nexport function tryParse(s: string): boolean {\n    return s.length > 0;\n}\n```';
  const changed = '```ts\nexport function tryParse(s: string): number | null {\n    return s.length > 0 ? Number(s) : null;\n}\n```';
  const llm = await fakeOllama([same, changed]);
  try {
    const res = await runJob({ file, root: dir, startLine: 0, endLine: 2, prompt: 'return the number rather than a bool', options: { ollamaUrl: llm.url, model: 'fake', check: false } });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.match(llm.requests[1].messages.at(-1).content, /identical to the original/);
    assert.match(res.code, /number \| null/);
  } finally { llm.close(); }
  const stubborn = await fakeOllama([same]);
  try {
    const res = await runJob({ file, root: dir, startLine: 0, endLine: 2, prompt: 'return the number rather than a bool', options: { ollamaUrl: stubborn.url, model: 'fake', check: false } });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'unchanged');
    assert.equal(res.code, '');
  } finally { stubborn.close(); }
});

test('outside-only errors: a snippet that compiles but breaks a caller outside the region is accepted, not retried', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/amount.ts');
  // Line 1 is a caller outside the region (lines 2-4, 0-based) that uses the old two-argument signature.
  fs.writeFileSync(file, 'export const n: boolean = tryParse("1", []);\n\nexport function tryParse(s: string, out: number[]): boolean {\n    return s.length > 0;\n}\n');
  // A stand-in compiler: the caller breaks once tryParse takes one argument; `oops` inside the region is an error there.
  const checker = path.join(dir, 'fakecheck.mjs');
  fs.writeFileSync(checker, `import fs from 'node:fs';
const lines = fs.readFileSync('src/amount.ts', 'utf8').split('\\n');
const errs = [];
if (/tryParse\\(s: string\\)/.test(lines.join('\\n')) && lines[0].includes('[]')) errs.push('src/amount.ts(1,27): error TS2554: Expected 1 arguments, but got 2.');
lines.forEach((l, i) => { if (l.includes('oops')) errs.push(\`src/amount.ts(\${i + 1},5): error TS2304: Cannot find name 'oops'.\`); });
console.log(errs.join('\\n')); process.exit(errs.length ? 1 : 0);
`);
  const good = '```ts\nexport function tryParse(s: string): number | null {\n    return s.length > 0 ? Number(s) : null;\n}\n```';
  const broken = '```ts\nexport function tryParse(s: string): number | null {\n    return oops;\n}\n```';
  const opts = url => ({ ollamaUrl: url, model: 'fake', check: `node "${checker}"` });
  const llm = await fakeOllama([good]);
  try {
    const res = await runJob({ file, root: dir, startLine: 2, endLine: 4, prompt: 'return the number rather than a bool', options: opts(llm.url) });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 1);
    assert.equal(res.outsideOnly, true);
    assert.equal(res.verified, false);
    assert.equal(res.remainingErrors.length, 1);
    assert.equal(res.remainingErrors[0].inRegion, false);
  } finally { llm.close(); }
  // An error inside the region is still fed back and retried.
  const llm2 = await fakeOllama([broken, good]);
  try {
    const res = await runJob({ file, root: dir, startLine: 2, endLine: 4, prompt: 'return the number rather than a bool', options: opts(llm2.url) });
    assert.equal(res.attempts, 2);
    assert.match(llm2.requests[1].messages.at(-1).content, /Cannot find name 'oops'/);
    assert.equal(res.outsideOnly, true);
  } finally { llm2.close(); }
});

test('server: POST /shutdown cancels running and queued jobs, answers, then frees the port', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  // A model that never answers: the first job is guaranteed to still be running (and the second queued)
  // when we shut down. A busy-waiting fake would block this process's event loop and make it racy.
  const hang = http.createServer(() => {});
  await new Promise(r => hang.listen(0, '127.0.0.1', r));
  const llm = { url: `http://127.0.0.1:${hang.address().port}`, close: () => { hang.closeAllConnections(); hang.close(); } };
  const port = 17000 + Math.floor(Math.random() * 1000);
  const srv = await startServer({ port });
  const closed = new Promise(r => srv.once('close', r));
  try {
    const job = { file, root: dir, startLine: 3, endLine: 2, prompt: 'x', options: { ollamaUrl: llm.url, model: 'fake', check: false } };
    for (let i = 0; i < 2; i++) await fetch(`http://127.0.0.1:${port}/jobs`, { method: 'POST', body: JSON.stringify(job) });
    const res = await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, cancelled: 2 });
    await closed;
    await assert.rejects(fetch(`http://127.0.0.1:${port}/health`), 'port is free after shutdown');
  } finally { srv.close(); llm.close(); }
});

test('server: `pair serve` exits after POST /shutdown', async () => {
  tempFixture();
  const port = 17000 + Math.floor(Math.random() * 1000);
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/pair.mjs');
  const proc = spawn(process.execPath, [bin, 'serve', '--port', String(port)], { env: process.env, stdio: 'ignore' });
  const exited = new Promise(r => proc.once('exit', code => r(code)));
  try {
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false);
      if (!up) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(up, 'server came up');
    const body = await (await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST' })).json();
    assert.deepEqual(body, { ok: true, cancelled: 0 });
    assert.equal(await Promise.race([exited, new Promise(r => setTimeout(() => r('still running'), 5000))]), 0);
  } finally { proc.kill(); }
});

// Review step (review.mjs). check: false keeps these independent of dotnet: the review runs on any accepted answer.
const QUIET = '```csharp\npublic IReadOnlyList<Entry> Statement(Guid accountId, DateTimeOffset from, DateTimeOffset to)\n{\n'
  + '    Account? account = _accounts.Find(accountId);\n    if (account is null) return Array.Empty<Entry>();\n'
  + '    return account.Entries.Where(e => e.At >= from && e.At <= to).OrderBy(e => e.At).ToList();\n}\n```';
const LOUD = '```csharp\npublic IReadOnlyList<Entry> Statement(Guid accountId, DateTimeOffset from, DateTimeOffset to)\n{\n'
  + '    Account account = _accounts.Find(accountId) ?? throw new LedgerException($"Unknown account {accountId}");\n'
  + '    return account.Entries.Where(e => e.At >= from && e.At <= to).OrderBy(e => e.At).ToList();\n}\n```';
const isReview = req => req.messages[0].content.startsWith('You review ONE new piece of code');
const statementJob = (dir, llm, extra = {}) => {
  const file = path.join(dir, 'src/LedgerService.cs');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const at = lines.lastIndexOf('}');
  return runJob({ file, root: dir, startLine: at, endLine: at - 1, prompt: 'Add Statement(accountId, from, to): entries in range, oldest first', options: { ollamaUrl: llm.url, model: 'fake', check: false, ...extra } });
};

test('review: a mismatch with the file (quoted from it) is sent back once and the fix is accepted', async () => {
  const dir = tempFixture();
  let gen = 0;
  const llm = await fakeOllama(req => isReview(req)
    ? 'ISSUE: throw LedgerException for an unknown account instead of returning empty | LOCAL: var account = _accounts.Find(accountId) ?? throw new LedgerException($"Unknown account {accountId}");'
    : (gen++ === 0 ? QUIET : LOUD));
  try {
    const res = await statementJob(dir, llm);
    assert.equal(res.attempts, 2);
    assert.match(res.code, /throw new LedgerException/);
    assert.deepEqual(res.reviewIssues, []);
    assert.equal(llm.requests.length, 4, 'generate, two review questions, generate again (the revision is not reviewed again)');
    // The review saw the new code marked inside the real file.
    assert.match(llm.requests[1].messages[1].content, />>> NEW CODE START\n[\s\S]*Array\.Empty<Entry>[\s\S]*<<< NEW CODE END/);
    assert.match(llm.requests[1].messages[1].content, /public void Deposit/);
    assert.equal(llm.requests[1].options.temperature, 0);
    // The send-back names the change and the house way.
    assert.match(llm.requests[3].messages.at(-1).content, /throw LedgerException for an unknown account[\s\S]*the file already does: `var account = _accounts\.Find/);
  } finally { llm.close(); }
});

test('review: the reviewer gets the rules the code was written under, and they beat the file on style', async () => {
  const dir = tempFixture();
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'rules.md'), '## C# [cs]\n- Explicit types everywhere.\n\n## Rust [rs]\n- No unwrap.\n');
  const llm = await fakeOllama(req => isReview(req) ? 'OK' : LOUD);
  try {
    await statementJob(dir, llm);
    const [failure, system] = llm.requests.filter(isReview).map(r => r.messages[0].content);
    assert.doesNotMatch(failure, /Explicit types/, 'failure handling is judged without the rules');
    assert.match(system, /They beat the existing code[\s\S]*Explicit types everywhere/);
    assert.doesNotMatch(system, /No unwrap/, 'only the rules for this language');
  } finally { llm.close(); }
});

test('review: an issue whose quote is not in the file is dropped, and OK means no retry', async () => {
  const dir = tempFixture();
  const made = await fakeOllama(req => isReview(req) ? 'ISSUE: use a for loop | LOCAL: for (int i = 0; i < entries.Count; i++)' : QUIET);
  try {
    const res = await statementJob(dir, made);
    assert.equal(res.attempts, 1);
    assert.equal(made.requests.length, 3);
    assert.deepEqual(res.reviewIssues, []);
  } finally { made.close(); }
  const ok = await fakeOllama(req => isReview(req) ? 'OK' : QUIET);
  try {
    assert.equal((await statementJob(dir, ok)).attempts, 1);
    assert.equal(ok.requests.length, 3);
  } finally { ok.close(); }
});

test('review: review: false skips it; an unresolved mismatch is reported as a note; a failed review call does not block', async () => {
  const dir = tempFixture();
  const off = await fakeOllama([QUIET]);
  try {
    assert.equal((await statementJob(dir, off, { review: false })).attempts, 1);
    assert.equal(off.requests.length, 1);
  } finally { off.close(); }
  // The model answers the send-back with the same code: the result keeps the finding as a note.
  const stubborn = await fakeOllama(req => isReview(req)
    ? 'ISSUE: throw LedgerException for an unknown account | LOCAL: ?? throw new LedgerException($"Unknown account {accountId}");' : QUIET);
  try {
    const res = await statementJob(dir, stubborn);
    assert.match(res.code, /Array\.Empty<Entry>/);
    assert.equal(res.reviewIssues.length, 1);
    assert.ok(res.notes.some(n => /^review: throw LedgerException/.test(n)), JSON.stringify(res.notes));
  } finally { stubborn.close(); }
  // Review reply is garbage (no ISSUE lines): treated as OK.
  const junk = await fakeOllama(req => isReview(req) ? 'Looks great to me!' : QUIET);
  try {
    const res = await statementJob(dir, junk);
    assert.equal(res.attempts, 1);
    assert.equal(res.ok, true);
  } finally { junk.close(); }
});

test('review: if the revision no longer compiles, the verified answer is kept, with the finding as a note', { skip: !hasDotnet() && 'dotnet not installed' }, async () => {
  const dir = tempFixture();
  let gen = 0;
  const broken = '```csharp\npublic IReadOnlyList<Entry> Statement(Guid accountId, DateTimeOffset from, DateTimeOffset to)\n{\n    return notAThing;\n}\n```';
  const llm = await fakeOllama(req => isReview(req)
    ? 'ISSUE: throw LedgerException for an unknown account | LOCAL: ?? throw new LedgerException($"Unknown account {accountId}");'
    : (gen++ === 0 ? QUIET : broken));
  try {
    const res = await statementJob(dir, llm, { check: null, maxAttempts: 2 });
    assert.equal(res.verified, true, JSON.stringify(res.remainingErrors));
    assert.match(res.code, /Array\.Empty<Entry>/);
    assert.ok(res.notes.some(n => /^review: throw LedgerException/.test(n)), JSON.stringify(res.notes));
  } finally { llm.close(); }
});
