// Turns a model reply into the lines that go into the region, defensively: small models repeat the
// surrounding lines, echo markers, drop indentation, or forget the code fence.

export function parseReply(reply) {
  const text = (reply || '').replace(/\r\n/g, '\n');
  const fence = text.match(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/);
  let code;
  let rest;
  if (fence) {
    code = fence[3];
    rest = text.slice(fence.index + fence[0].length);
  } else {
    // Unclosed fence (cut off) or no fence at all.
    const open = text.match(/(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*)$/);
    code = open ? open[3] : text.replace(/\n?NOTE:[\s\S]*$/, '').replace(/^\s*PLAN:.*\n?/m, '');
    rest = open ? '' : (text.match(/NOTE:[\s\S]*$/) || [''])[0];
  }
  const notes = [...(rest || '').matchAll(/NOTE:\s*(.+)/g)].map(m => m[1].trim()).slice(0, 5);
  const plan = (text.match(/^\s*PLAN:\s*(.+)$/m) || [])[1]?.trim() || '';
  return { code: code.replace(/\s+$/, ''), notes, plan };
}

const isMarker = l => /(>>>|<<<)\s*(REGION START|REGION END|INSERT HERE)/.test(l);

// Clean a candidate against the file it goes into.
export function fitToRegion(code, lines, start, end) {
  let out = code.split('\n').filter(l => !isMarker(l));
  // Model returned the whole file or a bigger chunk: keep only what is between the original markers' neighbours.
  const before = lines.slice(Math.max(0, start - 3), start).map(l => l.trim()).filter(Boolean);
  const afterStart = end < start ? start : end + 1;
  const after = lines.slice(afterStart, afterStart + 3).map(l => l.trim()).filter(Boolean);
  // Strip leading/trailing lines that repeat the code just outside the region. Only lines with real
  // content count: a lone "}" or "{" is far more likely to be the model's own block.
  const meaningful = l => /[A-Za-z0-9]/.test(l);
  while (out.length > 1 && before.length && meaningful(out[0]) && out[0].trim() === before[before.length - 1]) { out.shift(); before.pop(); }
  while (out.length > 1 && after.length && meaningful(out[out.length - 1]) && out[out.length - 1].trim() === after[0]) { out.pop(); after.shift(); }
  while (out.length && !out[0].trim()) out.shift();
  // Models sometimes emit the first line flush-left and the rest at the file's indentation. If every later
  // line is deeper than the first and the first does not open a block, the later lines are mis-indented.
  const ind = l => l.match(/^\s*/)[0].length;
  const rest = out.slice(1).filter(l => l.trim());
  if (rest.length && !/[{([]\s*$|=>\s*$/.test(out[0])) {
    const minRest = Math.min(...rest.map(ind));
    const extra = minRest - ind(out[0]);
    if (extra > 0) out = [out[0], ...out.slice(1).map(l => (l.trim() ? l.slice(extra) : l))];
  }
  // Re-indent if the model dropped the base indentation.
  const base = end >= start
    ? ((lines.slice(start, end + 1).find(l => l.trim()) || '').match(/^\s*/)[0])
    : insertIndent(lines, start);
  const first = out.find(l => l.trim()) || '';
  const have = first.match(/^\s*/)[0];
  if (base.length > have.length) {
    const pad = base.slice(have.length);
    out = out.map(l => (l.trim() ? pad + l : l));
  }
  return out;
}

// Indentation for code inserted before line `at`: the previous code line's, one level deeper if that line
// opens a block.
function insertIndent(lines, at) {
  let i = at - 1;
  while (i >= 0 && !lines[i].trim()) i--;
  if (i < 0) return '';
  const prev = lines[i];
  const ind = prev.match(/^\s*/)[0];
  if (/[{(:]\s*$|\bthen\s*$|\bdo\s*$/.test(prev)) {
    const next = lines.slice(at).find(l => l.trim()) || '';
    const nInd = next.match(/^\s*/)[0];
    return nInd.length > ind.length ? nInd : ind + (ind.includes('\t') ? '\t' : '    ');
  }
  return ind;
}

export function applyRegion(lines, start, end, newLines) {
  const tailFrom = end < start ? start : end + 1;
  return [...lines.slice(0, start), ...newLines, ...lines.slice(tailFrom)];
}
