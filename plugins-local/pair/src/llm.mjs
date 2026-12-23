// One request in, text out (no agent framework, no tool calls). Which server and protocol the request goes
// to is decided by the configured provider (see providers.mjs).
import { resolveProvider, chatWith, providerHealth, listProviders } from './providers.mjs';
import { findOnPath } from './codex.mjs';

// Returns { content, promptTokens, outputTokens, seconds, truncated, model, provider }.
export async function chat(cfg, messages, opts = {}) {
  const p = await resolveProvider(cfg, 'chat');
  const out = await chatWith(p, cfg, messages, opts);
  return { ...out, model: p.model || p.name, provider: p.name };
}

// Health of the provider jobs would use right now (kept for `pair doctor` and /health).
export async function ollamaHealth(cfg) {
  try {
    const p = await resolveProvider(cfg, 'chat');
    return { provider: p.name, url: p.url, model: p.model || p.name, ...(await providerHealth(p)) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// Every configured provider with its reachability (for `pair doctor`, /providers and :PairProvider).
export async function allProvidersHealth(cfg) {
  // The built-in Codex entry is only worth reporting where Codex is installed.
  const shown = listProviders(cfg).filter(p => p.type !== 'codex' || cfg.providers?.[p.name] || findOnPath('codex'));
  return Promise.all(shown.map(async p => ({
    name: p.name, type: p.type, url: p.url || 'codex exec', model: p.model || 'default', completeModel: p.completeModel || null,
    ...(await providerHealth(p, { timeoutMs: 2000 })),
  })));
}
