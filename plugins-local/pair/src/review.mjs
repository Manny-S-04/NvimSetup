// Review step: after a candidate passes every mechanical check (compile, dropped code, redefinitions), ask the
// model, in a fresh conversation, whether the new code does things the way the rest of the file already does.
// Seen (2026-12-13 bench): qwen4 wrote a Statement that returned an empty list for an unknown account while
// Deposit, in the same prompt, threw LedgerException. That compiles, so nothing else catches it.
//
// Every issue must quote the existing code it differs from, and the quote must really be in the file outside
// the new code. Issues without a real quote are dropped: small models invent problems when asked to review,
// and an invented issue would make the retry worse, not better.
import { chat } from './llm.mjs';

export const REVIEW_SYSTEM = `You review ONE new piece of code against the file it was just added to.

Find places where the NEW code does something differently from how the EXISTING code in the same file does the same kind of thing, for example:
- how a missing or invalid thing is handled (which exception is thrown, or null/empty/a result type returned)
- guards and validation the neighbouring code does
- how time, ids, money/units, collections and ordering are handled
- naming, types and style

Report a difference ONLY when existing code OUTSIDE the new block shows the other way, and quote that code.
The quoted line must do the same kind of thing in a visibly different way. If it does it the same way, or does not show what you claim, there is no issue.
Do not report your own preferences, features the task did not ask for, or anything the existing code does not show.

Reply with exactly one line:
OK
or with up to 3 lines like this, and nothing else:
ISSUE: <what to change in the new code> | LOCAL: <one line of existing code, copied exactly, that shows the house way>`;

// The new code was written under these rules, so a reviewer that does not know them "corrects" it back to the old
// style (seen: an explicit type sent back to become `var`).
export function reviewSystem(rules) {
  return rules ? `${REVIEW_SYSTEM}

The user's rules for new code are below. They beat the existing code: never report new code for following a rule, and never ask for a change that breaks one.
How missing or invalid things are handled is checked separately; do not report it.
${rules}` : REVIEW_SYSTEM;
}

// Failure handling is its own question, asked without the rules. In one prompt with them, "guards return, not throw"
// kept winning and a silent empty list passed, whatever the prompt said about exceptions to the rules. Filling in what
// each side does before the verdict also stops a small model from answering a bare OK.
export const FAILURE_SYSTEM = `You review ONE new piece of code against the file it was just added to. Look at ONE thing only: what the caller gets when something is missing, not found or invalid.

Find where the NEW code handles such a case, and where the EXISTING code outside the new block handles the same kind of case (for example the same lookup finding nothing). Compare what the caller gets: an exception, null, an empty collection, a failure result. The wording of a message, the types of variables and the layout do not matter.

Reply with exactly these five lines and nothing else. Write NONE where there is no such code:
NEW: <the line of new code that decides what the caller gets, copied exactly>
NEW GIVES: <throws SomeException / returns null / returns empty / ...>
EXISTING: <the line of existing code for the same kind of case, copied exactly>
EXISTING GIVES: <throws SomeException / returns null / returns empty / ...>
SAME: <yes or no>`;

// -> [] or one issue. Both quotes must be real, so an invented comparison is dropped like any other.
export function parseFailureCheck(text, newText, outsideText) {
  const field = name => (String(text || '').match(new RegExp(`^[ \\t>*-]*${name}:[ \\t]*(.+?)[ \\t]*$`, 'mi')) || [])[1]?.replace(/^`+|`+$/g, '').trim() || '';
  const [mine, mineGives, theirs, theirsGives] = ['NEW', 'NEW GIVES', 'EXISTING', 'EXISTING GIVES'].map(field);
  if (!/^no\b/i.test(field('SAME')) || mineGives.toLowerCase() === theirsGives.toLowerCase()) return [];
  if (!verifyQuotes([{ local: mine }], newText).kept.length || !verifyQuotes([{ local: theirs }], outsideText).kept.length) return [];
  return [{ change: `your code (\`${mine}\`) ${mineGives} where the existing code ${theirsGives}; do what the existing code does`, local: theirs }];
}

const MARK_START = '>>> NEW CODE START';
const MARK_END = '<<< NEW CODE END';

// patchedLines: the file with the candidate in place; [start, end]: the candidate's lines in it.
export function reviewMessage({ rel, fence = '', patchedLines, start, end, prompt, maxChars = 20000 }) {
  // Widen a window around the new code until the character budget is used: the neighbours matter most.
  let lo = start, hi = end;
  let size = patchedLines.slice(lo, hi + 1).join('\n').length;
  for (let grew = true; grew;) {
    grew = false;
    if (lo > 0 && size + patchedLines[lo - 1].length + 1 <= maxChars) { lo--; size += patchedLines[lo].length + 1; grew = true; }
    if (hi < patchedLines.length - 1 && size + patchedLines[hi + 1].length + 1 <= maxChars) { hi++; size += patchedLines[hi].length + 1; grew = true; }
  }
  const shown = [
    ...(lo > 0 ? ['// ... (earlier lines not shown)'] : []),
    ...patchedLines.slice(lo, start), MARK_START, ...patchedLines.slice(start, end + 1), MARK_END, ...patchedLines.slice(end + 1, hi + 1),
    ...(hi < patchedLines.length - 1 ? ['// ... (later lines not shown)'] : []),
  ];
  return `## Task the new code was written for\n${prompt.trim()}\n\n## File: ${rel} (the new code is between ${MARK_START} and ${MARK_END})\n\`\`\`${fence}\n${shown.join('\n')}\n\`\`\`\n\nReview the new code. Reply only in the format you were given.`;
}

// -> [{ change, local }] (unverified; see verifyQuotes)
export function parseReview(text) {
  const issues = [];
  for (const m of String(text || '').matchAll(/^[ \t>*-]*ISSUE:\s*(.+?)\s*\|\s*LOCAL:\s*(.+?)\s*$/gmi)) {
    const local = m[2].trim().replace(/^`+|`+$/g, '').trim();
    if (m[1].trim() && local) issues.push({ change: m[1].trim(), local });
  }
  return issues.slice(0, 3);
}

const norm = s => String(s).replace(/\s+/g, ' ').trim();

// Keep only issues whose quote is really in the existing code (outside the new block), whitespace-insensitive.
export function verifyQuotes(issues, outsideText) {
  const hay = norm(outsideText);
  const kept = [], dropped = [];
  for (const i of issues) {
    const q = norm(i.local);
    (q.length >= 8 && hay.includes(q) ? kept : dropped).push(i);
  }
  return { kept, dropped };
}

export async function reviewCode(cfg, { rel, fence, patchedLines, start, end, prompt, rules }, signal) {
  const t0 = Date.now();
  const user = reviewMessage({ rel, fence, patchedLines, start, end, prompt, maxChars: Math.max(4000, (cfg.contextTokens || 7000) * 3) });
  const ask = async system => (await chat(cfg, [{ role: 'system', content: system }, { role: 'user', content: user }], { signal, temperature: 0 })).content;
  const outside = [...patchedLines.slice(0, start), ...patchedLines.slice(end + 1)].join('\n');
  const failure = await ask(FAILURE_SYSTEM);
  const style = await ask(reviewSystem(rules));
  const { kept, dropped } = verifyQuotes(parseReview(style), outside);
  const issues = [...parseFailureCheck(failure, patchedLines.slice(start, end + 1).join('\n'), outside), ...kept];
  return { issues, dropped, reply: `${failure.trim()}\n${style.trim()}`, seconds: Math.round((Date.now() - t0) / 100) / 10 };
}

export function reviewFeedbackMessage(issues) {
  const list = issues.map(i => `- ${i.change} (the file already does: \`${i.local}\`)`).join('\n');
  return `A review compared your code with the rest of the file. It does not match how this file already does things:\n${list}\n\n`
    + 'Change your code to match the existing code, except where that would break one of the user\'s rules. Keep everything else the same. '
    + 'Reply again with the COMPLETE code for the marked spot in one fenced code block.';
}
