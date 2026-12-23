// Builds what the model sees: the target file with the region marked, the definitions the code near the
// region refers to (outlines of types, bodies of short methods), and a ranked repo map of signatures.
import path from 'node:path';
import { buildRepoMap, extractDefs, identifierCounts, langFor } from './repomap.mjs';

const STOP = new Set(('the and for not new var let const return public private protected internal static void class '
  + 'this that with from import export using namespace async await true false null undefined string int long bool '
  + 'decimal double float object get set value function local then end else elseif while break continue throw try '
  + 'catch finally override virtual sealed readonly record struct interface enum impl self pub mut use crate mod '
  + 'todo fixme write make add create implement method should when into each item list').split(' '));

export const estimateTokens = s => Math.ceil(s.length / 3.5);

export function splitLines(text) {
  return text.replace(/\r\n/g, '\n').split('\n');
}

// Region: lines [start, end] (0-based, inclusive). end < start means "insert before line start".
export function markRegion(lines, start, end, comment) {
  const before = lines.slice(0, start);
  const after = lines.slice(end < start ? start : end + 1);
  if (end < start) return [...before, `${comment} >>> INSERT HERE`, ...after];
  return [...before, `${comment} >>> REGION START (replace everything until REGION END)`, ...lines.slice(start, end + 1),
    `${comment} <<< REGION END`, ...after];
}

function weightedIdents(prompt, lines, start, end) {
  const w = {};
  const add = (text, weight) => {
    for (const [id, n] of Object.entries(identifierCounts(text))) {
      if (STOP.has(id.toLowerCase())) continue;
      w[id] = (w[id] || 0) + weight * Math.min(n, 3);
    }
  };
  const lo = Math.max(0, start - 30), hi = Math.min(lines.length, Math.max(start, end) + 30);
  add(prompt, 4);
  // Words in the prompt also match identifiers loosely ("transfer" -> Transfer, TransferService).
  for (const word of prompt.match(/[A-Za-z]{4,}/g) || []) {
    if (!STOP.has(word.toLowerCase())) w['~' + word.toLowerCase()] = (w['~' + word.toLowerCase()] || 0) + 2;
  }
  if (end >= start) add(lines.slice(start, end + 1).join('\n'), 4);
  add(lines.slice(lo, hi).join('\n'), 2);
  add(lines.join('\n'), 0.3);
  return w;
}

function scoreDef(def, w) {
  let s = w[def.name] || 0;
  const lower = def.name.toLowerCase();
  for (const [k, v] of Object.entries(w)) if (k.startsWith('~') && lower.includes(k.slice(1))) s += v;
  return s;
}

// Outline of a type: its signature, then one line per member signature.
function outline(typeDef, defs) {
  const members = defs.filter(d => d.parent === typeDef.name && d.file === typeDef.file
    && d !== typeDef && d.startLine >= typeDef.startLine && d.endLine <= typeDef.endLine);
  if (!members.length) return typeDef.signature + (/enum|record/.test(typeDef.kind) ? ';' : ' { }');
  if (/enum/.test(typeDef.kind)) return `${typeDef.signature} { ${members.map(m => m.name).join(', ')} }`;
  return [typeDef.signature + ' {', ...members.map(m => '    ' + m.signature + (m.isType ? ' { ... }' : m.signature.endsWith('}') ? '' : ';')), '}'].join('\n');
}

function takeWithin(chunks, budget) {
  const out = [];
  let used = 0;
  for (const c of chunks) {
    const t = estimateTokens(c);
    if (used + t > budget) continue;
    out.push(c);
    used += t;
  }
  return { out, used };
}

export async function buildContext({ root, file, text, startLine, endLine, prompt, contextTokens = 7000, readFile }) {
  const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
  const lang = langFor(rel) || { fence: '', comment: '//' };
  const lines = splitLines(text);
  // Only files in the target's language: signatures from other languages are noise the model may imitate
  // (seen: a C++ file in a folder of projects got ~6k tokens of Rust and Go signatures). A file with no grammar
  // (e.g. C++) gets no repo context at all, only itself.
  const family = f => { const g = langFor(f)?.grammar; return g && /^(typescript|tsx|javascript)$/.test(g) ? 'js' : g || null; };
  const own = family(rel);
  const map = own ? Object.fromEntries(Object.entries(await buildRepoMap(root)).filter(([f]) => family(f) === own)) : {};
  // The editor buffer may be unsaved: parse what the user actually has, not the disk copy.
  const targetDefs = await extractDefs(rel, text).catch(() => []);
  map[rel] = { defs: targetDefs, idents: identifierCounts(text) };

  const w = weightedIdents(prompt, lines, startLine, endLine);
  const allDefs = Object.values(map).flatMap(f => f.defs);

  // ---- 1. Target file (most important; gets ~50% of the budget, more if the rest is unused).
  const marked = markRegion(lines, startLine, endLine, lang.comment);
  let fileText = marked.join('\n');
  let fileNote = '';
  const fileBudget = Math.floor(contextTokens * 0.5);
  if (estimateTokens(fileText) > fileBudget) {
    // Large file: window around the region plus an outline of the rest.
    const markerAt = startLine;
    let radius = 200;
    let windowText;
    do {
      const lo = Math.max(0, markerAt - radius), hi = Math.min(marked.length, markerAt + radius);
      windowText = marked.slice(lo, hi).map((l, i) => l).join('\n');
      fileNote = `(lines ${lo + 1}-${hi} of ${lines.length}; outline of the whole file is in the definitions section)`;
      radius = Math.floor(radius * 0.7);
    } while (estimateTokens(windowText) > fileBudget && radius > 10);
    fileText = windowText;
  }

  // ---- 2. Definitions referenced near the region.
  const scored = allDefs
    .map(d => ({ d, s: scoreDef(d, w) + (d.file === rel ? 0.5 : 0) }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s);
  const defBudget = Math.floor(contextTokens * 0.3) + Math.max(0, fileBudget - estimateTokens(fileText));
  const defChunks = [];
  const seen = new Set();
  for (const { d } of scored) {
    const owner = d.isType ? d : allDefs.find(t => t.isType && t.name === d.parent && t.file === d.file);
    // Types: show the outline (the API). Members of other files: show their owning type's outline,
    // and the body of short methods so the model sees behaviour (e.g. "throws if insufficient funds").
    if (owner && !seen.has(owner.file + owner.name)) {
      seen.add(owner.file + owner.name);
      defChunks.push(`// ${owner.file}\n${outline(owner, allDefs)}`);
    }
    if (!d.isType && d.file !== rel && d.endLine - d.startLine >= 2 && d.endLine - d.startLine <= 30 && !seen.has('body:' + d.file + d.name + d.startLine)) {
      seen.add('body:' + d.file + d.name + d.startLine);
      const src = readFile ? readFile(d.file) : null;
      if (src) {
        const body = splitLines(src).slice(d.startLine, d.endLine + 1).join('\n');
        defChunks.push(`// ${d.file} (line ${d.startLine + 1})\n${dedent(body)}`);
      }
    }
    if (defChunks.length > 40) break;
  }
  if (fileNote) {
    // Outline of the target file itself when it was windowed.
    const tops = targetDefs.filter(d => d.isType && !d.parent);
    for (const t of tops) defChunks.unshift(`// ${rel} (outline)\n${outline(t, targetDefs)}`);
  }
  const defs = takeWithin(defChunks, defBudget);

  // ---- 3. Repo map: other files ranked by relevance, signatures only.
  const fileScores = Object.entries(map)
    .filter(([f]) => f !== rel)
    .map(([f, info]) => ({ f, info, s: info.defs.reduce((a, d) => a + scoreDef(d, w), 0) + 0.01 }))
    .sort((a, b) => b.s - a.s);
  const mapBudget = Math.max(400, contextTokens - estimateTokens(fileText) - defs.used);
  const relevant = fileScores.filter(x => x.s > 0.01);
  const others = fileScores.filter(x => x.s <= 0.01);
  const outlined = d => seen.has(d.file + d.name) && defs.out.some(c => c.startsWith(`// ${d.file}\n`));
  const mapChunks = relevant.map(({ f, info }) => {
    const tops = info.defs.filter(d => (!d.parent || !info.defs.some(t => t.isType && t.name === d.parent)) && !outlined(d));
    if (!tops.length) return null;
    const lines = [f + ':'];
    for (const t of tops) {
      lines.push('  ' + t.signature);
      if (t.isType) {
        const members = info.defs.filter(m => m.parent === t.name).map(m => m.name);
        if (members.length) lines.push('    members: ' + [...new Set(members)].slice(0, 25).join(', '));
      }
    }
    return lines.join('\n');
  });
  for (let i = mapChunks.length - 1; i >= 0; i--) if (!mapChunks[i]) mapChunks.splice(i, 1);
  // Unrelated files: one line each (what exists), so the model does not reinvent them.
  for (const { f, info } of others) {
    const types = info.defs.filter(d => d.isType && !d.parent).map(d => d.name);
    mapChunks.push(`${f}: ${types.length ? types.join(', ') : '(no types)'}`);
  }
  const repoMap = takeWithin(mapChunks, mapBudget);

  // The innermost function/method that contains the region (so the model knows it writes a body, and so a
  // whole-method rewrite can be accepted).
  const lo = startLine, hi = Math.max(startLine, endLine);
  const enclosing = targetDefs
    .filter(d => !d.isType && d.startLine < lo && d.endLine >= hi)
    .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0] || null;
  // Used by the retry loop: when an error names a type, show the model that type's real members.
  const outlineFor = name => {
    const t = allDefs.find(d => d.isType && d.name === name);
    return t ? `// ${t.file}\n${outline(t, allDefs)}` : null;
  };
  return {
    rel, lang, fileText, fileNote, enclosing, outlineFor,
    definitions: defs.out.join('\n\n'),
    repoMap: repoMap.out.join('\n'),
    stats: {
      files: Object.keys(map).length, defs: allDefs.length,
      tokens: { file: estimateTokens(fileText), definitions: defs.used, repoMap: repoMap.used },
      topSymbols: scored.slice(0, 8).map(x => x.d.name),
    },
  };
}

function dedent(text) {
  const ls = text.split('\n');
  const ind = Math.min(...ls.filter(l => l.trim()).map(l => l.match(/^\s*/)[0].length));
  return ls.map(l => l.slice(Number.isFinite(ind) ? ind : 0)).join('\n');
}
