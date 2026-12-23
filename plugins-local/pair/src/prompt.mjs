// Prompt text. Kept deliberately short and rigid: small models follow one clear output rule far better
// than many soft ones (see the factory runs: long structured outputs were where they broke).

export const SYSTEM = `You are a pair programmer working inside the user's editor. You write the code for ONE marked spot in ONE file.

The user's tasks are short on purpose, like a note to a colleague who can see the code. Work out the specifics
(types, failure handling, names, signatures) from the surrounding code, the definitions shown and the user's rules,
and follow the conventions they establish. Do not fall back to a generic answer when the context shows the house way.

Output rules:
- First write ONE line starting with "PLAN:": how you will do it and which existing functions/types you will use. Think about what the code should do, not only the literal words of the task.
- Then reply with exactly one fenced code block containing ONLY the code that goes at the marked spot: it replaces the lines between REGION START and REGION END, or is inserted at INSERT HERE.
- Do not repeat code that is outside the marked spot, and do not include the marker lines.
- Do ONLY what the task asks. Never implement, fill in or rewrite other functions or stubs in the file, even unfinished ones: the user is writing those themselves.
- If the task asks for a comment, an explanation or an answer to a question, the code block contains ONLY a comment in the file's comment syntax, and no code.
- After the code block you may add at most three short lines starting with "NOTE:" (only if something matters, e.g. a bug you found nearby).

Code rules:
- Use the real types, members and helpers shown in the context. Never invent members that are not shown, unless they come from the language's standard library.
- Build on what exists: if a function in this file or the context already does part of the job, CALL it instead of re-implementing its logic.
- Match the file's style, naming and indentation.
- Do what the task says, even when it changes a signature, return type or public API: the user decided that, and fixing the callers is their job. Never reply with the marked code unchanged.
- Read the surrounding code: if it has a bug or a constraint that affects your code (null handling, units, currency, validation, ordering), write your code so it is correct anyway and mention it in a NOTE.`;

export function systemPrompt(rules) {
  return rules ? `${SYSTEM}\n\nThe user's rules (they override your defaults; follow them):\n${rules}` : SYSTEM;
}

export function userMessage(ctx, prompt) {
  const parts = [];
  if (ctx.repoMap) parts.push(`## Repository map (signatures from other files)\n${ctx.repoMap}`);
  if (ctx.definitions) parts.push(`## Definitions used near the marked spot\n\`\`\`${ctx.lang.fence}\n${ctx.definitions}\n\`\`\``);
  parts.push(`## File: ${ctx.rel} ${ctx.fileNote}\n\`\`\`${ctx.lang.fence}\n${ctx.fileText}\n\`\`\``);
  const where = !ctx.enclosing ? ''
    : needsAsync(ctx.enclosing.signature)
      // A body-only answer cannot add `async`, so models wrap everything in Task.Run(async () => ...) to get a Task.
      ? `\n\nThe marked spot is INSIDE \`${ctx.enclosing.signature}\`, which returns a Task/Promise but is not \`async\`. `
        + 'Rewrite the WHOLE method, signature included, with `async` added, and return results directly. Never use Task.Run to produce the Task.'
      : `\n\nThe marked spot is INSIDE \`${ctx.enclosing.signature}\`: write only the statements that go there, not the method signature.`;
  parts.push(`## Task\n${prompt.trim()}${where}\n\nWrite what goes at the marked spot now (only what the task asks for): one fenced code block, then optional NOTE: lines.`);
  return parts.join('\n\n');
}

export function feedbackMessage(errors, candidateLines, previousIdentical, outlineFor = () => null) {
  const shown = errors.slice(0, 12).map(e => {
    const where = e.inRegion && e.regionLine != null ? ` (your line ${e.regionLine + 1}: \`${(candidateLines[e.regionLine] || '').trim()}\`)` : ` (${e.file}:${e.line})`;
    return `- ${e.code ? e.code + ': ' : ''}${e.message}${where}`;
  }).join('\n');
  // Every type named in an error message: show its real API, so "no member X" turns into "use Y".
  const named = [...new Set(errors.flatMap(e => [...e.message.matchAll(/'([A-Za-z_][\w.]*?)(?:<[^']*>)?'/g)].map(m => m[1].split('.').pop())))];
  const outlines = named.map(outlineFor).filter(Boolean);
  const api = outlines.length ? `\n\nThe real definitions of the types in those errors (use only these members):\n\`\`\`\n${outlines.join('\n\n')}\n\`\`\`` : '';
  return `${previousIdentical ? 'Your answer was identical to the previous one, which failed. Change approach.\n' : ''}The code was compiled with your snippet in place and the compiler reported NEW errors:\n${shown}\n\nFix them.${api}\n\nReply again with the COMPLETE code for the marked spot (all of it, not only the changed lines) in one fenced code block.`;
}

export function unchangedMessage(prompt) {
  return `Your code is identical to the original, so it does not do the task. The task is: "${prompt.trim()}". `
    + 'Do it, even if it changes the signature, return type or public API; the user asked for exactly that and will fix any callers. '
    + 'Reply again with the COMPLETE changed code for the marked spot in one fenced code block.';
}

// `public Task<int> Get()` / `function f(): Promise<X>` without `async`: the body needs `await`, so the signature must change.
export function needsAsync(signature) {
  return /\b(Task|ValueTask)\b|\bPromise\s*</.test(signature) && !/\basync\b/.test(signature) && !/\binterface\b|\babstract\b/.test(signature);
}
