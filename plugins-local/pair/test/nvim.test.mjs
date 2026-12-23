// The Neovim plugin against a real pair server (scripted model, real dotnet), driven headless.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempFixture, fakeOllama, fakeCodex, lineOf, hasDotnet } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasNvim = (() => { try { execSync('nvim --version', { stdio: 'ignore' }); return true; } catch { return false; } })();

const RIGHT = '```csharp\nvar from = _accounts.Find(fromId) ?? throw new LedgerException($"Unknown account {fromId}");\n'
  + 'var to = _accounts.Find(toId) ?? throw new LedgerException($"Unknown account {toId}");\n'
  + 'if (from.Balance.Subtract(amount).IsNegative) throw new LedgerException("Insufficient funds");\n'
  + 'from.Apply(new Entry(Guid.NewGuid(), from.Id, amount, EntryKind.Debit, _clock.UtcNow, memo));\n'
  + 'to.Apply(new Entry(Guid.NewGuid(), to.Id, amount, EntryKind.Credit, _clock.UtcNow, memo));\n'
  + '_accounts.Save(from);\n_accounts.Save(to);\n```';

async function withServer(fn, reply = RIGHT) {
  const dir = tempFixture();
  const llm = await fakeOllama(() => { const t = Date.now(); while (Date.now() - t < 1500); return reply; });
  const port = 18000 + Math.floor(Math.random() * 1000);
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'config.json'), JSON.stringify({ ollamaUrl: llm.url, model: 'fake', port }));
  const srv = spawn(process.execPath, [path.join(ROOT, 'bin/pair.mjs'), 'serve', '--port', String(port)], { env: process.env, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  try { return await fn({ dir, port }); } finally { srv.kill(); llm.close(); }
}

function runNvim(lua, cwd) {
  const script = path.join(cwd, 'test.lua');
  fs.writeFileSync(script, lua);
  return new Promise(resolve => {
    const p = spawn('nvim', ['--headless', '-u', 'NONE', '--cmd', `set rtp^=${ROOT.split(path.sep).join('/')}`, '-c', `luafile ${script.split(path.sep).join('/')}`], { cwd });
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { out += d; });
    const t = setTimeout(() => p.kill(), 120000);
    p.on('close', () => { clearTimeout(t); resolve(out); });
  });
}

test('nvim: ask, keep editing above, result lands in the right place', { skip: (!hasNvim || !hasDotnet()) && 'needs nvim and dotnet' }, async () => {
  await withServer(async ({ dir, port }) => {
    const file = path.join(dir, 'src/LedgerService.cs');
    const line = lineOf(file, 'throw new NotImplementedException();', 1) + 1;
    const outFile = path.join(dir, 'out.txt');
    const out = await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      require('pair').setup({ url = 'http://127.0.0.1:${port}', poll_ms = 300, server_cmd = false })
      require('pair').ask({ ${line}, ${line} }, 'Implement Transfer')
      -- The user keeps working: 3 new lines at the top of the same buffer while the job runs.
      vim.defer_fn(function() vim.api.nvim_buf_set_lines(0, 0, 0, false, { '// a', '// b', '// c' }) end, 200)
      local ok = vim.wait(60000, function()
        return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n'):find('_accounts.Save%(to%)') ~= nil
      end, 200)
      vim.fn.writefile(vim.api.nvim_buf_get_lines(0, 0, -1, false), '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const text = fs.readFileSync(outFile, 'utf8');
    assert.match(text, /^\/\/ a\n\/\/ b\n\/\/ c\n/, out);
    assert.doesNotMatch(text.split('BalanceAt')[0], /NotImplementedException/, 'Transfer body replaced');
    assert.match(text, /public void Transfer\(Guid fromId, Guid toId, Money amount, string memo\)\n {4}\{\n {8}var from = _accounts\.Find/);
    assert.match(text.split('BalanceAt')[1], /NotImplementedException/, 'BalanceAt untouched');
  });
});

test('nvim: if you edited the region meanwhile, your edit wins and the result opens in a split', { skip: (!hasNvim || !hasDotnet()) && 'needs nvim and dotnet' }, async () => {
  await withServer(async ({ dir, port }) => {
    const file = path.join(dir, 'src/LedgerService.cs');
    const line = lineOf(file, 'throw new NotImplementedException();', 1) + 1;
    const outFile = path.join(dir, 'out.txt');
    await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      local src = vim.api.nvim_get_current_buf()
      require('pair').setup({ url = 'http://127.0.0.1:${port}', poll_ms = 300, server_cmd = false })
      require('pair').ask({ ${line}, ${line} }, 'Implement Transfer')
      vim.defer_fn(function() vim.api.nvim_buf_set_lines(src, ${line - 1}, ${line}, false, { '        // I wrote this myself' }) end, 200)
      vim.wait(60000, function() return #vim.api.nvim_list_bufs() > 1 and vim.api.nvim_buf_get_name(0):find('pair://') ~= nil end, 200)
      local split = vim.api.nvim_buf_get_lines(0, 0, -1, false)
      vim.fn.writefile(vim.list_extend(vim.api.nvim_buf_get_lines(src, 0, -1, false), vim.list_extend({ '=====SPLIT=====' }, split)), '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const [buffer, split] = fs.readFileSync(outFile, 'utf8').split('=====SPLIT=====');
    assert.match(buffer, /I wrote this myself/);
    assert.doesNotMatch(buffer, /_accounts\.Save\(to\)/);
    assert.match(split, /_accounts\.Save\(to\)/);
  });
});

test('nvim: a whole-method answer replaces the whole method, once', { skip: (!hasNvim || !hasDotnet()) && 'needs nvim and dotnet' }, async () => {
  const whole = '```csharp\npublic void Transfer(Guid fromId, Guid toId, Money amount, string memo)\n{\n' + RIGHT.split('\n').slice(1, -1).map(l => '    ' + l).join('\n') + '\n}\n```';
  await withServer(async ({ dir, port }) => {
    const file = path.join(dir, 'src/LedgerService.cs');
    const line = lineOf(file, 'throw new NotImplementedException();', 1) + 1;
    const outFile = path.join(dir, 'out.txt');
    await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      require('pair').setup({ url = 'http://127.0.0.1:${port}', poll_ms = 300, server_cmd = false })
      require('pair').ask({ ${line}, ${line} }, 'Implement Transfer')
      vim.defer_fn(function() vim.api.nvim_buf_set_lines(0, 0, 0, false, { '// shifted' }) end, 200)
      vim.wait(60000, function() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n'):find('_accounts.Save%(to%)') ~= nil end, 200)
      vim.fn.writefile(vim.api.nvim_buf_get_lines(0, 0, -1, false), '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const text = fs.readFileSync(outFile, 'utf8');
    assert.equal(text.match(/public void Transfer/g).length, 1, text);
    assert.match(text, /    public void Transfer\(Guid fromId, Guid toId, Money amount, string memo\)\n    \{\n        var from/);
    assert.match(text.split('BalanceAt')[1], /NotImplementedException/);
  }, whole);
});

test('nvim: normal mode on code changes that function (replaces, does not add)', { skip: (!hasNvim || !hasDotnet()) && 'needs nvim and dotnet' }, async () => {
  const whole = '```csharp\npublic void Deposit(Guid accountId, Money amount, string memo)\n{\n    var account = _accounts.Find(accountId) ?? throw new LedgerException("nope");\n    if (amount.IsNegative) throw new LedgerException("negative");\n    account.Apply(new Entry(Guid.NewGuid(), account.Id, amount, EntryKind.Credit, _clock.UtcNow, memo));\n    _accounts.Save(account);\n}\n```';
  await withServer(async ({ dir, port }) => {
    const file = path.join(dir, 'src/LedgerService.cs');
    const line = lineOf(file, 'account.Apply(new Entry', 1) + 1;
    const outFile = path.join(dir, 'out.txt');
    await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      require('pair').setup({ url = 'http://127.0.0.1:${port}', poll_ms = 300, server_cmd = false })
      vim.api.nvim_win_set_cursor(0, { ${line}, 0 })
      require('pair').ask(nil, 'reject negative deposits')
      vim.wait(60000, function() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\\\n'):find('negative') ~= nil end, 200)
      vim.fn.writefile(vim.api.nvim_buf_get_lines(0, 0, -1, false), '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const text = fs.readFileSync(outFile, 'utf8');
    assert.equal(text.match(/public void Deposit/g).length, 1, text);
    assert.equal(text.match(/account\.Apply\(new Entry/g).length, 1, text);
    assert.match(text, /if \(amount\.IsNegative\)/);
  }, whole);
});

test('nvim: overlapping polls handle a result once (no stacked splits)', { skip: (!hasNvim || !hasDotnet()) && 'needs nvim and dotnet' }, async () => {
  await withServer(async ({ dir, port }) => {
    const file = path.join(dir, 'src/LedgerService.cs');
    const line = lineOf(file, 'throw new NotImplementedException();', 1) + 1;
    const outFile = path.join(dir, 'out.txt');
    await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      local pair = require('pair')
      pair.setup({ url = 'http://127.0.0.1:${port}', poll_ms = 50, server_cmd = false })
      pair.ask({ ${line}, ${line} }, 'Implement Transfer')
      -- Hammer the poller like a slow network would.
      local t = vim.uv.new_timer(); t:start(10, 10, vim.schedule_wrap(function() pair._poll() end))
      vim.wait(60000, function() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\\\n'):find('_accounts.Save%(to%)') ~= nil end, 50)
      vim.wait(1500, function() return false end, 50)
      t:stop()
      local n = 0
      for _, b in ipairs(vim.api.nvim_list_bufs()) do if vim.api.nvim_buf_get_name(b):find('pair://') then n = n + 1 end end
      vim.fn.writefile({ tostring(#vim.api.nvim_list_wins()), tostring(n) }, '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const [wins, scratchBufs] = fs.readFileSync(outFile, 'utf8').trim().split('\n');
    assert.equal(wins, '1', 'no extra windows');
    assert.equal(scratchBufs, '0', 'no result splits for a result that was applied');
  });
});

test('nvim: ghost text is shown inline and accepting inserts it at the cursor', { skip: !hasNvim && 'needs nvim' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/Svc.cs');
  fs.writeFileSync(file, 'class Svc\n{\n    public Svc(IAccountRepository accounts)\n    {\n        \n    }\n}\n');
  const outFile = path.join(dir, 'out.txt');
  await runNvim(`
    vim.cmd('runtime plugin/pair.lua')
    vim.cmd('edit ${file.split(path.sep).join('/')}')
    require('pair').setup({ url = 'http://127.0.0.1:1', server_cmd = false })
    local c = require('pair.complete')
    vim.api.nvim_win_set_cursor(0, { 5, 8 })
    c._show(0, 4, 8, '_accounts = accounts;\\nnext();')
    local marks = vim.api.nvim_buf_get_extmarks(0, vim.api.nvim_create_namespace('pair_ghost'), 0, -1, { details = true })
    local shown = #marks == 1 and marks[1][4].virt_text[1][1] == '_accounts = accounts;' and marks[1][4].virt_lines[1][1][1] == 'next();'
    local unchanged = vim.api.nvim_buf_get_lines(0, 4, 5, false)[1] == '        '
    local accepted = c.accept(true)
    vim.fn.writefile({ tostring(shown), tostring(unchanged), tostring(accepted), vim.api.nvim_buf_get_lines(0, 4, 5, false)[1],
      tostring(#vim.api.nvim_buf_get_extmarks(0, vim.api.nvim_create_namespace('pair_ghost'), 0, -1, {})) }, '${outFile.split(path.sep).join('/')}')
    vim.cmd('qa!')
  `, dir);
  const [shown, unchanged, accepted, line, left] = fs.readFileSync(outFile, 'utf8').split('\n');
  assert.equal(shown, 'true', 'ghost text rendered inline + extra lines below');
  assert.equal(unchanged, 'true', 'ghost text is not in the buffer');
  assert.equal(accepted, 'true');
  assert.equal(line, '        _accounts = accounts;', 'first line accepted at cursor');
  assert.equal(left, '0', 'ghost cleared');
});

test('nvim: pressing the accept key in insert mode inserts the suggestion (no E565)', { skip: !hasNvim && 'needs nvim' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/Rgb.ts');
  fs.writeFileSync(file, 'function f(color: number) {\n    const g = \n}\n');
  const outFile = path.join(dir, 'out.txt');
  const out = await runNvim(`
    vim.cmd('runtime plugin/pair.lua')
    vim.cmd('edit ${file.split(path.sep).join('/')}')
    require('pair').setup({ url = 'http://127.0.0.1:1', server_cmd = false })
    local c = require('pair.complete')
    vim.api.nvim_win_set_cursor(0, { 2, 13 })
    vim.cmd('startinsert!')
    vim.defer_fn(function()
      c._show(0, 1, 14, '(color >> 8) & 0xFF;')
      vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes('<C-l>', true, false, true), 'm', false)
      vim.defer_fn(function()
        vim.fn.writefile({ vim.api.nvim_buf_get_lines(0, 1, 2, false)[1], vim.v.errmsg }, '${outFile.split(path.sep).join('/')}')
        vim.cmd('qa!')
      end, 300)
    end, 200)
  `, dir);
  const [line, err] = fs.readFileSync(outFile, 'utf8').split('\n');
  assert.equal(line, '    const g = (color >> 8) & 0xFF;', out);
  assert.equal(err, '', out);
});

test('nvim: the suggestion stays (shrinking) while you type it, and auto-paired closers are not doubled', { skip: !hasNvim && 'needs nvim' }, async () => {
  const dir = tempFixture();
  const file = path.join(dir, 'src/Rot.ts');
  fs.writeFileSync(file, 'function f() {\n    rotationAngle = \n}\n');
  const outFile = path.join(dir, 'out.txt');
  const out = await runNvim(`
    vim.cmd('runtime plugin/pair.lua')
    vim.cmd('edit ${file.split(path.sep).join('/')}')
    require('pair').setup({ url = 'http://127.0.0.1:1', server_cmd = false, complete = { debounce_ms = 5000 } })
    local c = require('pair.complete')
    local ns = vim.api.nvim_create_namespace('pair_ghost')
    local function ghost()
      local m = vim.api.nvim_buf_get_extmarks(0, ns, 0, -1, { details = true })[1]
      return m and m[4].virt_text[1][1] or '<none>'
    end
    vim.api.nvim_win_set_cursor(0, { 2, 20 })
    vim.cmd('startinsert!')
    local res = {}
    vim.defer_fn(function()
      c._show(0, 1, 20, '(rotationAngle + 1) % 360;')
      -- type "(" like auto-pairs would: "()" with the cursor between
      vim.api.nvim_buf_set_text(0, 1, 20, 1, 20, { '()' })
      vim.api.nvim_win_set_cursor(0, { 2, 21 })
      vim.api.nvim_exec_autocmds('TextChangedI', {})
      table.insert(res, ghost())
      vim.api.nvim_buf_set_text(0, 1, 21, 1, 21, { 'r' })
      vim.api.nvim_win_set_cursor(0, { 2, 22 })
      vim.api.nvim_exec_autocmds('TextChangedI', {})
      table.insert(res, ghost())
      c.accept(false)
      table.insert(res, vim.api.nvim_buf_get_lines(0, 1, 2, false)[1])
      vim.fn.writefile(res, '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    end, 200)
  `, dir);
  const [afterParen, afterR, line] = fs.readFileSync(outFile, 'utf8').split('\n');
  assert.equal(afterParen, 'rotationAngle + 1) % 360;', out);
  assert.equal(afterR, 'otationAngle + 1) % 360;');
  assert.equal(line, '    rotationAngle = (rotationAngle + 1) % 360;');
});

test('nvim: complete_provider / :PairProvider! choose which server the ghost text comes from', { skip: !hasNvim && 'needs nvim' }, async () => {
  const dir = tempFixture();
  const work = await fakeOllama(['fromWork();']);
  const home = await fakeOllama(['fromHome();']);
  const port = 19000 + Math.floor(Math.random() * 900);
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'config.json'), JSON.stringify({
    port, completeFamily: 'qwen',
    providers: { work: { type: 'ollama', url: work.url, model: 'fake', fim: 'qwen' }, home: { type: 'ollama', url: home.url, model: 'fake', fim: 'qwen' } },
    provider: 'work', completeProvider: 'work',
  }));
  const srv = spawn(process.execPath, [path.join(ROOT, 'bin/pair.mjs'), 'serve', '--port', String(port)], { env: process.env, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  const file = path.join(dir, 'src/Svc.cs');
  fs.writeFileSync(file, 'class Svc\n{\n    void Run()\n    {\n        \n    }\n}\n');
  const outFile = path.join(dir, 'out.txt');
  try {
    await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      require('pair').setup({ url = 'http://127.0.0.1:${port}', server_cmd = false, complete_provider = 'home' })
      local c = require('pair.complete')
      local function suggest()
        vim.api.nvim_win_set_cursor(0, { 5, 8 })
        c._state.text = nil
        vim.cmd('PairSuggest')
        vim.wait(10000, function() return c._state.text ~= nil end, 50)
        return c._state.text or 'nil'
      end
      local first = suggest()
      local said = ''
      vim.notify = function(m) said = said .. m end
      vim.cmd('PairProvider! work')
      vim.wait(5000, function() return said:find('ghost text now use work', 1, true) ~= nil end, 20)
      local second = suggest()
      vim.fn.writefile({ first, second }, '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const [first, second] = fs.readFileSync(outFile, 'utf8').split('\n');
    assert.equal(first, 'fromHome();', 'setup({ complete_provider = "home" }) overrides the server default');
    assert.equal(second, 'fromWork();', ':PairProvider! work switches ghost text to work');
    assert.equal(home.requests.length, 1);
    assert.equal(work.requests.length, 1);
  } finally { srv.kill(); work.close(); home.close(); }
});

test('nvim: :PairTeach turns a correction into a rule (via the job provider) and saves it where you pick', { skip: !hasNvim && 'needs nvim' }, async () => {
  await withServer(async ({ dir, port }) => {
    const file = path.join(dir, 'src/LedgerService.cs');
    const outFile = path.join(dir, 'out.txt');
    const out = await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      local pair = require('pair')
      -- provider = 'default' (the single-Ollama setup) proves the request options reach /learn.
      pair.setup({ url = 'http://127.0.0.1:${port}', poll_ms = 300, server_cmd = false, provider = 'default' })
      local res = {}
      res[#res + 1] = 'cmd=' .. vim.fn.exists(':PairTeach')
      local f = '${file.split(path.sep).join('/')}'
      local prev = { job = { file = f, line = 10, created = os.time() }, result = { startLine = 10, code = 'a\\nb\\nc' } }
      res[#res + 1] = 'corr=' .. tostring(pair.is_correction(prev, { file = f, line = 11, prompt = "don't use Task.Run here" }))
      res[#res + 1] = 'plain=' .. tostring(pair.is_correction(prev, { file = f, line = 11, prompt = 'add logging' }))
      res[#res + 1] = 'far=' .. tostring(pair.is_correction(prev, { file = f, line = 90, prompt = "don't do that" }))
      res[#res + 1] = 'other=' .. tostring(pair.is_correction(prev, { file = 'x.cs', line = 11, prompt = "don't do that" }))
      local asked
      vim.ui.select = function(items, opts, on_choice) asked = opts.prompt; on_choice(items[1], 1) end
      vim.notify = function(msg) res[#res + 1] = 'note=' .. msg end
      vim.cmd('PairTeach do not wrap the result in Task.Run')
      vim.wait(20000, function() return vim.iter(res):any(function(l) return l:find('rule added', 1, true) end) end, 100)
      res[#res + 1] = 'asked=' .. tostring(asked)
      vim.fn.writefile(res, '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const res = fs.readFileSync(outFile, 'utf8');
    assert.match(res, /cmd=2/, out);
    assert.match(res, /corr=true/);
    assert.match(res, /plain=false/);
    assert.match(res, /far=false/);
    assert.match(res, /other=false/);
    assert.match(res, /asked=pair learned: \[cs\] Return the value directly/, res);
    assert.match(res, /note=pair: rule added to /, res);
    // Saved as a project rule, next to the project the file belongs to (wherever findRoot puts it).
    const rules = fs.readFileSync(res.match(/rule added to (.*)/)[1].trim(), 'utf8');
    assert.ok(!fs.existsSync(path.join(process.env.PAIR_HOME, 'rules.md')), 'not a global rule');
    assert.match(rules, /Return the value directly instead of wrapping it in Task\.Run/);
  }, 'RULE: Return the value directly instead of wrapping it in Task.Run.\nSCOPE: cs');
});

// :PairRestart drives the real `pair serve --detach` from Neovim; the notifications are what the user sees.
const RESTART_LUA = port => `
  local msgs = {}
  vim.notify = function(m) table.insert(msgs, m) end
  vim.cmd('runtime plugin/pair.lua')
  require('pair').setup({ url = 'http://127.0.0.1:${port}', complete = false })
  local done
  require('pair').restart(function(ok) done = ok end)
  vim.wait(30000, function() return done ~= nil end, 100)
  table.insert(msgs, 'RESULT ' .. tostring(done))
  vim.fn.writefile(vim.split(table.concat(msgs, '\\n'), '\\n'), 'out.txt')
  vim.cmd('qa!')
`;

const shutdown = port => fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST' }).catch(() => {});

test('nvim: :PairRestart stops the running server and starts a new one', { skip: !hasNvim && 'needs nvim' }, async () => {
  await withServer(async ({ dir, port }) => {
    try {
      await runNvim(RESTART_LUA(port), dir);
      const out = fs.readFileSync(path.join(dir, 'out.txt'), 'utf8');
      assert.match(out, /pair: stopping the server/);
      assert.match(out, /pair: server is up/);
      assert.match(out, /RESULT true/);
      assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200, 'new server answers');
    } finally { await shutdown(port); }
  });
});

test('nvim: :PairRestart with no server running just starts it', { skip: !hasNvim && 'needs nvim' }, async () => {
  const dir = tempFixture();
  const port = 19000 + Math.floor(Math.random() * 1000);
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'config.json'), JSON.stringify({ model: 'fake', port }));
  try {
    await runNvim(RESTART_LUA(port), dir);
    const out = fs.readFileSync(path.join(dir, 'out.txt'), 'utf8');
    assert.match(out, /pair: server is not running/);
    assert.doesNotMatch(out, /stopping/);
    assert.match(out, /pair: server is up/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  } finally { await shutdown(port); }
});

test('nvim: a job whose provider is unusable opens the picker, and runs on what you pick', { skip: !hasNvim && 'needs nvim' }, async () => {
  const dir = tempFixture();
  const llm = await fakeOllama(['```cs\nint picked = 1;\n```']);
  const codex = fakeCodex({ loggedIn: false });
  const port = 19000 + Math.floor(Math.random() * 900);
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'config.json'), JSON.stringify({ port, check: false, review: false, ollamaUrl: llm.url, model: 'fake', provider: 'codex' }));
  const srv = spawn(process.execPath, [path.join(ROOT, 'bin/pair.mjs'), 'serve', '--port', String(port)], { env: process.env, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 800));
  const file = path.join(dir, 'src/Svc.cs');
  fs.writeFileSync(file, 'class Svc\n{\n    void Run()\n    {\n        \n    }\n}\n');
  const outFile = path.join(dir, 'out.txt');
  try {
    const log = await runNvim(`
      vim.cmd('runtime plugin/pair.lua')
      vim.cmd('edit ${file.split(path.sep).join('/')}')
      require('pair').setup({ url = 'http://127.0.0.1:${port}', poll_ms = 200, server_cmd = false, complete = false })
      local shown = {}
      vim.ui.select = function(items, o, cb)
        for _, i in ipairs(items) do table.insert(shown, o.format_item(i)) end
        for _, i in ipairs(items) do if i.label == 'fake' then return cb(i) end end
      end
      vim.api.nvim_win_set_cursor(0, { 5, 0 })
      require('pair').ask(nil, 'declare picked')
      vim.wait(20000, function() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n'):find('picked = 1') ~= nil end, 50)
      vim.fn.writefile(vim.list_extend(vim.api.nvim_buf_get_lines(0, 0, -1, false), shown), '${outFile.split(path.sep).join('/')}')
      vim.cmd('qa!')
    `, dir);
    const out = fs.readFileSync(outFile, 'utf8');
    assert.match(out, /int picked = 1;/, log);
    assert.match(out, /codex +not logged in: pick to run `codex login`/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(process.env.PAIR_HOME, 'picked.json'), 'utf8')), { chat: { provider: 'default', model: 'fake' } });
  } finally { srv.kill(); llm.close(); codex.close(); }
});
