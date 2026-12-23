// Inline completion (ghost text while typing): fill-in-the-middle. The model sees the code before AND after
// the cursor and writes what goes in between, like Rider/Copilot. Code models are trained for this with
// special tokens (see FIM in providers.mjs); we build that prompt ourselves ("raw"), so it works the same on
// Ollama and OpenAI-compatible servers. Unknown models on Ollama use its native `suffix` support instead.
import path from 'node:path';
import { FIM, fimFamily, resolveProvider, generateWith } from './providers.mjs';
import { splitLines } from './context.mjs';
import { buildRepoMap, identifierCounts } from './repomap.mjs';

// Prefix/suffix around the cursor plus, as "other files" of the repo, outlines of the types used nearby,
// so `_repo.` completes with real members.
export async function buildFimPrompt({ root, file, text, line, col, maxPrefixLines = 120, maxSuffixLines = 40, family = 'qwen', withRepo = true }) {
  const f = FIM[family] || FIM.qwen;
  withRepo = withRepo && !!f.repo; // only formats with repo-level tokens can carry other files' outlines
  const lines = splitLines(text);
  const cur = lines[line] ?? '';
  const prefix = [...lines.slice(Math.max(0, line - maxPrefixLines), line), cur.slice(0, col)].join('\n');
  const suffix = [cur.slice(col), ...lines.slice(line + 1, line + 1 + maxSuffixLines)].join('\n');
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  let repo = '';
  if (withRepo) {
    try {
      const map = await buildRepoMap(root);
      const near = identifierCounts(lines.slice(Math.max(0, line - 40), line + 10).join('\n'));
      const picked = [];
      for (const [f2, info] of Object.entries(map)) {
        if (f2 === rel) continue;
        const types = info.defs.filter(d => d.isType && !d.parent && near[d.name]);
        if (!types.length) continue;
        const outline = types.map(t => [t.signature + ' {', ...info.defs.filter(m => m.parent === t.name).map(m => '    ' + m.signature + (m.signature.endsWith('}') ? '' : ';')), '}'].join('\n')).join('\n\n');
        picked.push({ f: f2, outline, score: types.reduce((a, t) => a + near[t.name], 0) });
      }
      picked.sort((a, b) => b.score - a.score);
      repo = picked.slice(0, 4).map(p => `${f.file}${p.f}\n${p.outline}\n`).join('');
    } catch {}
  }
  const prompt = (repo ? `${f.repo}${path.basename(root)}\n${repo}${f.file}${rel}\n` : '') + f.build({ prefix, suffix });
  return { prompt, prefix, suffix, stop: f.stop };
}

// Trim what the model returned: cut where it starts repeating the code after the cursor, and drop a
// trailing partial line that only closes a block the suffix already closes.
export function cleanCompletion(raw, prefix, suffix) {
  let out = raw.replace(/\r/g, '');
  const sufLines = suffix.split('\n').map(l => l.trim()).filter(Boolean);
  // Cut where the model starts repeating the code after the cursor. Lone closers ("}") are not evidence
  // of that (the model's own blocks end with them); the bracket-depth rule below handles those.
  const nextReal = /[A-Za-z0-9]/.test(sufLines[0] || '') ? sufLines[0] : null;
  const outLines = out.split('\n');
  if (nextReal) {
    const cut = outLines.findIndex((l, i) => i > 0 && l.trim() === nextReal);
    if (cut > 0) outLines.length = cut;
  }
  // Never close the block the cursor is in: the code after the cursor already does that. Seen: at the end
  // of rasterize() the model wrote `}` and then a second drawBackground() that already existed.
  let depth = 0;
  for (let i = 0; i < outLines.length; i++) {
    for (const ch of outLines[i].replace(/\/\/.*$|(["'`])(?:\\.|(?!\1).)*\1/g, '')) {
      if (ch === '{' || ch === '(' || ch === '[') depth++;
      else if (ch === '}' || ch === ')' || ch === ']') depth--;
    }
    if (depth < 0) {
      // Keep the part of this line before the extra closer if it is the first line (e.g. `x + 1)` inside a call).
      outLines.length = i === 0 ? 1 : i;
      if (i === 0) outLines[0] = trimToBalance(outLines[0]);
      break;
    }
  }
  // Never redefine something that already exists in the file.
  const existing = new Set([...(prefix + '\n' + suffix).matchAll(/\b(?:function|class|interface|enum|def|fn|struct|type)\s+([A-Za-z_]\w*)/g)].map(m => m[1]));
  const dup = outLines.findIndex(l => { const m = l.match(/\b(?:function|class|interface|enum|def|fn|struct|type)\s+([A-Za-z_]\w*)/); return m && existing.has(m[1]); });
  if (dup >= 0) outLines.length = dup;
  // Inline suggestions stay small; bigger things are what <leader>pa is for.
  if (outLines.length > 8) outLines.length = 8;
  out = outLines.join('\n').replace(/\s+$/, '');
  // Multi-line only when starting something: a blank line, or right after an opener (`{`, `(`, `[`, `:`, `=>`).
  // Mid-statement (`int z|`) finish that line only; otherwise the model keeps going with the pattern it sees
  // (seen: `int z = 5;` followed by `int a = 5;`, `int b = 5;`, ...). Same if text follows the cursor.
  const restOfLine = suffix.split('\n')[0];
  const lineBefore = prefix.slice(prefix.lastIndexOf('\n') + 1);
  const starting = !lineBefore.trim() || /([{(\[:]|=>)\s*$/.test(lineBefore);
  if (restOfLine.trim() || !starting) out = out.split('\n')[0];
  return out;
}

function trimToBalance(line) {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if ('{(['.includes(ch)) depth++;
    else if ('})]'.includes(ch) && --depth < 0) return line.slice(0, i).replace(/\s+$/, '');
  }
  return line;
}

export async function complete(cfg, req, signal) {
  const p = await resolveProvider(cfg, 'complete');
  const family = fimFamily(p, p.model);
  if (!family) {
    throw new Error(`don't know the fill-in-the-middle format of ${p.model} on ${p.name}: set "fim" for that provider ` +
      `(qwen, deepseek, starcoder, codellama), or use a code model for completeProvider`);
  }
  const started = Date.now();
  let prompt, prefix, suffix, stop;
  if (family === 'native') {
    // Ollama fills the model's own FIM template from prompt + suffix. No repo outlines in this mode.
    ({ prefix, suffix } = await buildFimPrompt({ ...req, family: 'qwen', withRepo: false }));
    stop = [];
  } else {
    ({ prompt, prefix, suffix, stop } = await buildFimPrompt({ ...req, family }));
  }
  const raw = await generateWith(p, cfg, {
    prompt, native: family === 'native' ? { prefix, suffix } : null,
    stop: [...stop, '\n\n\n'], maxTokens: cfg.completeMaxTokens,
  }, signal);
  return { text: cleanCompletion(raw, prefix, suffix), ms: Date.now() - started, provider: p.name, model: p.model };
}
