// Codex as a provider, the list the picker shows, and remembering what was picked.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tempFixture, fakeOllama, fakeCodex } from './helpers.mjs';
import { loadConfig, savePicked } from '../src/config.mjs';
import { listChoices, resolveProvider, forgetReachability } from '../src/providers.mjs';
import { launchSpec, parseEvents, execArgs } from '../src/codex.mjs';
import { chat } from '../src/llm.mjs';
import { runJob } from '../src/job.mjs';
import { startServer } from '../src/server.mjs';

test('codex: a job goes through `codex exec`, prompt on stdin, read-only, with the picked model', async () => {
  tempFixture(); forgetReachability();
  const codex = fakeCodex();
  try {
    savePicked('chat', { provider: 'codex', model: 'gpt-a' });
    const out = await chat(loadConfig(null), [{ role: 'system', content: 'RULES' }, { role: 'user', content: 'say "hi" & ünï' }]);
    assert.equal(out.content, '```cs\nreturn 7;\n```');
    assert.deepEqual([out.provider, out.model, out.promptTokens, out.outputTokens], ['codex', 'gpt-a', 11, 7]);
    const [{ args, input }] = codex.calls();
    assert.match(input, /<instructions>\nRULES\n<\/instructions>\n\n<request>\nsay "hi" & ünï\n<\/request>/);
    assert.equal(args[args.indexOf('--sandbox') + 1], 'read-only');
    assert.equal(args[args.indexOf('-m') + 1], 'gpt-a');
  } finally { codex.close(); }
});

test('codex: not logged in, not installed and out of quota all ask for another provider', async () => {
  tempFixture(); forgetReachability();
  const cfg = loadConfig(null, { provider: 'codex' });
  const out = fakeCodex({ loggedIn: false });
  try { await assert.rejects(resolveProvider(cfg), e => e.needsProvider && /codex login/.test(e.message)); } finally { out.close(); }
  forgetReachability();
  const before = process.env.PATH;
  process.env.PATH = os.tmpdir();
  try { await assert.rejects(resolveProvider(cfg), e => e.needsProvider && /not installed/.test(e.message)); } finally { process.env.PATH = before; }
  forgetReachability();
  const quota = fakeCodex({ fail: "You've hit your usage limit." });
  try { await assert.rejects(chat(cfg, [{ role: 'user', content: 'x' }]), e => e.needsProvider && /usage limit/.test(e.message)); } finally { quota.close(); }
});

test('codex: picking it for jobs leaves ghost text on the local model', async () => {
  tempFixture(); forgetReachability();
  const codex = fakeCodex(), llm = await fakeOllama(['x']);
  try {
    savePicked('chat', { provider: 'codex', model: null });
    const cfg = loadConfig(null, { ollamaUrl: llm.url, model: 'fake' });
    assert.equal((await resolveProvider(cfg, 'chat')).name, 'codex');
    const ghost = await resolveProvider(cfg, 'complete');
    assert.deepEqual([ghost.type, ghost.model], ['ollama', 'fake']);
  } finally { codex.close(); llm.close(); }
});

test('codex: npm\'s Windows shim is replaced by the script it wraps; odd model names are refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-shim-'));
  const script = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, '');
  assert.deepEqual(launchSpec(path.join(dir, 'codex.cmd'), ['exec']), { file: process.execPath, args: [script, 'exec'], shell: false });
  assert.deepEqual(launchSpec(path.join(dir, 'codex.exe'), ['exec']).shell, false);
  assert.throws(() => execArgs({ model: 'a" & calc' }, dir), /not a valid model/);
  assert.equal(parseEvents('noise\n{"type":"error","message":"boom"}\n').error, 'boom');
});

test('choices: Ollama models and Codex in one list, the one in use first; ghost text never offers Codex', async () => {
  tempFixture(); forgetReachability();
  const llm = await fakeOllama(['x']);
  const cfg = loadConfig(null, { ollamaUrl: llm.url, model: 'fake' });
  let codex = fakeCodex();
  try {
    const rows = await listChoices(cfg, 'chat');
    assert.deepEqual(rows.map(r => r.label), ['fake', 'codex default model', 'gpt-a', 'gpt-b']);
    assert.deepEqual(rows.map(r => r.current), [true, false, false, false]);
    assert.match(rows[1].detail, /sends code to OpenAI/);
    assert.deepEqual((await listChoices(cfg, 'complete')).map(r => r.label), ['fake']);
    codex.close();
    codex = fakeCodex({ loggedIn: false });
    assert.deepEqual((await listChoices(cfg, 'chat')).at(-1).setup, ['codex', 'login']);
  } finally { codex.close(); llm.close(); }
});

test('server: /use remembers the choice without touching config.json, and null forgets it', async () => {
  tempFixture(); forgetReachability();
  const llm = await fakeOllama(['x']), codex = fakeCodex();
  const file = path.join(process.env.PAIR_HOME, 'config.json');
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ollamaUrl: llm.url, model: 'fake' }));
  const port = 17000 + Math.floor(Math.random() * 900);
  const srv = await startServer({ port });
  const use = async body => (await fetch(`http://127.0.0.1:${port}/use`, { method: 'POST', body: JSON.stringify(body) })).json();
  const provider = async () => (await (await fetch(`http://127.0.0.1:${port}/health`)).json()).provider;
  try {
    assert.equal(await provider(), 'default');
    assert.deepEqual(await use({ purpose: 'chat', provider: 'codex', model: 'gpt-b' }), { ok: true });
    assert.equal(await provider(), 'codex');
    assert.match((await use({ purpose: 'complete', provider: 'codex' })).error, /cannot do ghost text/);
    assert.match((await use({ purpose: 'chat', provider: 'nope' })).error, /unknown provider nope/);
    await use({ purpose: 'chat', provider: null });
    assert.equal(await provider(), 'default');
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify({ ollamaUrl: llm.url, model: 'fake' }));
  } finally { srv.close(); llm.close(); codex.close(); }
});

test('codex: a job is one call; the review runs only when its provider entry asks for it', async () => {
  const dir = tempFixture(); forgetReachability();
  const job = extra => runJob({ file: path.join(dir, 'src/LedgerService.cs'), root: dir, startLine: 16, endLine: 15, prompt: 'x', options: { provider: 'codex', check: false, ...extra } });
  const codex = fakeCodex({ reply: '```cs\n// seven\n```' });
  try {
    await job();
    assert.equal(codex.calls().length, 1);
    await job({ providers: { codex: { type: 'codex', review: true } } });
    assert.equal(codex.calls().length, 4);
  } finally { codex.close(); }
});
