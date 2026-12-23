// Self-healing rules: turn a correction you gave pair ("don't wrap it in Task.Run, just return the result")
// into one short, general rule, and append it to a rules file so the mistake is not repeated.
// The model only PROPOSES the rule; the editor asks you before anything is written, because unsupervised
// rules drift (over-general, wrong, duplicated) and a bloated rules file makes a small model worse.
import fs from 'node:fs';
import path from 'node:path';
import { chat } from './llm.mjs';
import { pairHome } from './config.mjs';

const SYSTEM = `You maintain a short list of coding rules for an AI pair programmer.
The developer corrected the AI. Turn the correction into ONE rule that prevents the same mistake in future code.
The rule must be:
- general (not about one variable or one function), but no broader than the correction implies;
- one sentence, imperative, concrete; include a tiny inline example in backticks if it helps;
- about how to write code, not about this conversation.
Reply with exactly two lines and nothing else:
RULE: <the rule>
SCOPE: <file extensions it applies to, space-separated without dots, e.g. "cs" or "ts tsx", or "all">`;

export function parseRuleReply(text) {
  const rule = (text.match(/^\s*RULE:\s*(.+)$/mi) || [])[1]?.trim().replace(/^[-*]\s*/, '');
  const scopeRaw = (text.match(/^\s*SCOPE:\s*(.+)$/mi) || [])[1]?.trim().toLowerCase() || 'all';
  const scope = scopeRaw === 'all' ? [] : scopeRaw.split(/[\s,]+/).map(s => s.replace(/^\./, '')).filter(s => /^[a-z0-9+]+$/.test(s));
  return rule ? { rule, scope } : null;
}

export async function proposeRule(cfg, { feedback, code, file }, signal) {
  const ext = file ? path.extname(file).slice(1) : '';
  const user = [`File type: ${ext || 'unknown'}`, code ? `The AI wrote:\n\`\`\`\n${String(code).slice(0, 4000)}\n\`\`\`` : '',
    `The developer's correction: ${feedback}`].filter(Boolean).join('\n\n');
  const reply = await chat(cfg, [{ role: 'system', content: SYSTEM }, { role: 'user', content: user }], { signal, temperature: 0 });
  const parsed = parseRuleReply(reply.content);
  if (!parsed) throw new Error(`could not read a rule from the model's reply: ${reply.content.slice(0, 200)}`);
  if (!parsed.scope.length && ext && !/\b(all|every|any language)\b/i.test(feedback)) parsed.scope = [ext];
  return parsed;
}

export function rulesFile(where, root) {
  if (where === 'global' || !root) return path.join(pairHome(), 'rules.md');
  return path.join(root, '.pair', 'rules.md');
}

// Append under "## Learned [scope]" (one section per scope), creating it if needed. Skips exact duplicates.
export function appendRule(file, rule, scope = []) {
  const heading = `## Learned${scope.length ? ` [${scope.join(' ')}]` : ''}`;
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {}
  const line = `- ${rule.trim()}`;
  if (text.split(/\r?\n/).some(l => l.trim().toLowerCase() === line.toLowerCase())) return { file, added: false };
  const lines = text ? text.replace(/\s+$/, '').split(/\r?\n/) : [];
  const at = lines.findIndex(l => l.trim() === heading);
  if (at === -1) {
    if (lines.length) lines.push('');
    lines.push(heading, line);
  } else {
    let end = at + 1;
    while (end < lines.length && !/^##\s/.test(lines[end])) end++;
    while (end > at + 1 && !lines[end - 1].trim()) end--;
    lines.splice(end, 0, line);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return { file, added: true };
}
