// One snippet job: context -> model -> (compile -> feed back new errors -> retry) -> result.
// This is the "Ralph Wiggum loop" in its useful form: not "run the agent again and hope", but
// "run it again with the compiler's verdict", bounded by attempts and a time budget.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, findRoot, pairHome, loadRules } from './config.mjs';
import { buildContext, splitLines } from './context.mjs';
import { systemPrompt, userMessage, feedbackMessage, unchangedMessage } from './prompt.mjs';
import { parseReply, fitToRegion, applyRegion } from './output.mjs';
import { chat } from './llm.mjs';
import { resolveProvider } from './providers.mjs';
import { enclosingStatement, extractDefs } from './repomap.mjs';
import { detectCheck, syncShadow, runCheck, newErrors, forgetShadowFile } from './check.mjs';
import { reviewCode, reviewFeedbackMessage } from './review.mjs';

export function newJobId() {
  return `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;
}

// req: { file, text?, startLine, endLine, prompt, root?, options? } (lines 0-based; endLine < startLine = insert)
export async function runJob(req, { onProgress = () => {}, signal } = {}) {
  const t0 = Date.now();
  const file = path.resolve(req.file);
  const root = path.resolve(req.root || findRoot(file));
  const cfg = loadConfig(root, req.options || {});
  const target = await resolveProvider(cfg, 'chat');
  const targetModel = target.model || target.name;
  const text = req.text ?? fs.readFileSync(file, 'utf8');
  const lines = splitLines(text);
  let start = clamp(req.startLine, 0, lines.length);
  let end = req.endLine == null ? start - 1 : clamp(req.endLine, -1, lines.length - 1);
  // expand: the editor sent "the line the cursor is on"; the user means the declaration/statement there.
  // Without this, "change X" could only ever add code next to X, never replace it.
  if (req.expand && end >= start) {
    const relFile = path.relative(root, file);
    const enc = await enclosingStatement(relFile, text, start).catch(() => null);
    if (enc) { start = enc.startLine; end = Math.max(enc.endLine, end); }
  }
  const requestedStart = clamp(req.startLine, 0, lines.length);
  const requestedEnd = req.endLine == null ? requestedStart - 1 : clamp(req.endLine, -1, lines.length - 1);
  const log = { id: req.id || newJobId(), request: { ...req, text: undefined }, root, provider: target.name, model: targetModel, attempts: [] };
  const progress = msg => { onProgress(msg); log.attempts.push({ at: (Date.now() - t0) / 1000, msg }); };

  progress('building context');
  const readFile = rel => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
  const ctx = await buildContext({ root, file, text, startLine: start, endLine: end, prompt: req.prompt, contextTokens: cfg.contextTokens, readFile });
  const rules = loadRules(root, req.file);
  const messages = [{ role: 'system', content: systemPrompt(rules) }, { role: 'user', content: userMessage(ctx, req.prompt) }];
  log.context = ctx.stats;
  log.firstPrompt = messages[1].content;

  const command = detectCheck(root, cfg.check, file);
  let shadow = null;
  let baseline = [];
  if (command) {
    progress(`baseline check: ${command}`);
    shadow = syncShadow(root);
    const b = await runCheck(command, shadow, ctx.rel, text, cfg.checkTimeoutSec, signal);
    baseline = b.errors;
    log.baseline = { exitCode: b.exitCode, errors: b.errors.length, seconds: b.seconds };
    if (b.exitCode !== 0 && b.errors.length === 0) {
      // The check itself does not work (missing SDK, broken restore...). Do not pretend to verify.
      log.checkBroken = b.output.slice(-1500);
      progress('check command failed without parsable errors; continuing unverified');
    }
  }
  const canVerify = command && !log.checkBroken;

  let best = null;
  let lastCode = null;
  let sawUnchanged = false;
  let usedModel = null;
  // Review: once a candidate passes every mechanical check, ask whether it fits the existing code in the file
  // (see review.mjs). At most `reviewRounds` send-backs per job; a failed review call never blocks a result.
  // Not for Codex unless its provider entry says so: in both benches of 2026-12-22 its only findings were wrong, and
  // each one costs quota.
  const reviewOn = cfg.review !== false && (target.review ?? target.type !== 'codex');
  let reviewsLeft = !reviewOn ? 0 : (cfg.reviewRounds ?? 1);
  let lastReview = null;
  const sentBackByReview = async (result, record, attempt) => {
    if (reviewsLeft <= 0) {
      // The model answered the review with the same code: keep the review's findings visible.
      if (lastReview && sameCode(lastReview.code, result.code)) result.reviewIssues = lastReview.issues;
      return false;
    }
    reviewsLeft--;
    progress(`attempt ${attempt}: reviewing against the file`);
    const candidateLines = result.code.split('\n');
    const patchedLines = applyRegion(lines, result.startLine, result.endLine, candidateLines);
    let rv;
    try {
      rv = await reviewCode(cfg, { rel: ctx.rel, fence: ctx.lang?.fence || '', patchedLines, start: result.startLine,
        end: result.startLine + candidateLines.length - 1, prompt: req.prompt, rules }, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      record.review = { error: e.message };
      return false;
    }
    record.review = rv;
    if (!rv.issues.length) return false;
    result.reviewIssues = rv.issues;
    lastReview = { code: result.code, issues: rv.issues };
    if (attempt >= cfg.maxAttempts || (Date.now() - t0) / 1000 > cfg.timeBudgetSec) return false;
    progress(`attempt ${attempt}: review found ${rv.issues.length} mismatch(es); sending back`);
    messages.splice(2);
    messages.push({ role: 'assistant', content: '```\n' + result.code + '\n```' }, { role: 'user', content: reviewFeedbackMessage(rv.issues) });
    return true;
  };
  try {
    for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
      if ((Date.now() - t0) / 1000 > cfg.timeBudgetSec) { progress('time budget used up'); break; }
      progress(`attempt ${attempt}: asking ${usedModel || targetModel}`);
      const temperature = cfg.temperature + (attempt - 1) * 0.15;
      const reply = await chat(cfg, messages, { signal, temperature });
      if (reply.model && reply.model !== usedModel) { usedModel = reply.model; log.model = usedModel; if (target.substitutedFor) progress(`using ${usedModel} (${target.substitutedFor} is not installed)`); }
      const { code, notes, plan } = parseReply(reply.content);
      // A small model often rewrites the whole enclosing method instead of just its body. That is a valid
      // answer: widen the region to the whole method for this candidate instead of nesting a method in a method.
      let cs = start, ce = end;
      if (ctx.enclosing && rewritesEnclosing(code, lines, ctx.enclosing)) { cs = ctx.enclosing.startLine; ce = ctx.enclosing.endLine; }
      const candidate = fitToRegion(code, lines, cs, ce);
      const record = { attempt, reply: reply.content, promptTokens: reply.promptTokens, outputTokens: reply.outputTokens, llmSeconds: reply.seconds, truncated: reply.truncated };
      log.attempts.push(record);
      if (!candidate.join('').trim()) {
        record.problem = 'no code in reply';
        messages.push({ role: 'assistant', content: reply.content }, { role: 'user', content: 'Your reply contained no code. Reply with one fenced code block containing the code for the marked spot.' });
        continue;
      }
      const result = { code: candidate.join('\n'), notes, plan, attempt, verified: null, errors: [], startLine: cs, endLine: ce };

      // A small model sometimes talks itself out of the task ("that would be a breaking change") and hands back the
      // marked code untouched. That compiles, so the check alone would call it a success. Send it back instead, and
      // never let an unchanged answer become the result.
      if (ce >= cs && sameCode(lines.slice(cs, ce + 1).join('\n'), result.code)) {
        record.problem = 'unchanged';
        sawUnchanged = true;
        messages.splice(2);
        messages.push({ role: 'assistant', content: '```\n' + result.code + '\n```' }, { role: 'user', content: unchangedMessage(req.prompt) });
        continue;
      }

      // Small models drop code they were not asked to touch when rewriting a large region (seen: a whole-file
      // edit silently lost `export { drawPixel };`, and it still compiled). Treat that as a failure.
      const dropped = await droppedCode(ctx.rel, lines.slice(cs, ce + 1).join('\n'), result.code, req.prompt);
      record.dropped = dropped;
      if (dropped.length && attempt < cfg.maxAttempts) {
        result.errors = dropped.map(d => ({ code: 'PAIR', message: `you removed ${d}, which the task did not ask you to remove`, inRegion: false }));
        if (!best) best = result;
        messages.splice(2);
        messages.push({ role: 'assistant', content: '```\n' + result.code + '\n```' },
          { role: 'user', content: `Your code removed ${dropped.join(', ')}. Keep everything the task does not ask you to change, exactly as it was. Reply again with the COMPLETE code for the marked spot in one fenced code block.` });
        continue;
      }
      // The model sometimes "helpfully" writes a function that already exists elsewhere in the file (seen: asked
      // for a comment explaining an error, it also implemented the parse_input stub below the marked spot). Without
      // a compiler for that language nothing else catches it, and with one it is a wasted round trip.
      const outside = [...lines.slice(0, cs), ...lines.slice(ce + 1)].join('\n');
      const redefined = await redefinedNames(ctx.rel, outside, result.code, req.prompt);
      record.redefined = redefined;
      if (redefined.length) {
        result.errors = redefined.map(n => ({ code: 'PAIR', message: `you defined \`${n}\`, which already exists in the file outside the marked spot`, inRegion: true }));
        messages.splice(2);
        messages.push({ role: 'assistant', content: '```\n' + result.code + '\n```' },
          { role: 'user', content: `Your code defines ${redefined.map(n => '`' + n + '`').join(', ')}, which already exist${redefined.length === 1 ? 's' : ''} in the file outside the marked spot. Do only what the task asks; do not write or rewrite anything else. Reply again with only the code for the marked spot in one fenced code block.` });
        continue;
      }
      if (!canVerify) { best = result; if (await sentBackByReview(result, record, attempt)) continue; break; }

      progress(`attempt ${attempt}: compiling`);
      const patched = applyRegion(lines, cs, ce, candidate).join('\n');
      const c = await runCheck(command, shadow, ctx.rel, patched, cfg.checkTimeoutSec, signal);
      const fresh = newErrors(baseline, c.errors).map(e => locate(e, ctx.rel, cs, candidate.length));
      record.checkSeconds = c.seconds;
      record.newErrors = fresh.length;
      result.errors = fresh;
      result.verified = fresh.length === 0 && !(c.exitCode !== 0 && baseline.length === 0 && c.errors.length === 0);
      // Every new error is outside the marked spot: the snippet itself compiles and the rest of the code (usually
      // callers of a signature the task changed) needs updating. The model may not touch that code, so retrying can
      // only make the answer worse (seen: it rewrites the caller into the region, or reverts the change). Stop here
      // and hand back the snippet with those errors listed as places to update.
      result.outsideOnly = fresh.length > 0 && fresh.every(e => !e.inRegion);
      if (result.outsideOnly) { best = result; break; }
      if (!best || fresh.length < best.errors.length) best = result;
      if (result.verified) { best = result; if (await sentBackByReview(result, record, attempt)) continue; break; }

      const identical = lastCode === result.code;
      lastCode = result.code;
      // Keep the conversation short: original prompt + the latest failed answer + its errors.
      messages.splice(2);
      messages.push({ role: 'assistant', content: '```\n' + result.code + '\n```' }, { role: 'user', content: feedbackMessage(fresh, candidate, identical, ctx.outlineFor) });
    }
  } finally {
    if (shadow) forgetShadowFile(root, ctx.rel);
  }

  const out = {
    id: log.id, ok: !!best, file, startLine: best?.startLine ?? start, endLine: best?.endLine ?? end,
    requestedStartLine: requestedStart, requestedEndLine: requestedEnd,
    // Exact text being replaced: the editor uses it to find the spot again even if lines moved.
    originalRegion: (() => { const s = best?.startLine ?? start, e = best?.endLine ?? end; return e >= s ? lines.slice(s, e + 1).join('\n') : ''; })(),
    code: best?.code ?? '', notes: [...(best?.notes ?? []), ...(best?.reviewIssues ?? []).map(i => `review: ${i.change} (the file does: ${i.local})`)],
    reviewIssues: best?.reviewIssues ?? [], plan: best?.plan ?? '', verified: best?.verified ?? null,
    remainingErrors: best?.errors ?? [], outsideOnly: best?.outsideOnly ?? false, attempts: log.attempts.filter(a => a.attempt).length,
    seconds: Math.round((Date.now() - t0) / 1000), model: usedModel || targetModel, provider: target.name, check: canVerify ? command : null,
    // Why there is no result, when there is none: 'unchanged' = every answer was the original code.
    reason: best ? null : (sawUnchanged ? 'unchanged' : null),
    context: ctx.stats,
  };
  log.result = out;
  writeLog(log);
  return out;
}

// Declarations and export lines present in the original region but missing from the candidate, unless the
// prompt asks for removal/renaming.
async function droppedCode(rel, original, candidate, prompt) {
  if (/\b(remove|delete|drop|rename|replace|get rid|strip|clean ?up|merge|inline)\b/i.test(prompt)) return [];
  const names = async text => new Set((await extractDefs(rel, text).catch(() => [])).map(d => d.name));
  const before = await names(original);
  if (before.size === 0 && !/^\s*export\b/m.test(original)) return [];
  const after = await names(candidate);
  const missing = [...before].filter(n => !after.has(n) && !new RegExp(`\\b${n.replace(/[$]/g, '\\$')}\\b`).test(candidate)).map(n => `\`${n}\``);
  const exportsOf = t => t.split('\n').map(l => l.trim()).filter(l => /^export\s*\{/.test(l) || /^module\.exports\b/.test(l));
  const afterExports = new Set(exportsOf(candidate));
  for (const e of exportsOf(original)) if (!afterExports.has(e)) missing.push(`the line \`${e}\``);
  return missing;
}

// Names the candidate defines that are already defined outside the marked spot, unless the prompt asks to
// replace/move/rename. Tree-sitter where the language has a grammar, plus a regex for brace-language function
// definitions (C/C++ have no grammar here, and fragments do not parse).
export async function redefinedNames(rel, outside, candidate, prompt) {
  if (/\b(replace|move|rename|rewrite|reimplement|re-implement|overload)\b/i.test(prompt)) return [];
  // Functions/methods only: types are not "re-implemented" by a snippet, and constructors (named like their type)
  // are overloads by nature, so a second constructor is not a redefinition.
  const typeNames = new Set();
  const defsOf = async text => {
    const defs = await extractDefs(rel, text).catch(() => []);
    for (const d of defs) if (d.isType) typeNames.add(d.name);
    const names = new Set(defs.filter(d => !d.isType && d.kind !== 'constructor').map(d => d.name).filter(Boolean));
    // Also the regex: a snippet is often a fragment (a bare method meant for a class body) that the grammar
    // does not see as a definition on its own.
    for (const m of text.matchAll(C_FUNC_DEF)) if (!C_KEYWORDS.has(m[1])) names.add(m[1]);
    return names;
  };
  const before = await defsOf(outside);
  if (!before.size) return [];
  return [...await defsOf(candidate)].filter(n => before.has(n) && !typeNames.has(n));
}

// `int parse_input(std::string input) {` / `static void Foo::bar() const {` at the start of a line.
const C_FUNC_DEF = /^[ \t]*(?:[\w:<>,*&~]+[ \t*&]+)+([A-Za-z_]\w*(?:::[A-Za-z_~]\w*)*)[ \t]*\([^;{}]*\)[\w \t]*\{/gm;
const C_KEYWORDS = new Set(['if', 'for', 'foreach', 'while', 'switch', 'return', 'else', 'catch', 'sizeof', 'using', 'lock', 'fixed', 'function']);

// Same code apart from indentation and blank lines.
function sameCode(a, b) {
  const norm = t => t.split('\n').map(l => l.trim()).filter(Boolean).join('\n');
  return norm(a) === norm(b);
}

function rewritesEnclosing(code, lines, enc) {
  const first = code.split('\n').map(l => l.trim()).find(Boolean) || '';
  const sigLine = lines[enc.startLine].trim();
  // Adding `async` (the fix for a non-async Task method) still counts as rewriting the same method.
  const head = s => s.split('(')[0].replace(/\basync\s+/g, '').replace(/\s+/g, ' ').trim();
  return first === sigLine || (head(first).length > 3 && head(first) === head(sigLine) && first.includes('('));
}

// Map an error in the shadow file back to a line of the snippet when it falls inside it.
function locate(e, rel, start, length) {
  const inFile = e.file === rel || e.file.endsWith('/' + rel) || rel.endsWith('/' + e.file);
  const idx = e.line - 1 - start;
  return { ...e, inRegion: inFile && idx >= 0 && idx < length, regionLine: inFile && idx >= 0 && idx < length ? idx : null };
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, Number(v) || 0)); }

function writeLog(log) {
  try {
    const dir = path.join(pairHome(), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${log.id}.json`), JSON.stringify(log, null, 2));
  } catch {}
}
