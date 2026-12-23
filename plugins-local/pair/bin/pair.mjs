#!/usr/bin/env node
// pair: a local pair-programmer. See README.md.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { runJob } from '../src/job.mjs';
import { buildContext, splitLines } from '../src/context.mjs';
import { loadConfig, findRoot, loadRules } from '../src/config.mjs';
import { userMessage, systemPrompt } from '../src/prompt.mjs';
import { applyRegion } from '../src/output.mjs';
import { startServer } from '../src/server.mjs';
import { runBench, runReviewBench } from '../src/bench.mjs';
import { ollamaHealth, allProvidersHealth } from '../src/llm.mjs';

const USAGE = `pair - local pair programmer (Ollama, any OpenAI-compatible server, or the Codex CLI)

  pair ask <file> --line N[-M] --prompt "..." [--apply] [--json] [--provider P] [--model M] [--no-check]
      Generate code for lines N..M (1-based, replaced) or at line N (inserted before it) and print it.
      --apply writes it into the file (only if the file did not change meanwhile).
      --expand widens --line N to the whole function/statement on that line (what the editor does).
  pair context <file> --line N[-M] --prompt "..."    Print exactly what the model would be sent.
  pair serve [--port 7777] [--detach]                Run the job server (for the editor plugin).
                                                     --detach: start it in the background and return once it answers.
  pair submit <file> --line N[-M] --prompt "..."     Queue a job on the running server, print its id.
  pair result <id>                                   Show a job's status/result from the server.
  pair bench [--provider P] [--model M]              Run the built-in C# tasks to compare models.
  pair bench --review [--provider P] [--model M]     Test only the review step, on fixed answers.
  pair doctor                                        Check every provider, its models and the check command.
  pair rules <file>                                  Show the rules that apply to that file (global + project).
  pair learn <file> "correction" [--global] [-y]     Turn a correction into a rule and add it (asks first unless -y).
`;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    line: { type: 'string', short: 'l' }, prompt: { type: 'string', short: 'p' }, apply: { type: 'boolean' },
    json: { type: 'boolean' }, model: { type: 'string', short: 'm' }, provider: { type: 'string' }, root: { type: 'string' }, port: { type: 'string' },
    'no-check': { type: 'boolean' }, detach: { type: 'boolean' }, global: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, expand: { type: 'boolean' }, review: { type: 'boolean' }, attempts: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  },
});
const [cmd, arg] = positionals;

function region(spec) {
  const m = String(spec || '').match(/^(\d+)(?:-(\d+))?$/);
  if (!m) fail('--line N or --line N-M is required (1-based)');
  const start = Number(m[1]) - 1;
  return m[2] ? { startLine: start, endLine: Number(m[2]) - 1 } : { startLine: start, endLine: start - 1 };
}
function fail(msg) { console.error(msg); process.exit(2); }
function overrides() {
  return { provider: o.provider, model: o.model, check: o['no-check'] ? false : undefined, maxAttempts: o.attempts ? Number(o.attempts) : undefined };
}
function request() {
  if (!arg) fail('a file is required');
  if (!o.prompt) fail('--prompt is required');
  const file = path.resolve(arg);
  return { file, root: o.root, prompt: o.prompt, expand: o.expand, ...region(o.line), options: overrides() };
}
async function server(pathname, init) {
  const port = Number(o.port || loadConfig(null).port);
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, init).catch(() => fail(`No pair server on port ${port}. Start it with: pair serve`));
  return res.json();
}

if (!cmd || o.help) { console.log(USAGE); process.exit(0); }

if (cmd === 'ask') {
  const req = request();
  const before = fs.readFileSync(req.file, 'utf8');
  const res = await runJob(req, { onProgress: m => { if (!o.json) console.error(`.. ${m}`); } });
  if (o.json) console.log(JSON.stringify(res, null, 2));
  else {
    console.log(res.code);
    for (const n of res.notes) console.log(`NOTE: ${n}`);
    const v = res.verified === true ? 'compiles (verified)' : res.outsideOnly ? `snippet compiles; update ${res.remainingErrors.length} place(s) outside it` : res.verified === false ? `NOT verified: ${res.remainingErrors.length} new error(s)` : 'not verified (no check command)';
    console.error(`-- ${v}; ${res.attempts} attempt(s), ${res.seconds}s, ${res.model}`);
    for (const e of res.remainingErrors.slice(0, 5)) console.error(`   ${e.code} ${e.message}`);
  }
  if (o.apply && res.ok) {
    const now = fs.readFileSync(req.file, 'utf8');
    if (now !== before) fail('File changed while generating; not applied.');
    const lines = splitLines(now);
    fs.writeFileSync(req.file, applyRegion(lines, res.startLine, res.endLine, res.code.split('\n')).join(now.includes('\r\n') ? '\r\n' : '\n'));
    console.error(`-- applied to ${req.file}`);
  }
  process.exit(res.ok ? 0 : 1);
} else if (cmd === 'context') {
  const req = request();
  const root = path.resolve(req.root || findRoot(req.file));
  const cfg = loadConfig(root, req.options);
  const text = fs.readFileSync(req.file, 'utf8');
  const readFile = rel => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
  const ctx = await buildContext({ root, file: req.file, text, startLine: req.startLine, endLine: req.endLine, prompt: req.prompt, contextTokens: cfg.contextTokens, readFile });
  console.log(`=== SYSTEM ===\n${systemPrompt(loadRules(root, req.file))}\n\n=== USER ===\n${userMessage(ctx, req.prompt)}\n\n=== STATS ===\n${JSON.stringify(ctx.stats, null, 2)}`);
} else if (cmd === 'learn') {
  const feedback = positionals.slice(2).join(' ');
  if (!arg || !feedback) fail('usage: pair learn <file> "what it should do differently" [--global] [-y]');
  const file = path.resolve(arg);
  const root = o.root || findRoot(file);
  const { proposeRule, appendRule, rulesFile } = await import('../src/learn.mjs');
  const { rule, scope } = await proposeRule(loadConfig(root, overrides()), { feedback, file });
  const target = rulesFile(o.global ? 'global' : 'project', root);
  console.log(`Proposed rule [${scope.join(' ') || 'all'}]: ${rule}\nTarget: ${target}`);
  let ok = o.yes;
  if (!ok) {
    const rl = (await import('node:readline/promises')).createInterface({ input: process.stdin, output: process.stdout });
    ok = /^y/i.test(await rl.question('Add it? [y/N] '));
    rl.close();
  }
  if (ok) { const r = appendRule(target, rule, scope); console.log(r.added ? 'Added.' : 'Already there.'); }
} else if (cmd === 'rules') {
  if (!arg) fail('a file is required: pair rules src/Foo.cs');
  const file = path.resolve(arg);
  console.log(loadRules(o.root || findRoot(file), file) || '(no rules apply: create ~/.pair/rules.md)');
} else if (cmd === 'serve' && o.detach) {
  await serveDetached();
} else if (cmd === 'serve') {
  const srv = await startServer({ port: o.port ? Number(o.port) : undefined });
  // After POST /shutdown the port is already free; exit even if an aborted job left a timer or child behind.
  srv.on('close', () => process.exit(0));
} else if (cmd === 'submit') {
  const req = request();
  const r = await server('/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
  console.log(JSON.stringify(r));
} else if (cmd === 'result') {
  console.log(JSON.stringify(await server(`/jobs/${arg}`), null, 2));
} else if (cmd === 'bench') {
  await (o.review ? runReviewBench : runBench)({ model: o.model, provider: o.provider });
} else if (cmd === 'doctor') {
  const root = path.resolve(o.root || process.cwd());
  const cfg = loadConfig(root, overrides());
  for (const p of await allProvidersHealth(cfg)) {
    const where = `${p.name} (${p.type}) ${p.url}`;
    if (!p.ok) { console.log(`${where}: NOT reachable - ${p.error}`); continue; }
    const fix = p.type === 'ollama' ? `ollama pull ${p.model}` : 'check the model name on that server';
    console.log(`${where}: reachable\n  model ${p.model}: ${p.hasModel ? 'available' : `MISSING (${fix})`}` +
      (p.completeModel ? `\n  ghost-text model ${p.completeModel}: ${p.hasCompleteModel ? 'available' : 'MISSING'}` : ''));
  }
  const h = await ollamaHealth(cfg);
  console.log(h.ok ? `Jobs use: ${h.provider} (${h.model})` : `Jobs: no usable provider - ${h.error}`);
  const { detectCheck } = await import('../src/check.mjs');
  console.log(`Check command for ${root}: ${detectCheck(root, cfg.check) || '(none: snippets will not be compile-verified)'}`);
} else {
  console.log(USAGE);
  process.exit(2);
}

// Start the server as its own background process (survives the editor and the terminal), wait until it answers,
// and say why if it does not. The editor uses this, so there is no shell quoting involved on any OS.
async function serveDetached() {
  const { spawn } = await import('node:child_process');
  const { pairHome } = await import('../src/config.mjs');
  const port = o.port ? Number(o.port) : loadConfig(null).port;
  const health = () => fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false);
  if (await health()) { console.log(`pair server already running on port ${port}`); return; }
  fs.mkdirSync(pairHome(), { recursive: true });
  const logFile = path.join(pairHome(), 'server.log');
  const err = fs.openSync(logFile, 'a');
  const args = [process.argv[1], 'serve', ...(o.port ? ['--port', String(port)] : [])];
  const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'ignore', err], windowsHide: true });
  let exited = null;
  child.on('exit', code => { exited = code; });
  child.unref();
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 250));
    if (await health()) { console.log(`pair server started on port ${port} (pid ${child.pid}, log ${logFile})`); process.exit(0); }
    if (exited !== null) break;
  }
  const tail = (() => { try { return fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-8).join('\n'); } catch { return ''; } })();
  console.error(`pair server did not come up on port ${port}${exited !== null ? ` (exited with code ${exited})` : ''}. Last log lines:\n${tail}`);
  process.exit(1);
}
