// Configuration: built-in defaults < ~/.pair/config.json < <repo>/.pair.json < per-request overrides.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  ollamaUrl: 'http://127.0.0.1:11434',
  // Code-specialised and already on your machine; no hidden "thinking" tokens. Override per repo if
  // `pair bench` shows another model does better on your code.
  model: 'qwen2.5-coder:7b',
  // Context window requested per call (Ollama allocates it per request; no "-16k" model copies needed).
  numCtx: 16384,
  // Tokens of context (map + definitions + file) to send. Leaves room for the answer and retries.
  contextTokens: 7000,
  maxOutputTokens: 1200,
  temperature: 0.2,
  // Verify loop: generate -> compile in a shadow copy -> feed new errors back -> retry.
  maxAttempts: 4,
  timeBudgetSec: 600,
  // Review step (review.mjs): after the code compiles, the model checks it against the existing code in the file
  // (error handling, ordering, naming...) and fixes mismatches. One extra call per job, plus one retry if it
  // finds something. false = off.
  review: true, reviewRounds: 1,
  checkTimeoutSec: 300,
  // null = auto-detect (dotnet / cargo / tsc / go). false = never verify. A string = your own command.
  check: null,
  port: 7777,
  // Inline completion (ghost text). Defaults to the same model, so only one model sits in VRAM.
  completeModel: null,
  completeMaxTokens: 64,
  // Fill-in-the-middle format for ghost text: 'auto' picks it from the model name (see providers.mjs).
  completeFamily: 'auto',
  // How long Ollama keeps a model in memory after its last request. Jobs: short, so a big job model frees
  // your RAM soon after you stop. Suggestions: long, so the grey text stays fast while you work.
  keepAlive: '2m', completeKeepAlive: '30m',
  // Several LLM servers, by name, e.g. { work: { type: 'openai', url, model, apiKeyEnv }, home: { url, model } }.
  // Empty = one Ollama at ollamaUrl/model (the settings above). See README "Providers".
  providers: {},
  // Which provider jobs / ghost text use. A list = first reachable one. Env PAIR_PROVIDER /
  // PAIR_COMPLETE_PROVIDER win, so each machine can pick without editing a shared config.
  provider: null,
  completeProvider: null,
};

// Your rules for how code should be written, added to every request:
//   ~/.pair/rules.md   (all projects)   and   <repo>/.pair/rules.md   (this project)
// Rules: ~/.pair/rules.md (global) then <repo>/.pair/rules.md (project). A `## Heading [cs ts rs]` section only
// applies to files with those extensions; untagged sections apply everywhere. Pass `file` to filter.
export function loadRules(root, file) {
  const read = f => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
  return [read(path.join(pairHome(), 'rules.md')), root ? read(path.join(root, '.pair', 'rules.md')) : '']
    .map(text => filterRules(text, file)).filter(Boolean).join('\n\n');
}

export function filterRules(text, file) {
  const ext = file ? path.extname(file).slice(1).toLowerCase() : null;
  const out = [];
  let keep = true;
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.*?)\s*(?:\[([^\]]*)\])?\s*$/);
    if (h) {
      const tags = h[2] ? h[2].toLowerCase().split(/[\s,]+/).filter(Boolean) : null;
      keep = !tags || !ext || tags.includes(ext);
      if (keep) out.push(`## ${h[1]}`);
      continue;
    }
    if (keep) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

export function pairHome() {
  return process.env.PAIR_HOME || path.join(os.homedir(), '.pair');
}

export function loadConfig(root, overrides = {}) {
  const global = readJson(path.join(pairHome(), 'config.json'));
  const repo = root ? { ...readJson(path.join(root, '.pair.json')), ...readJson(path.join(root, '.pair', 'config.json')) } : {};
  const clean = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
  // _overrides: what this request set explicitly (e.g. --model), which beats the provider's own model.
  // _picked: what :PairProvider chose on this machine, { chat, complete }, each { provider, model }.
  return { ...DEFAULTS, ...global, ...repo, ...clean, _overrides: clean, _picked: readJson(pickedFile()) };
}

// Its own file, so picking never rewrites a hand-written config.json (or one shared between machines).
function pickedFile() { return path.join(pairHome(), 'picked.json'); }

// purpose: "chat" (jobs) or "complete" (ghost text). choice: { provider, model } or null to go back to the config.
export function savePicked(purpose, choice) {
  const picked = readJson(pickedFile());
  if (choice) picked[purpose] = choice; else delete picked[purpose];
  fs.mkdirSync(pairHome(), { recursive: true });
  fs.writeFileSync(pickedFile(), JSON.stringify(picked, null, 2) + '\n');
}

const ROOT_MARKERS = ['.git', '.pair.json', 'Cargo.toml', 'package.json', 'go.mod'];

// Walk up from a file to the project root: the nearest dir with a marker, else one holding a .sln.
export function findRoot(startFile) {
  let dir = path.dirname(path.resolve(startFile));
  let slnDir = null;
  for (;;) {
    if (ROOT_MARKERS.some(m => fs.existsSync(path.join(dir, m)))) return dir;
    if (!slnDir && safeList(dir).some(f => f.endsWith('.sln'))) slnDir = dir;
    const up = path.dirname(dir);
    if (up === dir) return slnDir || path.dirname(path.resolve(startFile));
    dir = up;
  }
}

function safeList(dir) {
  try { return fs.readdirSync(dir); } catch { return []; }
}
