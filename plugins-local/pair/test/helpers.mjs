import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ledger');

// Each test gets its own copy of the fixture and its own PAIR_HOME, so nothing leaks between tests.
export function tempFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-test-'));
  fs.cpSync(FIXTURE, dir, { recursive: true, filter: s => !/[\\/](bin|obj)([\\/]|$)/.test(s) });
  process.env.PAIR_HOME = path.join(dir, '.pairhome');
  return dir;
}

export function hasDotnet() {
  try { execSync('dotnet --version', { stdio: 'ignore' }); return true; } catch { return false; }
}

// A stand-in for Ollama's /api/chat that returns scripted replies and records every request.
export async function fakeOllama(replies) {
  const requests = [];
  let i = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'fake' }] })); return; }
      const parsed = JSON.parse(body);
      requests.push(parsed);
      const content = typeof replies === 'function' ? replies(parsed, i) : replies[Math.min(i, replies.length - 1)];
      i++;
      if (req.url === '/api/generate') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ response: content, done: true }));
        return;
      }
      // Streamed NDJSON like Ollama: the content in two chunks, then the final stats line.
      res.setHeader('content-type', 'application/x-ndjson');
      const half = Math.floor(content.length / 2);
      res.write(JSON.stringify({ message: { role: 'assistant', content: content.slice(0, half) }, done: false }) + '\n');
      res.write(JSON.stringify({ message: { role: 'assistant', content: content.slice(half) }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 50, total_duration: 1e8 }) + '\n');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, requests, close: () => srv.close() };
}

export function lineOf(file, needle, occurrence = 1) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  let seen = 0;
  for (let i = 0; i < lines.length; i++) if (lines[i].includes(needle) && ++seen === occurrence) return i;
  throw new Error(`"${needle}" not found in ${file}`);
}

// A stand-in for the Codex CLI, first on PATH and laid out like the npm package. Records each `exec` call.
export function fakeCodex({ loggedIn = true, reply = '```cs\nreturn 7;\n```', fail = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-codex-bin-'));
  const calls = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, `#!${process.execPath}
const fs = require('fs'), args = process.argv.slice(2), loggedIn = ${loggedIn}, fail = ${JSON.stringify(fail)};
if (args[0] === '--version') console.log('codex-cli 0.179.0');
else if (args[0] === 'login') { console.error(loggedIn ? 'Logged in using ChatGPT' : 'Not logged in'); process.exitCode = loggedIn ? 0 : 1; }
else if (args[0] === 'debug') console.log(JSON.stringify({ models: [
  { slug: 'gpt-b', display_name: 'B', visibility: 'list', priority: 2 }, { slug: 'secret', visibility: 'hide', priority: 0 },
  { slug: 'gpt-a', display_name: 'A', visibility: 'list', priority: 1 }] }));
else if (args[0] === 'exec') {
  const input = fs.readFileSync(0, 'utf8');
  fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, input }) + '\\n');
  if (fail) { console.log(JSON.stringify({ type: 'turn.failed', error: { message: fail } })); process.exitCode = 1; }
  else for (const e of [{ type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: ${JSON.stringify(reply)} } },
    { type: 'turn.completed', usage: { input_tokens: 11, output_tokens: 7 } }]) console.log(JSON.stringify(e));
}
`);
  if (process.platform === 'win32') fs.writeFileSync(path.join(dir, 'codex.cmd'), '');
  else { fs.chmodSync(script, 0o755); fs.symlinkSync(script, path.join(dir, 'codex')); }
  const before = process.env.PATH;
  process.env.PATH = dir + path.delimiter + before;
  return {
    calls: () => { try { return fs.readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l)); } catch { return []; } },
    close: () => { process.env.PATH = before; },
  };
}
