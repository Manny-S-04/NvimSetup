// The Codex CLI as a provider: jobs run through `codex exec` with whatever account `codex login` holds, so a
// ChatGPT plan works and pair never sees a key. Jobs only: Codex has no fill-in-the-middle, so no ghost text.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

// Full path of a command, or null. Windows: Node cannot spawn npm's .cmd shims directly, so the extension matters.
export function findOnPath(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

// How to spawn what findOnPath found. An npm shim is replaced by the script it wraps: no cmd.exe, no quoting.
export function launchSpec(full, args) {
  if (!/\.cmd$/i.test(full)) return { file: full, args, shell: false };
  const script = path.join(path.dirname(full), 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (path.basename(full).toLowerCase() === 'codex.cmd' && fs.existsSync(script)) return { file: process.execPath, args: [script, ...args], shell: false };
  return { file: `"${full}"`, args: args.map(a => `"${a}"`), shell: true };
}

// Resolves to { code, stdout, stderr }; code is null when the command is not installed. Never rejects.
export function runCli(name, args, { input, signal, timeoutMs = 15_000, cwd } = {}) {
  const full = findOnPath(name);
  if (!full) return Promise.resolve({ code: null, stdout: '', stderr: `${name} is not on PATH` });
  const spec = launchSpec(full, args);
  return new Promise(resolve => {
    const child = spawn(spec.file, spec.args, { cwd, shell: spec.shell, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    // The npm package is a node script around the real binary: end both (it passes SIGTERM on; Windows needs /T).
    const kill = () => { process.platform === 'win32' ? spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']) : child.kill('SIGTERM'); };
    const timer = setTimeout(() => { stderr += `\ntimed out after ${Math.round(timeoutMs / 1000)}s`; kill(); }, timeoutMs);
    const done = code => { clearTimeout(timer); signal?.removeEventListener('abort', kill); resolve({ code, stdout, stderr }); };
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    child.on('error', e => { stderr += e.message; done(1); });
    child.on('close', code => done(code ?? 1));
    child.stdin.on('error', () => {}); // it may exit before reading its input
    child.stdin.end(input ?? '');
  });
}

let statusCache = null; // { value, at }
export function forgetCodexStatus() { statusCache = null; }

// { installed, loggedIn, models: [{ slug, name }] }, cached for a minute.
export async function codexStatus() {
  if (statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value;
  const [version, login, catalog] = await Promise.all([
    runCli('codex', ['--version']), runCli('codex', ['login', 'status']), runCli('codex', ['debug', 'models']),
  ]);
  // `debug models` is marked experimental: without it there is still Codex's own default model.
  let models = [];
  try {
    models = JSON.parse(catalog.stdout).models.filter(m => m.visibility === 'list')
      .sort((a, b) => a.priority - b.priority).map(m => ({ slug: m.slug, name: m.display_name || m.slug }));
  } catch {}
  const value = {
    installed: version.code === 0, loggedIn: login.code === 0, models,
  };
  statusCache = { value, at: Date.now() };
  return value;
}

// A read-only, throwaway run without a shell, in an empty folder: pair's prompt already holds the context, and an agent
// exploring the repo would be slower and would not see unsaved buffers. Your ~/.codex/config.toml is not loaded,
// so MCP servers and hooks do not start for every snippet. Unknown -c keys are ignored, so older versions are fine.
export function execArgs(p, cwd) {
  const args = ['exec', '-', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    '--sandbox', 'read-only', '-C', cwd, '-c', 'approval_policy=never', '-c', 'web_search=disabled'];
  for (const f of ['shell_tool', 'unified_exec', 'apps', 'plugins']) args.push('-c', `features.${f}=false`);
  for (const [key, value] of [['model', p.model], ['effort', p.effort]]) {
    if (value && !/^[\w.:/-]+$/.test(value)) throw new Error(`codex: "${value}" is not a valid ${key}`);
  }
  if (p.model) args.push('-m', p.model);
  if (p.effort) args.push('-c', `model_reasoning_effort=${p.effort}`);
  return args;
}

export function promptText(messages) {
  const tag = { system: 'instructions', user: 'request', assistant: 'your_previous_answer' };
  return 'Answer from the text below alone, in the exact format it asks for. Do not use tools.\n\n'
    + messages.map(m => `<${tag[m.role]}>\n${m.content}\n</${tag[m.role]}>`).join('\n\n');
}

// `codex exec --json` prints one event per line; the answer is the last agent message.
export function parseEvents(stdout) {
  const out = { content: null, usage: {}, error: null };
  for (const line of stdout.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'item.completed' && e.item?.type === 'agent_message') out.content = e.item.text;
    else if (e.type === 'turn.completed') out.usage = e.usage || {};
    else if (e.type === 'turn.failed') out.error = e.error?.message || 'turn failed';
    else if (e.type === 'error') out.error = e.message;
  }
  return out;
}

export async function codexChat(p, cfg, messages, signal) {
  const cwd = path.join(os.tmpdir(), 'pair-codex');
  fs.mkdirSync(cwd, { recursive: true });
  const r = await runCli('codex', execArgs(p, cwd), { input: promptText(messages), signal, timeoutMs: cfg.timeBudgetSec * 1000, cwd });
  if (signal?.aborted) throw new Error('cancelled');
  const e = parseEvents(r.stdout);
  if (r.code !== 0 || e.content === null) {
    const why = e.error || r.stderr.trim().split('\n').slice(-3).join(' ') || `exited with code ${r.code} and no answer`;
    // Things a different provider fixes: the editor then offers the picker instead of just failing.
    throw Object.assign(new Error(`codex: ${why}`), { needsProvider: r.code === null || /not logged in|log ?in|usage limit|unauthorized|\b401\b/i.test(why) });
  }
  return { content: e.content, promptTokens: e.usage.input_tokens || 0, outputTokens: e.usage.output_tokens || 0, seconds: 0, truncated: false };
}
