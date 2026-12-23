// Verification: compile the project with the snippet in place, in a private copy of the repo (the
// "shadow"), so your real working tree and open buffers are never touched. Only errors that the
// snippet introduces count: your half-written code elsewhere is allowed to be broken.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { EXCLUDED_DIRS } from './repomap.mjs';

// Build outputs stay in the shadow between runs (incremental builds); never copied from the repo.
const SHADOW_SKIP = new Set([...EXCLUDED_DIRS].filter(d => d !== 'packages'));

// Which build tool can verify which files. An auto-detected check is only used for a file it actually compiles:
// a C# solution somewhere in the tree says nothing about a .cpp file (seen: `dotnet build ledger/Ledger.sln`
// "verified" a C++ snippet that redefined a function). No matching tool = unverified, never falsely verified.
const CHECK_EXTS = {
  dotnet: ['.cs'],
  cargo: ['.rs'],
  tsc: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
  go: ['.go'],
};

// file: the target file. Without it (e.g. `pair doctor`) any detected check is returned.
export function detectCheck(root, configured, file = null) {
  if (configured === false) return null;
  if (typeof configured === 'string' && configured.trim()) return configured;
  const ext = file ? path.extname(file).toLowerCase() : null;
  const fits = tool => !ext || CHECK_EXTS[tool].includes(ext);
  const list = d => { try { return fs.readdirSync(d); } catch { return []; } };
  const top = list(root);
  const dotnet = target => `dotnet build "${target}" --nologo -v q -clp:NoSummary`;
  if (fits('dotnet')) {
    const sln = top.find(f => f.endsWith('.sln') || f.endsWith('.slnx'));
    if (sln) return dotnet(sln);
    const csproj = top.find(f => f.endsWith('.csproj'));
    if (csproj) return dotnet(csproj);
  }
  if (fits('cargo') && top.includes('Cargo.toml')) return 'cargo check --quiet --message-format short';
  if (fits('tsc') && top.includes('tsconfig.json')) return 'npx --no-install tsc --noEmit --pretty false';
  if (fits('go') && top.includes('go.mod')) return 'go build ./...';
  // A solution one level down (repo/src/App.sln).
  if (fits('dotnet')) {
    for (const d of top) {
      const sub = list(path.join(root, d)).find(f => f.endsWith('.sln') || f.endsWith('.csproj'));
      if (sub && !SHADOW_SKIP.has(d)) return dotnet(`${d}/${sub}`);
    }
  }
  return null;
}

export function shadowDir(root) {
  const h = crypto.createHash('sha1').update(path.resolve(root).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), 'pair-shadow', h);
}

// Mirror the repo into the shadow: copy changed files, delete removed ones, keep build output.
export function syncShadow(root) {
  const dest = shadowDir(root);
  const manifestFile = path.join(dest, '.pair-manifest.json');
  let old = {};
  try { old = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch {}
  const now = {};
  const walk = rel => {
    const abs = path.join(root, rel);
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isDirectory()) {
        if (SHADOW_SKIP.has(e.name)) continue;
        walk(r);
      } else if (e.isFile()) {
        const st = fs.statSync(path.join(root, r));
        const key = `${st.mtimeMs}:${st.size}`;
        now[r] = key;
        if (old[r] !== key || !fs.existsSync(path.join(dest, r))) {
          fs.mkdirSync(path.dirname(path.join(dest, r)), { recursive: true });
          fs.copyFileSync(path.join(root, r), path.join(dest, r));
        }
      }
    }
  };
  fs.mkdirSync(dest, { recursive: true });
  walk('');
  for (const r of Object.keys(old)) if (!now[r]) fs.rmSync(path.join(dest, r), { force: true });
  // node_modules is too big to copy: link it (a junction works without admin rights on Windows).
  const nm = path.join(root, 'node_modules');
  const nmLink = path.join(dest, 'node_modules');
  if (fs.existsSync(nm) && !fs.existsSync(nmLink)) {
    try { fs.symlinkSync(nm, nmLink, process.platform === 'win32' ? 'junction' : 'dir'); } catch {}
  }
  fs.writeFileSync(manifestFile, JSON.stringify(now));
  return dest;
}

export function runCommand(command, cwd, timeoutSec, signal) {
  return new Promise(resolve => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' } });
    let out = '';
    const onData = d => { out += d.toString(); if (out.length > 2_000_000) out = out.slice(-1_000_000); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const kill = () => { try { process.platform === 'win32' ? spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']) : child.kill('SIGKILL'); } catch {} };
    const timer = setTimeout(() => { out += `\nTIMEOUT after ${timeoutSec}s`; kill(); }, timeoutSec * 1000);
    signal?.addEventListener('abort', kill, { once: true });
    child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? 1, output: out }); });
    child.on('error', e => { clearTimeout(timer); resolve({ code: 127, output: String(e) }); });
  });
}

const PATTERNS = [
  // MSBuild / dotnet / tsc:  path(12,5): error CS0103: The name 'x' does not exist ... [proj.csproj]
  /^\s*(?<file>[^\s(][^(]*?)\((?<line>\d+),(?<col>\d+)\):\s*(?<sev>error|warning)\s+(?<code>[A-Za-z]+\d+):\s*(?<msg>.+?)(?:\s+\[[^\]]+\])?\s*$/,
  // cargo --message-format short:  src/main.rs:3:5: error[E0425]: cannot find value `x`
  /^(?<file>[^\s:][^:]*?):(?<line>\d+):(?<col>\d+):\s*(?<sev>error|warning)(?:\[(?<code>\w+)\])?:\s*(?<msg>.+)$/,
  // go build:  ./main.go:3:5: undefined: x
  /^(?<file>[^\s:][^:]*?\.go):(?<line>\d+):(?<col>\d+):\s*(?<msg>.+)$/,
];

export function parseErrors(output, cwd) {
  const seen = new Set();
  const errors = [];
  for (const raw of output.split(/\r?\n/)) {
    for (const re of PATTERNS) {
      const m = raw.match(re);
      if (!m) continue;
      const g = m.groups;
      if ((g.sev || 'error') !== 'error') break;
      let file = g.file.trim();
      if (path.isAbsolute(file) || /^[A-Za-z]:[\\/]/.test(file)) file = path.relative(cwd, file);
      file = file.split(/[\\/]/).join('/').replace(/^\.\//, '');
      const e = { file, line: Number(g.line), col: Number(g.col), code: g.code || '', message: g.msg.trim() };
      const key = `${e.file}:${e.line}:${e.col}:${e.code}:${e.message}`;
      if (!seen.has(key)) { seen.add(key); errors.push(e); }
      break;
    }
  }
  return errors;
}

const identity = e => `${e.file}|${e.code}|${e.message}`;

// Errors present now that were not present in the baseline (compared without line numbers, since the
// snippet shifts lines).
export function newErrors(baseline, current) {
  const counts = new Map();
  for (const e of baseline) counts.set(identity(e), (counts.get(identity(e)) || 0) + 1);
  const fresh = [];
  for (const e of current) {
    const k = identity(e);
    if (counts.get(k) > 0) counts.set(k, counts.get(k) - 1);
    else fresh.push(e);
  }
  return fresh;
}

export async function runCheck(command, shadow, rel, text, timeoutSec, signal) {
  const target = path.join(shadow, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  const started = Date.now();
  const r = await runCommand(command, shadow, timeoutSec, signal);
  return { exitCode: r.code, errors: parseErrors(r.output, shadow), output: r.output, seconds: (Date.now() - started) / 1000 };
}

// After a job, the shadow's copy of the target holds a candidate: force it to be re-copied next sync.
export function forgetShadowFile(root, rel) {
  const manifestFile = path.join(shadowDir(root), '.pair-manifest.json');
  try {
    const m = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    delete m[rel.split('/').join(path.sep)];
    delete m[rel];
    fs.writeFileSync(manifestFile, JSON.stringify(m));
  } catch {}
}
