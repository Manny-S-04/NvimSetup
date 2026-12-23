// Job server for the editor: submit a job, keep working, collect the result later.
// One GPU = one job at a time; the rest wait in a queue. Localhost only.
import http from 'node:http';
import { runJob, newJobId } from './job.mjs';
import { loadConfig, savePicked } from './config.mjs';
import { ollamaHealth, allProvidersHealth } from './llm.mjs';
import { listChoices, listProviders } from './providers.mjs';
import { complete } from './complete.mjs';
import { proposeRule, appendRule, rulesFile } from './learn.mjs';
import { findRoot, pairHome } from './config.mjs';
import fs from 'node:fs';
import path from 'node:path';

export async function startServer({ port } = {}) {
  const cfg = loadConfig(null);
  port = port || cfg.port;
  const jobs = new Map();
  const queue = [];
  let running = null;

  const view = j => ({
    id: j.id, status: j.status, file: j.req.file, startLine: j.req.startLine, endLine: j.req.endLine,
    prompt: j.req.prompt, created: j.created, progress: j.progress.slice(-1)[0] || '', position: queue.indexOf(j) + 1 || 0,
    result: j.result, error: j.error, needsProvider: j.needsProvider,
  });

  async function pump() {
    if (running || !queue.length) return;
    const job = queue.shift();
    running = job;
    job.status = 'running';
    try {
      job.result = await runJob({ ...job.req, id: job.id }, { onProgress: m => job.progress.push(m), signal: job.abort.signal });
      job.status = 'done';
    } catch (e) {
      job.status = job.abort.signal.aborted ? 'cancelled' : 'failed';
      job.error = String(e.message || e);
      job.needsProvider = !!e.needsProvider; // the editor offers the picker and runs the job again
    } finally {
      running = null;
      log(`${job.id} ${job.status}${job.result ? ` verified=${job.result.verified} ${job.result.seconds}s` : ''}${job.error ? ' ' + job.error : ''}`);
      // Keep the last 200 jobs.
      if (jobs.size > 200) jobs.delete(jobs.keys().next().value);
      setImmediate(pump);
    }
  }

  // Cancel everything: the running job is aborted (its runJob rejects -> 'cancelled'), queued jobs never start.
  function cancelAll() {
    const n = queue.length + (running ? 1 : 0);
    for (const job of queue.splice(0)) job.status = 'cancelled';
    running?.abort.abort();
    return n;
  }

  const srv = http.createServer(async (req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      const url = new URL(req.url, 'http://x');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/health') {
        const h = await ollamaHealth(loadConfig(null));
        return send(200, { ok: true, provider: h.provider || null, model: h.model || cfg.model, running: running?.id || null, queued: queue.length, ollama: h });
      }
      if (req.method === 'GET' && url.pathname === '/providers') {
        // Re-read the config so editing ~/.pair/config.json needs no server restart.
        const fresh = loadConfig(null);
        return send(200, { provider: fresh.provider, completeProvider: fresh.completeProvider, providers: await allProvidersHealth(fresh) });
      }
      if (req.method === 'GET' && url.pathname === '/choices') {
        const purpose = url.searchParams.get('purpose') === 'complete' ? 'complete' : 'chat';
        const fresh = loadConfig(null);
        return send(200, { choices: await listChoices(fresh, purpose), picked: fresh._picked[purpose] || null });
      }
      if (req.method === 'POST' && url.pathname === '/use') {
        // Remember a choice for every Neovim on this machine. No provider = back to the config.
        const body = JSON.parse(await readBody(req) || '{}');
        const purpose = body.purpose === 'complete' ? 'complete' : 'chat';
        const known = listProviders(loadConfig(null));
        const p = known.find(k => k.name === body.provider);
        if (body.provider && !p) return send(400, { error: `unknown provider ${body.provider} (there is: ${known.map(k => k.name).join(', ')})` });
        if (p?.type === 'codex' && purpose === 'complete') return send(400, { error: 'Codex cannot do ghost text; pick a local model for that' });
        savePicked(purpose, p ? { provider: p.name, model: body.model || null } : null);
        log(`${purpose} now uses ${p ? `${p.name} ${body.model || ''}` : 'the config'}`);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/complete') {
        // Synchronous and cancellable: the editor drops the request when you keep typing.
        const body = JSON.parse(await readBody(req) || '{}');
        const ac = new AbortController();
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        const root = body.root || findRoot(body.file);
        const ccfg = loadConfig(root, body.options || {});
        try {
          const out = await complete(ccfg, { root, file: body.file, text: body.text, line: body.line, col: body.col }, ac.signal);
          log(`complete ${path.basename(String(body.file))}:${body.line + 1} ${out.ms}ms ${out.text.length} chars`);
          return send(200, out);
        } catch (e) {
          if (ac.signal.aborted) { log('complete cancelled (you kept typing)'); return; }
          log(`complete FAILED: ${e.message || e}`);
          return send(500, { error: String(e.message || e) });
        }
      }
      if (req.method === 'POST' && url.pathname === '/learn') {
        // Propose a rule from a correction (nothing is written).
        const body = JSON.parse(await readBody(req) || '{}');
        if (!body.feedback) return send(400, { error: 'feedback is required' });
        const root = body.root || (body.file ? findRoot(body.file) : null);
        const out = await proposeRule(loadConfig(root, body.options || {}), body);
        log(`learn proposed: [${out.scope.join(' ') || 'all'}] ${out.rule}`);
        return send(200, { ...out, project: rulesFile('project', root), global: rulesFile('global', root) });
      }
      if (req.method === 'POST' && url.pathname === '/rules') {
        // Append a confirmed rule.
        const body = JSON.parse(await readBody(req) || '{}');
        if (!body.rule) return send(400, { error: 'rule is required' });
        const root = body.root || (body.file ? findRoot(body.file) : null);
        const out = appendRule(rulesFile(body.where === 'global' ? 'global' : 'project', root), body.rule, body.scope || []);
        log(`learn ${out.added ? 'added' : 'already had'}: ${body.rule} -> ${out.file}`);
        return send(200, out);
      }
      if (req.method === 'POST' && url.pathname === '/shutdown') {
        const cancelled = cancelAll();
        log(`shutting down${cancelled ? ` (cancelled ${cancelled} job${cancelled > 1 ? 's' : ''})` : ''}`);
        // Answer first, then close: the caller learns how many jobs were cancelled, and only then does the port free up.
        res.once('finish', () => { srv.close(); srv.closeAllConnections(); });
        return send(200, { ok: true, cancelled });
      }
      if (req.method === 'POST' && url.pathname === '/jobs') {
        const body = JSON.parse(await readBody(req) || '{}');
        if (!body.file || !body.prompt || body.startLine == null) return send(400, { error: 'file, prompt and startLine are required' });
        const job = { id: newJobId(), req: body, status: 'queued', progress: [], created: new Date().toISOString(), abort: new AbortController() };
        jobs.set(job.id, job);
        queue.push(job);
        log(`${job.id} queued: ${body.file}:${body.startLine + 1} "${String(body.prompt).slice(0, 60)}"`);
        setImmediate(pump);
        return send(202, view(job));
      }
      if (req.method === 'GET' && url.pathname === '/jobs') {
        return send(200, [...jobs.values()].reverse().map(j => ({ ...view(j), result: undefined })));
      }
      if (parts[0] === 'jobs' && parts[1]) {
        const job = jobs.get(parts[1]);
        if (!job) return send(404, { error: 'unknown job' });
        if (req.method === 'GET') return send(200, view(job));
        if (req.method === 'DELETE' || (req.method === 'POST' && parts[2] === 'cancel')) {
          if (job.status === 'queued') { queue.splice(queue.indexOf(job), 1); job.status = 'cancelled'; }
          else if (job.status === 'running') job.abort.abort();
          return send(200, view(job));
        }
      }
      send(404, { error: 'not found' });
    } catch (e) {
      send(500, { error: String(e.message || e) });
    }
  });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(port, '127.0.0.1', resolve); });
  const names = Object.keys(cfg.providers || {});
  log(`pair server on http://127.0.0.1:${port} (${names.length ? `providers ${names.join(', ')}` : `model ${cfg.model}, Ollama ${cfg.ollamaUrl}`})`);
  return srv;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 20_000_000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// Also to ~/.pair/server.log: when the editor starts the server in the background there is no console.
function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  console.log(line);
  try { fs.appendFileSync(path.join(pairHome(), 'server.log'), line + '\n'); } catch {}
}
