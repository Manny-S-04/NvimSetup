// Repository map: every class/method/function signature in the repo, extracted with tree-sitter.
// The model gets the signatures that matter for the code you are writing, so it uses your real APIs
// instead of guessing (the "aider repo map" idea, kept small).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { pairHome } from './config.mjs';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(HERE, '..', 'vendor');
const Parser = require(path.join(VENDOR, 'web-tree-sitter', 'tree-sitter.js'));

export const EXCLUDED_DIRS = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'build', 'target', '.vs', '.vscode',
  '.idea', '.pair', 'coverage', 'packages', '.factory', '__pycache__', '.venv', 'venv', 'TestResults']);

export const LANGS = {
  '.cs': { grammar: 'c_sharp', fence: 'csharp', comment: '//' },
  '.ts': { grammar: 'typescript', fence: 'ts', comment: '//' },
  '.tsx': { grammar: 'tsx', fence: 'tsx', comment: '//' },
  '.js': { grammar: 'javascript', fence: 'js', comment: '//' },
  '.mjs': { grammar: 'javascript', fence: 'js', comment: '//' },
  '.cjs': { grammar: 'javascript', fence: 'js', comment: '//' },
  '.jsx': { grammar: 'javascript', fence: 'jsx', comment: '//' },
  '.rs': { grammar: 'rust', fence: 'rust', comment: '//' },
  '.lua': { grammar: 'lua', fence: 'lua', comment: '--' },
  '.py': { grammar: 'python', fence: 'python', comment: '#' },
  '.go': { grammar: 'go', fence: 'go', comment: '//' },
};

// Node types that count as definitions, per grammar.
const DEF_TYPES = {
  c_sharp: ['class_declaration', 'struct_declaration', 'record_declaration', 'record_struct_declaration', 'interface_declaration',
    'enum_declaration', 'method_declaration', 'constructor_declaration', 'property_declaration', 'field_declaration',
    'delegate_declaration', 'event_declaration', 'event_field_declaration', 'indexer_declaration', 'operator_declaration',
    'enum_member_declaration'],
  typescript: ['class_declaration', 'abstract_class_declaration', 'interface_declaration', 'type_alias_declaration', 'enum_declaration',
    'function_declaration', 'method_definition', 'public_field_definition', 'method_signature', 'property_signature', 'lexical_declaration'],
  rust: ['function_item', 'struct_item', 'enum_item', 'trait_item', 'impl_item', 'type_item', 'const_item', 'static_item', 'mod_item',
    'function_signature_item'],
  lua: ['function_declaration'],
  python: ['class_definition', 'function_definition'],
  go: ['function_declaration', 'method_declaration', 'type_spec'],
};
DEF_TYPES.tsx = DEF_TYPES.typescript;
DEF_TYPES.javascript = ['class_declaration', 'function_declaration', 'method_definition', 'lexical_declaration', 'field_definition'];

const TYPE_KINDS = /^((abstract_)?class|struct|record(_struct)?|interface|enum|trait|impl|type_alias|type|mod)_(declaration|definition|item)$|^type_spec$/;
const BODY_TYPES = /^(declaration_list|class_body|interface_body|enum_body|enum_member_declaration_list|block|statement_block|field_declaration_list|enum_variant_list|declaration_list|object_type|accessor_list|arrow_expression_clause|body|compound_statement)$/;

const CACHE_VERSION = 4;
let initPromise = null;
const languages = new Map();

async function getParser(grammar) {
  if (!initPromise) initPromise = Parser.init({ locateFile: f => path.join(VENDOR, 'web-tree-sitter', f) });
  await initPromise;
  if (!languages.has(grammar)) {
    const file = path.join(VENDOR, 'grammars', `tree-sitter-${grammar}.wasm`);
    languages.set(grammar, await Parser.Language.load(file));
  }
  const p = new Parser();
  p.setLanguage(languages.get(grammar));
  return p;
}

export function langFor(file) {
  return LANGS[path.extname(file).toLowerCase()] || null;
}

function nodeName(node) {
  const n = node.childForFieldName('name');
  if (n) return n.text;
  // C# fields/events: name lives in variable_declarator; TS/JS lexical_declaration: const foo = () => ...
  const stack = [...node.namedChildren];
  while (stack.length) {
    const c = stack.shift();
    if (c.type === 'variable_declarator') return (c.childForFieldName('name') || c.namedChildren[0])?.text || null;
    if (c.type === 'variable_declaration') stack.unshift(...c.namedChildren);
  }
  if (node.type === 'impl_item') return node.childForFieldName('type')?.text || null;
  return null;
}

function signatureOf(node, src) {
  let end = node.endIndex;
  for (const c of node.namedChildren) {
    if (BODY_TYPES.test(c.type) || c.type === node.childForFieldName('body')?.type) {
      // Keep short accessor lists ({ get; private set; }): they are part of the API.
      if (c.type === 'accessor_list' && c.text.length <= 40) continue;
      end = c.startIndex;
      break;
    }
  }
  let sig = src.slice(node.startIndex, end).replace(/\s+/g, ' ').trim();
  sig = sig.replace(/\s*[{=]>?\s*$/, '').replace(/;\s*$/, '').trim();
  if (sig.length > 220) sig = sig.slice(0, 217) + '...';
  return sig;
}

// Extract definitions from one file's text.
// Nodes whose children are "whole things": top-level statements, class/namespace members.
const CONTAINERS = new Set(['program', 'compilation_unit', 'source_file', 'chunk', 'module', 'translation_unit',
  'declaration_list', 'class_body', 'interface_body', 'field_declaration_list', 'file_scoped_namespace_declaration',
  'enum_member_declaration_list', 'export_statement']);

// The declaration or statement the cursor is "on": the child of the nearest container that contains the line.
// Cursor inside a method -> the method. On `let x = ...` at top level -> that statement. Returns null if unknown.
export async function enclosingStatement(file, text, line) {
  const lang = langFor(file);
  if (!lang) return null;
  const parser = await getParser(lang.grammar);
  const tree = parser.parse(text);
  try {
    const lineText = text.split(/\r?\n/)[line] || '';
    const col = Math.max(0, lineText.search(/\S/));
    let node = tree.rootNode.descendantForPosition({ row: line, column: col });
    let best = null;
    while (node && node.parent) {
      if (CONTAINERS.has(node.parent.type) && node.type !== 'comment') { best = node; break; }
      node = node.parent;
    }
    // `export function f() {}`: take the export statement as a whole.
    if (best?.parent?.type === 'export_statement') best = best.parent;
    if (!best) return null;
    return { startLine: best.startPosition.row, endLine: best.endPosition.row, type: best.type };
  } finally {
    tree.delete();
    parser.delete();
  }
}

export async function extractDefs(file, text) {
  const lang = langFor(file);
  if (!lang) return [];
  const parser = await getParser(lang.grammar);
  const tree = parser.parse(text);
  const wanted = new Set(DEF_TYPES[lang.grammar] || []);
  const defs = [];
  const visit = (node, parent) => {
    let here = parent;
    if (wanted.has(node.type)) {
      let name = nodeName(node);
      // TS/JS: only keep `const x = (...) => ...` style lexical declarations.
      if (node.type === 'lexical_declaration' && (!/=>|function/.test(node.text.slice(0, 300))
        || !['program', 'export_statement'].includes(node.parent?.type))) name = null;
      if (name) {
        const def = {
          name, kind: node.type.replace(/_(declaration|definition|item|signature|spec)$/, ''),
          isType: TYPE_KINDS.test(node.type), file,
          startLine: node.startPosition.row, endLine: node.endPosition.row,
          signature: signatureOf(node, text), parent: parent?.name || null,
        };
        defs.push(def);
        if (def.isType) here = def;
      }
    }
    for (const c of node.namedChildren) visit(c, here);
  };
  visit(tree.rootNode, null);
  tree.delete();
  parser.delete();
  return defs;
}

export function listSourceFiles(root, limit = 3000) {
  const out = [];
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= limit) return;
      if (e.isDirectory()) { if (!EXCLUDED_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name)); }
      else if (e.isFile() && langFor(e.name)) out.push(path.join(dir, e.name));
    }
  };
  walk(root);
  // script.js next to script.ts is compiled output: indexing it would show the model every function twice.
  const set = new Set(out.map(f => f.toLowerCase()));
  return out.filter(f => !(/\.(m|c)?js$/i.test(f) && ['.ts', '.tsx'].some(ext => set.has(f.replace(/\.(m|c)?js$/i, ext).toLowerCase()))));
}

function cachePath(root) {
  const h = crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12);
  // Bump CACHE_VERSION whenever extraction changes, so stale entries are not reused.
  return path.join(pairHome(), 'cache', `repomap-v${CACHE_VERSION}-${h}.json`);
}

// Map of relFile -> { defs, idents } for the whole repo, cached by mtime+size.
export async function buildRepoMap(root) {
  const cacheFile = cachePath(root);
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  const files = {};
  let changed = false;
  for (const abs of listSourceFiles(root)) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (st.size > 400_000) continue;
    const key = `${st.mtimeMs}:${st.size}`;
    if (cache[rel]?.key === key) { files[rel] = cache[rel]; continue; }
    const text = fs.readFileSync(abs, 'utf8');
    let defs = [];
    try { defs = await extractDefs(rel, text); } catch { defs = []; }
    files[rel] = { key, defs, idents: identifierCounts(text) };
    changed = true;
  }
  if (changed || Object.keys(cache).length !== Object.keys(files).length) {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify(files));
  }
  return files;
}

export function identifierCounts(text) {
  const counts = {};
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) counts[m[0]] = (counts[m[0]] || 0) + 1;
  return counts;
}
