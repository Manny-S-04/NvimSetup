// LLM providers: where requests go and which protocol they speak.
//
//   "providers": {
//     "home": { "type": "ollama", "url": "http://127.0.0.1:11434", "model": "qwen2.5-coder:7b" },
//     "work": { "type": "openai", "url": "http://llm.office:8000/v1", "model": "...", "apiKeyEnv": "WORK_LLM_KEY" }
//   },
//   "provider": ["work", "home"],   // jobs: first one that answers wins (office first, home as fallback)
//   "completeProvider": "home"      // ghost text: usually a small, close model
//
// type "ollama": Ollama's own API (/api/chat, /api/generate, /api/tags).
// type "openai": any OpenAI-compatible server (vLLM, llama.cpp server, LM Studio, LocalAI, Ollama's /v1 ...).
// type "codex":  the Codex CLI (see codex.mjs), jobs only. Always there as "codex"; no entry needed.
// Without "providers", the old top-level ollamaUrl/model settings act as a single Ollama provider.
import http from 'node:http';
import https from 'node:https';
import { codexChat, codexStatus, forgetCodexStatus, findOnPath, runCli } from './codex.mjs';

// An error that choosing another provider would fix: the editor answers it with the picker.
const unavailable = msg => Object.assign(new Error(msg), { needsProvider: true });

// ── Fill-in-the-middle formats ────────────────────────────────────────────────────────────────────
// Each code model was trained with its own special tokens. `repo`/`file` let a family include outlines of
// other files (Qwen's repo-level format); families without them get the plain prefix/suffix form.
export const FIM = {
  qwen: {
    repo: '<|repo_name|>', file: '<|file_sep|>',
    build: ({ prefix, suffix }) => `<|fim_prefix|>${prefix}<|fim_suffix|>${suffix}<|fim_middle|>`,
    stop: ['<|endoftext|>', '<|file_sep|>', '<|fim_prefix|>', '<|fim_suffix|>', '<|fim_middle|>', '<|repo_name|>', '<|im_end|>'],
  },
  deepseek: {
    build: ({ prefix, suffix }) => `<｜fim▁begin｜>${prefix}<｜fim▁hole｜>${suffix}<｜fim▁end｜>`,
    stop: ['<｜end▁of▁sentence｜>', '<｜fim▁begin｜>', '<｜fim▁hole｜>', '<｜fim▁end｜>', '<|EOT|>'],
  },
  starcoder: {
    build: ({ prefix, suffix }) => `<fim_prefix>${prefix}<fim_suffix>${suffix}<fim_middle>`,
    stop: ['<|endoftext|>', '<file_sep>', '<fim_prefix>', '<fim_suffix>', '<fim_middle>'],
  },
  codellama: {
    build: ({ prefix, suffix }) => `<PRE> ${prefix} <SUF>${suffix} <MID>`,
    stop: ['<EOT>', '<PRE>', '<SUF>', '<MID>'],
  },
};

// "auto": pick the format from the model name. Unknown models on Ollama use "native" (Ollama's
// /api/generate `suffix` field, which uses the model's own template); on OpenAI-compatible servers
// there is no such thing, so an unknown model there needs "fim" set explicitly.
export function fimFamily(provider, model) {
  const want = provider.fim ?? 'auto';
  if (want !== 'auto') return want;
  const m = String(model || '').toLowerCase();
  if (/qwen.*coder|codeqwen/.test(m)) return 'qwen';
  if (/deepseek.*coder/.test(m)) return 'deepseek';
  if (/starcoder/.test(m)) return 'starcoder';
  if (/codellama|code-llama/.test(m)) return 'codellama';
  return provider.type === 'ollama' ? 'native' : null;
}

// ── Resolving which provider a request uses ───────────────────────────────────────────────────────
function legacyProvider(cfg) {
  return {
    name: 'default', type: 'ollama', url: cfg.ollamaUrl, model: cfg.model,
    completeModel: cfg.completeModel || null, fim: cfg.completeFamily || 'auto',
  };
}

export function listProviders(cfg) {
  const entries = Object.entries(cfg.providers || {});
  const all = entries.length ? entries.map(([name, p]) => ({ name, type: 'ollama', ...p })) : [legacyProvider(cfg)];
  if (!all.some(p => p.name === 'codex')) all.push({ name: 'codex', type: 'codex', model: null });
  return all;
}

// Which provider, most explicit first: environment, this request, what you picked in the editor, the config.
// model is only set by a pick.
function wanted(cfg, purpose) {
  const env = process.env, asked = cfg._overrides || {}, picked = cfg._picked || {};
  if (purpose === 'complete') {
    if (env.PAIR_COMPLETE_PROVIDER || asked.completeProvider) return { names: env.PAIR_COMPLETE_PROVIDER || asked.completeProvider };
    if (picked.complete) return { names: picked.complete.provider, model: picked.complete.model };
    if (cfg.completeProvider) return { names: cfg.completeProvider };
  }
  if (env.PAIR_PROVIDER || asked.provider) return { names: env.PAIR_PROVIDER || asked.provider };
  // A model picked for jobs is usually too big for ghost text, which keeps the provider's own choice.
  if (picked.chat) return { names: picked.chat.provider, model: purpose === 'chat' ? picked.chat.model : null };
  return { names: cfg.provider };
}

const reachCache = new Map(); // url -> { ok, at }
const REACH_TTL_MS = 60_000;

async function reachable(p) {
  const key = p.url || p.name;
  const hit = reachCache.get(key);
  if (hit && Date.now() - hit.at < REACH_TTL_MS) return hit.ok;
  const h = await providerHealth(p, { timeoutMs: 1500 });
  reachCache.set(key, { ok: h.ok, at: Date.now() });
  return h.ok;
}

// purpose: "chat" (jobs) or "complete" (ghost text). A list of names means "first reachable one".
export async function resolveProvider(cfg, purpose = 'chat') {
  const all = listProviders(cfg);
  const byName = Object.fromEntries(all.map(p => [p.name, p]));
  const want = wanted(cfg, purpose);
  let names = want.names;
  if (!names) names = [all[0].name];
  if (!Array.isArray(names)) names = String(names).split(',').map(s => s.trim()).filter(Boolean);
  const unknown = names.filter(n => !byName[n]);
  if (unknown.length) throw unavailable(`unknown provider ${unknown.join(', ')} (configured: ${Object.keys(byName).join(', ')})`);
  if (purpose === 'complete') {
    names = names.filter(n => byName[n].type !== 'codex');
    if (!names.length) names = all.filter(p => p.type !== 'codex').slice(0, 1).map(p => p.name);
    if (!names.length) throw unavailable('Codex cannot do ghost text; add an Ollama provider for it');
  }

  let chosen = byName[names[0]];
  if (names.length > 1) {
    chosen = null;
    for (const n of names) if (await reachable(byName[n])) { chosen = byName[n]; break; }
    if (!chosen) throw unavailable(`none of the providers ${names.join(', ')} is reachable`);
  }
  // An explicit per-request model (--model, or the editor's options.model) wins over the provider's.
  const override = cfg._overrides?.model;
  const wantedModel = override || want.model || (purpose === 'complete' ? chosen.completeModel || chosen.model : chosen.model);
  if (chosen.type === 'codex') {
    // Asked now, not after the baseline compile: a job should not build your project to then say "not logged in".
    const h = await providerHealth(chosen);
    if (!h.ok) throw unavailable(h.error);
    return { ...chosen, model: wantedModel || null }; // null = Codex's own default model
  }
  if (override) return { ...chosen, model: override };
  // The configured model may simply not be pulled (the default is a guess at what you have). On Ollama, use an
  // installed model instead of failing every request with "model not found".
  const installed = chosen.type === 'ollama' ? await installedModels(chosen) : null;
  const model = installed ? pickModel(wantedModel, installed, purpose) : wantedModel;
  if (!model && purpose === 'complete') {
    throw new Error(`${wantedModel} is not installed and no small code model is; run: ollama pull qwen2.5-coder:1.5b`);
  }
  if (!model) throw unavailable(`${chosen.name}: Ollama at ${chosen.url} has no models; run: ollama pull qwen2.5-coder:7b`);
  return { ...chosen, model, ...(model !== wantedModel ? { substitutedFor: wantedModel } : {}) };
}

// ~6 GB on disk: a 7B coder at q4 fits, so does a 1.5B-3B one; a 30B does not.
export const COMPLETE_MAX_BYTES = 6e9;
const EMBEDDING = /embed|nomic|bge|mxbai|minilm|e5-/i;
const isCoder = n => /coder|code|starcoder|codestral|codellama|deepseek-coder/i.test(n);

// wanted: the configured model name. installed: [{ name, size }] from /api/tags. Returns a model name or null.
// Exact match wins. Otherwise: jobs take the LARGEST code model (quality matters, a job
// runs in the background); ghost text takes the SMALLEST code model (latency matters, it runs as you type), and
// never one over COMPLETE_MAX_BYTES: a 30B model answering every pause in typing is worse than no ghost text.
// Non-code chat models are the last resort; embedding models are never used.
export function pickModel(wanted, installed, purpose = 'chat') {
  const usable = installed.filter(m => !EMBEDDING.test(m.name) && (purpose !== 'complete' || m.size <= COMPLETE_MAX_BYTES));
  if (wanted && installed.some(m => m.name === wanted || m.name === `${wanted}:latest`)) return wanted;
  if (!usable.length) return null;
  const bySize = (a, b) => purpose === 'complete' ? a.size - b.size : b.size - a.size;
  const coders = usable.filter(m => isCoder(m.name)).sort(bySize);
  const rest = usable.filter(m => !isCoder(m.name)).sort(bySize);
  return (coders[0] || rest[0]).name;
}

const tagsCache = new Map(); // url -> { models, at }
// Installed models on an Ollama server, cached for a minute. null when the list cannot be read (then the
// configured model is used as is, and any error comes from the real request).
async function installedModels(p) {
  const hit = tagsCache.get(p.url);
  if (hit && Date.now() - hit.at < REACH_TTL_MS) return hit.models;
  let models = null;
  try {
    const res = await request(p, 'GET', join(p.url, '/api/tags'), undefined, { timeoutMs: 1500 });
    const data = await readJson(res, p);
    if (Array.isArray(data.models)) models = data.models.map(m => ({ name: m.name, size: m.size || 0, params: m.details?.parameter_size || '' }));
  } catch {}
  if (models) tagsCache.set(p.url, { models, at: Date.now() });
  return models;
}

export function forgetReachability() { reachCache.clear(); tagsCache.clear(); forgetCodexStatus(); }

// ── HTTP ──────────────────────────────────────────────────────────────────────────────────────────
function headers(p) {
  const h = { 'content-type': 'application/json', ...(p.headers || {}) };
  const key = p.apiKey || (p.apiKeyEnv ? process.env[p.apiKeyEnv] : null);
  if (key) h.authorization = `Bearer ${key}`;
  return h;
}

function join(base, suffix) {
  return `${String(base).replace(/\/$/, '')}${suffix}`;
}

// node:http, not fetch: fetch gives up when response headers take more than 300 s, and a local model only
// sends headers once it is loaded and has read the prompt (minutes on a cold start or a big prompt).
function request(p, method, url, body, { signal, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers: headers(p), signal }, res => resolve({ status: res.statusCode, stream: res }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)));
    req.on('error', e => {
      if (e.name === 'AbortError') return reject(e);
      reject(unavailable(`cannot reach ${p.name} at ${p.url} (${e.code || e.message})`));
    });
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function readAll(stream) {
  let s = '';
  for await (const c of stream) s += c.toString('utf8');
  return s;
}

async function readJson(res, p) {
  const text = await readAll(res.stream);
  if (res.status < 200 || res.status >= 300) {
    const hint = res.status === 401 || res.status === 403 ? ` (check ${p.apiKeyEnv || 'apiKey'})` : '';
    throw new Error(`${p.name} returned HTTP ${res.status}${hint}: ${text.slice(0, 300)}`);
  }
  try { return JSON.parse(text); } catch { throw new Error(`${p.name} returned non-JSON: ${text.slice(0, 200)}`); }
}

// Reasoning models (DeepSeek-R1, QwQ, qwen3 thinking) wrap their thoughts in <think>…</think>.
export function stripThinking(text) {
  return String(text).replace(/<think>[\s\S]*?<\/think>\s*/g, '').replace(/^[\s\S]*?<\/think>\s*/, '');
}

// ── Chat (jobs) ───────────────────────────────────────────────────────────────────────────────────
// Returns { content, promptTokens, outputTokens, seconds, truncated }.
export async function chatWith(p, cfg, messages, { signal, temperature } = {}) {
  const t0 = Date.now();
  const out = p.type === 'codex' ? await codexChat(p, cfg, messages, signal)
    : p.type === 'openai' ? await openaiChat(p, cfg, messages, signal, temperature)
    : await ollamaChat(p, cfg, messages, signal, temperature);
  out.content = stripThinking(out.content);
  if (!out.seconds) out.seconds = (Date.now() - t0) / 1000;
  return out;
}

async function ollamaChat(p, cfg, messages, signal, temperature) {
  const body = {
    model: p.model, messages, stream: true,
    // Thinking models otherwise spend the token budget reasoning before writing code.
    think: false,
    keep_alive: cfg.keepAlive ?? '2m',
    options: { num_ctx: cfg.numCtx, num_predict: cfg.maxOutputTokens, temperature: temperature ?? cfg.temperature },
  };
  const url = join(p.url, '/api/chat');
  let res = await request(p, 'POST', url, body, { signal });
  if (res.status === 400) {
    // Older Ollama, or a model that rejects the "think" field: retry without it.
    const text = await readAll(res.stream);
    if (/think/i.test(text)) { delete body.think; res = await request(p, 'POST', url, body, { signal }); }
    else throw new Error(`${p.name} rejected the request: ${text.slice(0, 300)}`);
  }
  if (res.status !== 200) throw new Error(`${p.name} error ${res.status}: ${(await readAll(res.stream)).slice(0, 300)}`);
  let content = '', last = {}, buf = '';
  for await (const chunk of res.stream) {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.error) throw new Error(`${p.name} error: ${msg.error}`);
      content += msg.message?.content || '';
      if (msg.done) last = msg;
    }
  }
  return {
    content, promptTokens: last.prompt_eval_count || 0, outputTokens: last.eval_count || 0,
    seconds: (last.total_duration || 0) / 1e9, truncated: last.done_reason === 'length',
  };
}

async function openaiChat(p, cfg, messages, signal, temperature) {
  const body = {
    model: p.model, messages, stream: true, stream_options: { include_usage: true },
    max_tokens: cfg.maxOutputTokens, temperature: temperature ?? cfg.temperature,
  };
  const res = await request(p, 'POST', join(p.url, '/chat/completions'), body, { signal });
  if (res.status !== 200) {
    const text = await readAll(res.stream);
    const hint = res.status === 401 || res.status === 403 ? ` (check ${p.apiKeyEnv || 'apiKey'})` : '';
    throw new Error(`${p.name} returned HTTP ${res.status}${hint}: ${text.slice(0, 300)}`);
  }
  // Server-sent events: "data: {json}\n\n" … "data: [DONE]"
  let content = '', finish = null, usage = {}, buf = '';
  for await (const chunk of res.stream) {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      const msg = JSON.parse(data);
      if (msg.error) throw new Error(`${p.name} error: ${msg.error.message || JSON.stringify(msg.error)}`);
      const choice = msg.choices?.[0];
      content += choice?.delta?.content || '';
      if (choice?.finish_reason) finish = choice.finish_reason;
      if (msg.usage) usage = msg.usage;
    }
  }
  return {
    content, promptTokens: usage.prompt_tokens || 0, outputTokens: usage.completion_tokens || 0,
    seconds: 0, truncated: finish === 'length',
  };
}

// ── Raw completion (ghost text) ───────────────────────────────────────────────────────────────────
// prompt: already formatted with FIM tokens. native: { prefix, suffix } for Ollama's own FIM support.
export async function generateWith(p, cfg, { prompt, native, stop, maxTokens }, signal) {
  if (p.type === 'openai') {
    const body = { model: p.model, prompt, max_tokens: maxTokens, temperature: 0, stop: stop.slice(0, 4), stream: false };
    const res = await request(p, 'POST', join(p.url, '/completions'), body, { signal });
    const data = await readJson(res, p);
    return data.choices?.[0]?.text || '';
  }
  const body = native
    ? { model: p.model, prompt: native.prefix, suffix: native.suffix, stream: false }
    : { model: p.model, prompt, raw: true, stream: false };
  body.keep_alive = cfg.completeKeepAlive ?? '30m';
  body.options = { num_predict: maxTokens, temperature: 0, num_ctx: 4096, stop };
  const res = await request(p, 'POST', join(p.url, '/api/generate'), body, { signal });
  const data = await readJson(res, p);
  if (data.error) throw new Error(`${p.name} error: ${data.error}`);
  return data.response || '';
}

// ── Health ────────────────────────────────────────────────────────────────────────────────────────
// { ok, models?, hasModel?, error? }
export async function providerHealth(p, { timeoutMs = 5000 } = {}) {
  if (p.type === 'codex') {
    const s = await codexStatus();
    if (!s.installed) return { ok: false, error: 'the Codex CLI is not installed (npm i -g @openai/codex)' };
    if (!s.loggedIn) return { ok: false, error: 'Codex is not logged in (run: codex login)' };
    const names = s.models.map(m => m.slug);
    return { ok: true, models: names, hasModel: !p.model || !names.length || names.includes(p.model), hasCompleteModel: true };
  }
  try {
    const url = p.type === 'openai' ? join(p.url, '/models') : join(p.url, '/api/tags');
    const res = await request(p, 'GET', url, undefined, { timeoutMs });
    const data = await readJson(res, p);
    const names = p.type === 'openai' ? (data.data || []).map(m => m.id) : (data.models || []).map(m => m.name);
    const has = m => !m || names.some(n => n === m || n === `${m}:latest`);
    return { ok: true, models: names, hasModel: has(p.model), hasCompleteModel: has(p.completeModel) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ── Everything you could switch to ────────────────────────────────────────────────────────────────
// One flat list for the editor's picker. A row is { provider, model, label, detail, current } to use, or has
// `setup` (a command that makes it usable: log in, pull a model) or `unavailable` (why it cannot be used).
export async function listChoices(cfg, purpose = 'chat') {
  forgetReachability(); // you may have just logged in or pulled a model
  const providers = listProviders(cfg);
  const several = Object.keys(cfg.providers || {}).length > 1;
  const rows = (await Promise.all(providers.map(p => p.type === 'codex' ? codexRows(p, purpose) : serverRows(p, purpose, several)))).flat();
  const now = await resolveProvider(cfg, purpose).catch(() => null);
  for (const r of rows) r.current = !!now && !r.setup && !r.unavailable && r.provider === now.name && (r.model || null) === (now.model || null);
  return rows.sort((a, b) => b.current - a.current);
}

async function codexRows(p, purpose) {
  if (purpose === 'complete') return [];
  const s = await codexStatus();
  if (!s.installed) return [];
  const row = r => ({ provider: p.name, type: p.type, ...r });
  if (!s.loggedIn) return [row({ label: 'codex', detail: 'not logged in: pick to run `codex login`', setup: ['codex', 'login'] })];
  const detail = 'codex, sends code to OpenAI';
  return [row({ model: p.model || null, label: p.model || 'codex default model', detail }),
    ...s.models.filter(m => m.slug !== p.model).map(m => row({ model: m.slug, label: m.slug, detail }))];
}

async function serverRows(p, purpose, showName) {
  const row = r => ({ provider: p.name, type: p.type, ...r });
  const where = showName ? `${p.type} "${p.name}"` : p.type;
  if (p.type === 'openai') {
    const h = await providerHealth(p, { timeoutMs: 2000 });
    if (!h.ok) return [row({ label: p.name, detail: 'not reachable', unavailable: h.error })];
    return h.models.filter(m => purpose !== 'complete' || fimFamily(p, m)).map(m => row({ model: m, label: m, detail: where }));
  }
  let models = await installedModels(p);
  if (!models && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(`${p.url}/`)) {
    if (!findOnPath('ollama')) return [row({ label: p.name, detail: 'Ollama is not installed', unavailable: 'install Ollama from https://ollama.com/download' })];
    // On Windows and macOS the ollama command starts the app when it is not running yet.
    await runCli('ollama', ['list'], { timeoutMs: 20_000 });
    models = await installedModels(p);
  }
  if (!models) return [row({ label: p.name, detail: 'not reachable', unavailable: `cannot reach Ollama at ${p.url}` })];
  const usable = models.filter(m => !EMBEDDING.test(m.name));
  if (!usable.length) {
    const model = purpose === 'complete' ? 'qwen2.5-coder:1.5b' : 'qwen2.5-coder:7b';
    return [row({ label: where, detail: `no models yet: pick to pull ${model}`, setup: ['ollama', 'pull', model] })];
  }
  const slow = m => purpose === 'complete' && m.size > COMPLETE_MAX_BYTES ? ', slow for ghost text' : '';
  return usable.sort((a, b) => purpose === 'complete' ? a.size - b.size : b.size - a.size).map(m => row({
    model: m.name, label: m.name, detail: `${where}${m.params ? `, ${m.params}` : ''}, ${(m.size / 1e9).toFixed(1)} GB${slow(m)}`,
  }));
}
