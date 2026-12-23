// Fast tests: no model, no compiler.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractDefs } from '../src/repomap.mjs';
import { buildContext, markRegion } from '../src/context.mjs';
import { parseReply, fitToRegion, applyRegion } from '../src/output.mjs';
import { parseErrors, newErrors, detectCheck } from '../src/check.mjs';
import { feedbackMessage, userMessage } from '../src/prompt.mjs';
import { tempFixture, lineOf } from './helpers.mjs';

test('repo map: C# definitions and signatures', async () => {
  const dir = tempFixture();
  const src = fs.readFileSync(path.join(dir, 'src/Money.cs'), 'utf8');
  const defs = await extractDefs('src/Money.cs', src);
  const add = defs.find(d => d.name === 'Add');
  assert.equal(add.signature, 'public Money Add(Money other)');
  assert.equal(add.parent, 'Money');
  assert.ok(defs.find(d => d.name === 'Money' && d.isType));
  assert.ok(defs.find(d => d.name === 'IsNegative'));
});

test('repo map: TypeScript and Rust definitions', async () => {
  const ts = await extractDefs('a.ts', 'export interface User { id: string }\nexport class Repo {\n  find(id: string): User | null { return null; }\n}\nexport const make = (n: number) => n * 2;\nfunction inner() { const x = () => 1; }');
  assert.deepEqual(ts.map(d => d.name).sort(), ['Repo', 'User', 'find', 'id', 'inner', 'make'].sort());
  const rs = await extractDefs('a.rs', 'pub struct Ledger { entries: Vec<i64> }\nimpl Ledger {\n  pub fn total(&self) -> i64 { self.entries.iter().sum() }\n}');
  assert.ok(rs.find(d => d.name === 'total' && d.signature.startsWith('pub fn total(&self) -> i64')));
});

test('context: pulls in the APIs the region uses, and knows the enclosing method', async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/LedgerService.cs');
  const text = fs.readFileSync(file, 'utf8');
  const line = lineOf(file, 'throw new NotImplementedException();', 1);
  const ctx = await buildContext({ root: dir, file, text, startLine: line, endLine: line, prompt: 'Implement Transfer between two accounts', readFile: r => fs.readFileSync(path.join(dir, r), 'utf8') });
  assert.match(ctx.definitions, /Account\? Find\(Guid id\)/);
  assert.match(ctx.definitions, /public Money Subtract\(Money other\)/);
  assert.match(ctx.definitions, /internal void Apply\(Entry entry\)/);
  assert.equal(ctx.enclosing.name, 'Transfer');
  const msg = userMessage(ctx, 'Implement Transfer');
  assert.match(msg, />>> REGION START/);
  assert.match(msg, /INSIDE `public void Transfer/);
  assert.match(ctx.outlineFor('Money'), /public Money Add\(Money other\);/);
});

test('markRegion: replace and insert markers', () => {
  const lines = ['a', 'b', 'c'];
  assert.deepEqual(markRegion(lines, 1, 1, '//'), ['a', '// >>> REGION START (replace everything until REGION END)', 'b', '// <<< REGION END', 'c']);
  assert.deepEqual(markRegion(lines, 1, 0, '#'), ['a', '# >>> INSERT HERE', 'b', 'c']);
});

test('parseReply: fenced, unclosed, unfenced, notes', () => {
  assert.deepEqual(parseReply('PLAN: set x\n```csharp\nvar x = 1;\n```\nNOTE: x is unused'), { code: 'var x = 1;', notes: ['x is unused'], plan: 'set x' });
  assert.equal(parseReply('```cs\nvar y = 2;\nvar z = 3;').code, 'var y = 2;\nvar z = 3;');
  assert.equal(parseReply('var q = 4;\nNOTE: hi').code, 'var q = 4;');
});

test('fitToRegion: keeps the model\'s own closing brace, re-indents, strips echoed context', () => {
  const lines = ['    public void T()', '    {', '        throw new X();', '    }'];
  assert.deepEqual(fitToRegion('if (a) {\n    b();\n}', lines, 2, 2), ['        if (a) {', '            b();', '        }']);
  const echoed = ['class A', '{', '    int F() => 1;', '    // >>> INSERT HERE', '}'];
  assert.deepEqual(fitToRegion('int F() => 1;\nint G() => 2;', ['class A', '{', '    int F() => 1;', '}'], 3, 2), ['    int G() => 2;']);
  assert.ok(echoed);
});

test('applyRegion: replace and insert', () => {
  assert.deepEqual(applyRegion(['a', 'b', 'c'], 1, 1, ['X', 'Y']), ['a', 'X', 'Y', 'c']);
  assert.deepEqual(applyRegion(['a', 'b', 'c'], 1, 0, ['X']), ['a', 'X', 'b', 'c']);
});

test('parseErrors: dotnet, tsc, cargo, go', () => {
  const out = [
    '/tmp/sh/src/LedgerService.cs(25,13): error CS0019: Operator \'<\' cannot be applied to operands of type \'Money\' and \'Money\' [/tmp/sh/Ledger.csproj]',
    '/tmp/sh/src/LedgerService.cs(25,13): error CS0019: Operator \'<\' cannot be applied to operands of type \'Money\' and \'Money\' [/tmp/sh/Ledger.csproj]',
    'src/x.cs(3,1): warning CS0168: unused',
    'src/app.ts(4,7): error TS2339: Property \'foo\' does not exist on type \'Bar\'.',
    'src/main.rs:3:5: error[E0425]: cannot find value `x` in this scope',
    './main.go:9:2: undefined: thing',
  ].join('\n');
  const errs = parseErrors(out, '/tmp/sh');
  assert.equal(errs.length, 4);
  assert.deepEqual(errs[0], { file: 'src/LedgerService.cs', line: 25, col: 13, code: 'CS0019', message: "Operator '<' cannot be applied to operands of type 'Money' and 'Money'" });
  assert.equal(errs[1].code, 'TS2339');
  assert.equal(errs[2].code, 'E0425');
  assert.equal(errs[3].file, 'main.go');
});

test('newErrors: pre-existing errors are ignored even when lines shift', () => {
  const base = [{ file: 'a.cs', line: 10, code: 'CS1', message: 'm' }];
  const now = [{ file: 'a.cs', line: 14, code: 'CS1', message: 'm' }, { file: 'a.cs', line: 5, code: 'CS2', message: 'n' }];
  assert.deepEqual(newErrors(base, now).map(e => e.code), ['CS2']);
});

test('feedback shows the real API of types named in errors', () => {
  const msg = feedbackMessage([{ code: 'CS1061', message: "'Money' does not contain a definition for 'Negate'", inRegion: true, regionLine: 0 }],
    ['var m = amount.Negate();'], false, n => (n === 'Money' ? 'public readonly record struct Money { Subtract }' : null));
  assert.match(msg, /your line 1: `var m = amount.Negate\(\);`/);
  assert.match(msg, /record struct Money \{ Subtract \}/);
});

test('detectCheck: dotnet for the fixture, configured command wins, false disables', () => {
  const dir = tempFixture();
  assert.match(detectCheck(dir, null), /^dotnet build "Ledger.csproj"/);
  assert.equal(detectCheck(dir, 'make check'), 'make check');
  assert.equal(detectCheck(dir, false), null);
});

test('detectCheck: an auto-detected check is only used for files it compiles', () => {
  const dir = tempFixture();   // has Ledger.csproj
  assert.match(detectCheck(dir, null, path.join(dir, 'src/Account.cs')), /^dotnet build/);
  assert.equal(detectCheck(dir, null, path.join(dir, 'day1.cpp')), null);    // C++ next to a C# project: unverified
  assert.equal(detectCheck(dir, null, path.join(dir, 'x.ts')), null);         // no tsconfig
  assert.equal(detectCheck(dir, 'make check', path.join(dir, 'day1.cpp')), 'make check'); // configured: always
});

test('redefinedNames: an answer that re-implements a function already in the file is caught', async () => {
  const { redefinedNames } = await import('../src/job.mjs');
  // The real case: asked for a comment explaining an error, the model also wrote parse_input.
  const outside = '#include <iostream>\n/* puzzle text */\n\nint parse_input(std::string input) {\n    \n}\n\nint main (int argc, char *argv[]) {\n    return 0;\n}';
  const answer = '/*\nThe error means...\n*/\n\n#include <string>\n\nint parse_input(std::string input) {\n    return 0;\n}';
  assert.deepEqual(await redefinedNames('day1.cpp', outside, answer, 'explain this error in a multiline comment'), ['parse_input']);
  assert.deepEqual(await redefinedNames('day1.cpp', outside, '/* only a comment */', 'explain this'), []);
  assert.deepEqual(await redefinedNames('day1.cpp', outside, answer, 'replace parse_input with a faster one'), []);
  assert.deepEqual(await redefinedNames('day1.cpp', outside, 'if (x) {\n}\nint helper(int a) {\n}', 'add a helper'), []);
  // Languages with a grammar use tree-sitter.
  const cs = 'class A {\n  public int Get() { return 1; }\n}';
  assert.deepEqual(await redefinedNames('A.cs', cs, 'public int Get() { return 2; }', 'add a method'), ['Get']);
  // Constructors are not redefinitions: the first one, or another overload.
  assert.deepEqual(await redefinedNames('A.cs', cs, 'public A(int x) { }', 'add a constructor'), []);
  const withCtor = 'class A {\n  public A() { }\n}';
  assert.deepEqual(await redefinedNames('A.cs', withCtor, 'public A(int x) { }', 'add a constructor taking x'), []);
});

test('prompt: only what the task asks, and comment-only tasks get only a comment', async () => {
  const { SYSTEM } = await import('../src/prompt.mjs');
  assert.match(SYSTEM, /Do ONLY what the task asks/);
  assert.match(SYSTEM, /ONLY a comment/);
});

test('enclosingStatement: cursor on code means the whole declaration/statement', async () => {
  const { enclosingStatement } = await import('../src/repomap.mjs');
  const ts = [
    'let pixelArray: number[][] = Array.from({ length: 800 }, () => Array(600).fill(0));', // 0
    '',
    'function drawPixel(x: number, y: number, color: number): void {',                     // 2
    '    if (x >= 0 && x < 800 && y >= 0 && y < 600) {',
    '        pixelArray[x][y] = color;',                                                   // 4
    '    }',
    '}',                                                                                   // 6
    'export class Game {',                                                                 // 7
    '  tick(): void {',
    '    this.n++;',                                                                       // 9
    '  }',
    '  n = 0;',                                                                            // 11
    '}',
  ].join('\n');
  assert.deepEqual(await enclosingStatement('a.ts', ts, 0).then(r => [r.startLine, r.endLine]), [0, 0]);
  assert.deepEqual(await enclosingStatement('a.ts', ts, 4).then(r => [r.startLine, r.endLine]), [2, 6]);
  assert.deepEqual(await enclosingStatement('a.ts', ts, 9).then(r => [r.startLine, r.endLine]), [8, 10]);
  assert.deepEqual(await enclosingStatement('a.ts', ts, 11).then(r => [r.startLine, r.endLine]), [11, 11]);
  const cs = 'namespace L;\npublic class A\n{\n    public int F(int x)\n    {\n        return x;\n    }\n}';
  assert.deepEqual(await enclosingStatement('a.cs', cs, 5).then(r => [r.startLine, r.endLine]), [3, 6]);
});

test('inline completion: FIM prompt has prefix/suffix and outlines of types used nearby', async () => {
  const { buildFimPrompt, cleanCompletion } = await import('../src/complete.mjs');
  const dir = tempFixture();
  const text = 'namespace Ledger;\npublic sealed class Svc\n{\n    private readonly IAccountRepository _accounts;\n    public Svc(IAccountRepository accounts)\n    {\n        \n    }\n}\n';
  const { prompt, stop } = await buildFimPrompt({ root: dir, file: path.join(dir, 'src/Svc.cs'), text, line: 6, col: 8 });
  assert.match(prompt, /<\|file_sep\|>src\/Ports\.cs\npublic interface IAccountRepository \{\n {4}Account\? Find\(Guid id\);/);
  assert.match(prompt, /<\|file_sep\|>src\/Svc\.cs\n<\|fim_prefix\|>[\s\S]*public Svc\(IAccountRepository accounts\)\n {4}\{\n {8}<\|fim_suffix\|>\n {4}\}\n\}/);
  assert.ok(prompt.endsWith('<|fim_middle|>'));
  assert.ok(stop.includes('<|endoftext|>'));
  // The model often keeps going into the code after the cursor: cut that.
  assert.equal(cleanCompletion('_accounts = accounts;\n    }', '', '\n    }\n}'), '_accounts = accounts;');
  // Text after the cursor on the same line: single-line suggestion only.
  assert.equal(cleanCompletion('Count();\nfoo();', '', ');\nbar'), 'Count();');
  // Mid-statement: finish this line only (the model otherwise continues the pattern: int a = 5; int b = 5; ...).
  const pre = 'int main() {\n    int x = 5;\n    int z';
  assert.equal(cleanCompletion(' = 5;\n    int a = 5;\n    int b = 5;', pre, '\n}'), ' = 5;');
  // Blank line or right after `{`: a multi-line suggestion is fine.
  assert.equal(cleanCompletion('int a = 1;\n    int b = 2;', 'int main() {\n    ', '\n}'), 'int a = 1;\n    int b = 2;');
  assert.equal(cleanCompletion('\n    return 0;', 'int main() {', '\n}'), '\n    return 0;');
});

test('repo map skips compiled .js that sits next to its .ts source', async () => {
  const { listSourceFiles } = await import('../src/repomap.mjs');
  const dir = tempFixture();
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web/script.ts'), 'const a = 1;');
  fs.writeFileSync(path.join(dir, 'web/script.js'), 'var a = 1;');
  fs.writeFileSync(path.join(dir, 'web/other.js'), 'var b = 1;');
  const files = listSourceFiles(dir).map(f => path.basename(f));
  assert.ok(files.includes('script.ts') && files.includes('other.js') && !files.includes('script.js'));
});

test('inline completion: never closes the enclosing block or redefines an existing function', async () => {
  const { cleanCompletion } = await import('../src/complete.mjs');
  const prefix = 'function drawBackground(): void {\n  fill();\n}\nfunction update(): void {\n  rotationAngle = ';
  const suffix = '\n}\n';
  const model = '(rotationAngle + 1) % 360; // spin\n}\n\nfunction drawBackground(): void {\n  fill();\n}';
  assert.equal(cleanCompletion(model, prefix, suffix), '(rotationAngle + 1) % 360; // spin');
  // A complete inner block is fine.
  assert.equal(cleanCompletion('if (x) {\n  y();\n}\nz();', 'function g() {\n  ', '\n}'), 'if (x) {\n  y();\n}\nz();');
});

test('fitToRegion: first line flush-left, rest at file indentation -> all lines aligned', () => {
  const lines = ['    public Money BalanceAt()', '    {', '        throw new X();', '    }'];
  assert.deepEqual(fitToRegion('var a = F();\n        var b = G(a);\n\n        return b;', lines, 2, 2),
    ['        var a = F();', '        var b = G(a);', '', '        return b;']);
  // A first line that opens a block keeps its body deeper.
  assert.deepEqual(fitToRegion('if (a) {\n    b();\n}', lines, 2, 2), ['        if (a) {', '            b();', '        }']);
});

test('rules: language-tagged sections only apply to matching files; untagged apply everywhere', async () => {
  const { filterRules } = await import('../src/config.mjs');
  const text = '# header\n## General\n- reuse\n## Explicit types [cs ts rs]\n- spell types\n## C# [cs]\n- no var\n## Rust [rs]\n- no unwrap';
  const cs = filterRules(text, 'src/A.cs');
  assert.match(cs, /reuse/); assert.match(cs, /spell types/); assert.match(cs, /no var/); assert.doesNotMatch(cs, /unwrap/);
  assert.doesNotMatch(cs, /\[cs/);
  const js = filterRules(text, 'web/app.js');
  assert.match(js, /reuse/); assert.doesNotMatch(js, /spell types|no var|unwrap/);
  assert.match(filterRules(text, null), /unwrap/); // no file: everything
});

test('learn: parse the proposed rule, append under per-scope Learned sections without duplicates', async () => {
  const { parseRuleReply, appendRule } = await import('../src/learn.mjs');
  const { needsAsync } = await import('../src/prompt.mjs');
  assert.deepEqual(parseRuleReply('RULE: - Use `async`.\nSCOPE: .cs, ts'), { rule: 'Use `async`.', scope: ['cs', 'ts'] });
  assert.deepEqual(parseRuleReply('RULE: Name things well\nSCOPE: all').scope, []);
  assert.equal(parseRuleReply('no idea'), null);
  const f = path.join(tempFixture(), 'r', 'rules.md');
  fs.mkdirSync(path.dirname(f));
  fs.writeFileSync(f, '## General\n- reuse\n\n## Rust [rs]\n- no unwrap\n');
  appendRule(f, 'one', ['cs']);
  appendRule(f, 'two', ['cs']);
  appendRule(f, 'three', []);
  assert.equal(appendRule(f, 'ONE', ['cs']).added, false);
  assert.equal(fs.readFileSync(f, 'utf8'), '## General\n- reuse\n\n## Rust [rs]\n- no unwrap\n\n## Learned [cs]\n- one\n- two\n\n## Learned\n- three\n');
  assert.equal(needsAsync('public Task<int> CountAsync()'), true);
  assert.equal(needsAsync('public async Task<int> CountAsync()'), false);
  assert.equal(needsAsync('function load(): Promise<User>'), true);
  assert.equal(needsAsync('public int Count()'), false);
});

test('context: only files in the target language; a file with no grammar gets only itself', async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'pair-lang-'));
  fs.writeFileSync(path.join(dir, 'pipeline.rs'), 'pub struct Config {}\npub fn find_common() {}\n');
  fs.writeFileSync(path.join(dir, 'Util.cs'), 'class Util { public static int FindCommon() { return 1; } }\n');
  const cpp = 'int parse_input(std::string input) {\n}\n\nint main() {\n    return 0;\n}';
  const readFile = rel => { try { return fs.readFileSync(path.join(dir, rel), 'utf8'); } catch { return null; } };
  const c = await buildContext({ root: dir, file: path.join(dir, 'day1.cpp'), text: cpp, startLine: 2, endLine: 1, prompt: 'find common ids', readFile });
  assert.equal(c.repoMap || '', '');
  assert.doesNotMatch(c.definitions || '', /Config|FindCommon|find_common/);
  const cs = await buildContext({ root: dir, file: path.join(dir, 'App.cs'), text: 'class App {\n\n}', startLine: 1, endLine: 0, prompt: 'call FindCommon', readFile });
  assert.match((cs.definitions || '') + (cs.repoMap || ''), /FindCommon/);
  assert.doesNotMatch((cs.definitions || '') + (cs.repoMap || ''), /pipeline\.rs|find_common/);
});

test('review: parseReview reads ISSUE | LOCAL lines; verifyQuotes keeps only quotes found outside the new code', async () => {
  const { parseReview, verifyQuotes } = await import('../src/review.mjs');
  const issues = parseReview('PLAN nothing\nISSUE: throw instead | LOCAL: `?? throw new LedgerException("x");`\n- ISSUE: rename | LOCAL: int  count = 0;\nISSUE: no quote |\nOK');
  assert.deepEqual(issues, [{ change: 'throw instead', local: '?? throw new LedgerException("x");' }, { change: 'rename', local: 'int  count = 0;' }]);
  assert.deepEqual(parseReview('OK'), []);
  const outside = 'var a = Find(id)\n    ?? throw new LedgerException("x");\nint count = 0;';
  const { kept, dropped } = verifyQuotes([...issues, { change: 'x', local: 'made up code here();' }, { change: 'y', local: 'int' }], outside);
  assert.deepEqual(kept.map(i => i.change), ['throw instead', 'rename'], 'whitespace differences do not matter');
  assert.deepEqual(dropped.map(i => i.change), ['x', 'y'], 'invented and too-short quotes are dropped');
});

test('review: parseFailureCheck reports a real difference, and nothing when a quote is invented or both do the same', async () => {
  const { parseFailureCheck } = await import('../src/review.mjs');
  const mine = 'return Array.Empty<Entry>();', theirs = 'var a = _accounts.Find(id) ?? throw new LedgerException("x");';
  const reply = (n, ng, e, eg, same) => `NEW: ${n}\nNEW GIVES: ${ng}\nEXISTING: ${e}\nEXISTING GIVES: ${eg}\nSAME: ${same}`;
  const check = r => parseFailureCheck(r, `if (a is null)\n{\n    ${mine}\n}`, `    ${theirs}\n`);
  const [issue] = check(reply(mine, 'returns empty', theirs, 'throws LedgerException', 'no'));
  assert.match(issue.change, /returns empty where the existing code throws LedgerException/);
  assert.equal(issue.local, theirs);
  assert.deepEqual(check(reply(mine, 'returns empty', theirs, 'throws LedgerException', 'yes')), []);
  assert.deepEqual(check(reply(theirs, 'throws LedgerException', theirs, 'throws LedgerException', 'no')), []);
  assert.deepEqual(check(reply(mine, 'returns empty', 'throw new Invented();', 'throws', 'no')), []);
  assert.deepEqual(check(reply('NONE', 'NONE', 'NONE', 'NONE', 'yes')), []);
  assert.deepEqual(check('OK'), []);
});
