-- pair.nvim: send a region to the local pair server, keep working, get the code back in place.
--   :PairAsk          (normal, blank line) write new code there
--                     (normal, on code) change the function/statement under the cursor
--                     (visual) replace the selection
--   :PairAsk!         change the whole file (edits that touch several places)
--   :PairJobs         list jobs; pick one to see its result
--   :PairLast         show the last finished result in a split
--   :PairCancel       cancel the newest running/queued job
local M = {}

M.config = {
  url = 'http://127.0.0.1:7777',
  poll_ms = 2500,
  -- Started automatically if the server is not running (set to false to start it yourself).
  -- node + this repo's bin/pair.mjs, found from where the plugin lives, so it works without PATH setup.
  server_cmd = nil, -- set below

  -- Unverified results (did not compile) are put in a split instead of into your code.
  apply_unverified = false,

  -- Leave these nil to use what you last picked with :PairProvider (else ~/.pair/config.json decides).
  -- Set, they win at every start: a provider name, or a list for "first reachable", e.g. { 'work', 'home' }.
  provider = nil,          -- :PairAsk jobs
  complete_provider = nil, -- ghost text

  -- After a follow-up that corrects the previous result ("don't use Task.Run"), offer to save it as a rule.
  teach_on_correction = true,
}

local picked = {} -- 'chat' / 'complete' -> true once :PairProvider replaced what setup() asked for

-- Per-request options sent to the server (only the ones that are set).
function M.request_options(kind)
  local opts = {}
  if picked[kind == 'complete' and 'complete' or 'chat'] then return nil end
  local p = kind == 'complete' and (M.config.complete_provider or M.config.provider) or M.config.provider
  if p then
    if kind == 'complete' then opts.completeProvider = p else opts.provider = p end
  end
  return next(opts) and opts or nil
end

-- lua/pair/init.lua -> repo root -> bin/pair.mjs
local script = vim.fn.fnamemodify(debug.getinfo(1, 'S').source:sub(2), ':p:h:h:h') .. '/bin/pair.mjs'
-- `serve --detach` makes node start the server as its own background process and return once it answers
-- (or print why not). It keeps running between Neovim sessions, which also keeps the model warm.
M.config.server_cmd = { 'node', script, 'serve', '--detach' }

local ns = vim.api.nvim_create_namespace('pair')
local jobs = {} -- id -> job
local order = {} -- ids, newest last
local timer = nil
local last_result = nil

local function notify(msg, level) vim.notify('pair: ' .. msg, level or vim.log.levels.INFO) end

local function http(method, path, body, cb, timeout)
  local args = { 'curl', '-s', '-m', tostring(timeout or 10), '-X', method, M.config.url .. path, '-H', 'content-type: application/json' }
  if body then vim.list_extend(args, { '--data-binary', '@-' }) end
  vim.system(args, { stdin = body and vim.json.encode(body) or nil, text = true }, function(res)
    vim.schedule(function()
      if res.code ~= 0 or res.stdout == '' then return cb(nil, 'server not reachable') end
      local ok, data = pcall(vim.json.decode, res.stdout)
      if not ok then return cb(nil, res.stdout) end
      cb(data, nil)
    end)
  end)
end

local starting = false
local function start_server(then_cb)
  if not M.config.server_cmd then return then_cb(false) end
  if starting then return then_cb(false) end
  starting = true
  vim.defer_fn(function() starting = false end, 15000)
  notify('starting the pair server...')
  local ok, err = pcall(vim.system, M.config.server_cmd, { text = true }, function(res)
    vim.schedule(function()
      starting = false
      if res.code == 0 then notify('server is up'); return then_cb(true) end
      notify('could not start the server (run `pair serve` in a terminal to see why):\n'
        .. vim.trim((res.stderr or '') .. '\n' .. (res.stdout or '')), vim.log.levels.ERROR)
      then_cb(false)
    end)
  end)
  if not ok then
    starting = false
    notify('could not start the server: ' .. tostring(err) .. ' (is node on PATH?)', vim.log.levels.ERROR)
    return then_cb(false)
  end
end

-- One reusable results window: a new result replaces the previous one instead of stacking splits.
local function scratch(_, lines)
  local b = vim.fn.bufnr('pair://result')
  if b == -1 or not vim.api.nvim_buf_is_valid(b) then
    b = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_buf_set_name(b, 'pair://result')
    vim.bo[b].bufhidden = 'hide'
  end
  vim.api.nvim_buf_set_lines(b, 0, -1, false, lines)
  local win = vim.fn.bufwinid(b)
  if win == -1 then
    vim.cmd('botright split')
    vim.api.nvim_win_set_buf(0, b)
    vim.api.nvim_win_set_height(0, math.min(#lines + 1, 15))
  else
    vim.api.nvim_set_current_win(win)
  end
end

local function result_lines(job, r)
  local out = { '// pair result for: ' .. job.prompt,
    '// ' .. (r.verified == true and 'compiles (verified)' or r.verified == false and ('DID NOT COMPILE: ' .. #r.remainingErrors .. ' new error(s)') or 'not verified')
      .. ' | ' .. r.attempts .. ' attempt(s), ' .. r.seconds .. 's, ' .. r.model }
  for _, e in ipairs(r.remainingErrors or {}) do table.insert(out, '// error ' .. (e.code or '') .. ': ' .. e.message) end
  if r.plan and r.plan ~= '' then table.insert(out, '// PLAN: ' .. r.plan) end
  for _, n in ipairs(r.notes or {}) do table.insert(out, '// NOTE: ' .. n) end
  table.insert(out, '')
  vim.list_extend(out, vim.split(r.code, '\n', { plain = true }))
  return out
end

-- Find where the result goes now. The region is tracked by an extmark, so edits elsewhere in the buffer
-- move it correctly. The server may have widened the region (e.g. to the whole method); the text there must
-- still be exactly `originalRegion`, otherwise you changed it meanwhile and your edit wins.
-- (No searching for matching text: identical lines elsewhere, like a second NotImplementedException,
-- would be overwritten by mistake.)
local function locate(job, r)
  local buf = job.buf
  if not vim.api.nvim_buf_is_loaded(buf) then return nil end
  local m = vim.api.nvim_buf_get_extmark_by_id(buf, ns, job.mark, { details = true })
  if not m or not m[1] then return nil end
  local srow = m[1]
  local erow = job.insert and (srow - 1) or (m[3].end_row or srow)
  local s = srow - (r.requestedStartLine - r.startLine)
  local e = erow + (r.endLine - r.requestedEndLine)
  if r.endLine < r.startLine then return s, s - 1 end -- pure insertion
  if s < 0 or e < s or e >= vim.api.nvim_buf_line_count(buf) then return nil end
  local have = vim.api.nvim_buf_get_lines(buf, s, e + 1, false)
  if vim.deep_equal(have, vim.split(r.originalRegion, '\n', { plain = true })) then return s, e end
  return nil
end

local function finish(job, r)
  -- Polls can overlap (a slow server reply and the next timer tick): handle each result exactly once.
  if job.finished then return end
  job.finished = true
  local previous = last_result
  last_result = { job = job, result = r }
  pcall(vim.api.nvim_buf_del_extmark, job.buf, ns, job.status_mark)
  if r.reason == 'unchanged' then
    return notify('the model left the code unchanged after ' .. r.attempts .. ' attempt(s); nothing applied for "' .. job.prompt .. '"', vim.log.levels.WARN)
  end
  if not r.ok or r.code == '' then return notify('no usable result for "' .. job.prompt .. '"', vim.log.levels.WARN) end
  -- outsideOnly: the snippet compiles; the new errors are in code outside it (callers to update), so apply it.
  if r.verified == false and not r.outsideOnly and not M.config.apply_unverified then
    scratch('pair://' .. job.id, result_lines(job, r))
    return notify('result did not compile; shown in a split (' .. #r.remainingErrors .. ' error(s))', vim.log.levels.WARN)
  end
  local s, e = locate(job, r)
  if not s then
    scratch('pair://' .. job.id, result_lines(job, r))
    return notify('the region changed while I was working; result shown in a split', vim.log.levels.WARN)
  end
  local code = vim.split(r.code, '\n', { plain = true })
  vim.api.nvim_buf_set_lines(job.buf, s, e + 1, false, code)
  pcall(vim.api.nvim_buf_del_extmark, job.buf, ns, job.mark)
  -- Mark what was inserted until the next edit, so it is easy to review.
  for i = s, s + #code - 1 do
    vim.api.nvim_buf_set_extmark(job.buf, ns, i, 0, { line_hl_group = 'DiffAdd', priority = 10 })
  end
  local status = r.verified == true and 'compiles' or r.outsideOnly and 'compiles; update callers' or 'not verified'
  local first = vim.api.nvim_buf_set_extmark(job.buf, ns, s, 0, { virt_text = { { ' pair: ' .. status .. ' (u to undo)', 'Comment' } }, virt_text_pos = 'eol' })
  vim.api.nvim_create_autocmd({ 'TextChanged', 'InsertEnter' }, { buffer = job.buf, once = true, callback = function()
    vim.api.nvim_buf_clear_namespace(job.buf, ns, s, s + #code)
    pcall(vim.api.nvim_buf_del_extmark, job.buf, ns, first)
  end })
  local msg = 'done: ' .. status .. ' in ' .. r.seconds .. 's (' .. vim.fn.fnamemodify(job.file, ':t') .. ':' .. (s + 1) .. ')'
  for _, n in ipairs(r.notes or {}) do msg = msg .. '\nNOTE: ' .. n end
  if r.outsideOnly then
    for _, e in ipairs(r.remainingErrors or {}) do msg = msg .. '\nupdate ' .. e.file .. ':' .. e.line .. ' ' .. (e.code or '') .. ' ' .. e.message end
  end
  notify(msg, r.outsideOnly and vim.log.levels.WARN or nil)
  if M.config.teach_on_correction and M.is_correction(previous, job) then
    vim.defer_fn(function() M.teach(job.prompt, previous.result.code, job.file) end, 300)
  end
end

-- A follow-up on the same spot, soon after, that reads like "don't do that" is a correction worth keeping.
function M.is_correction(previous, job)
  if not previous or previous.job.file ~= job.file then return false end
  if os.time() - (previous.job.created or 0) > 20 * 60 then return false end
  local r = previous.result or {}
  local first = r.startLine or previous.job.line or -1
  local count = #vim.split(r.code or '', '\n', { plain = true })
  if (job.line or -100) < first - 2 or job.line > first + count + 2 then return false end
  local p = ' ' .. job.prompt:lower() .. ' '
  for _, w in ipairs({ "don't", 'dont', 'do not', 'never', 'instead', 'stop', 'why did you', 'wrong', 'should not', "shouldn't", 'no need', 'not a', 'not use', 'without' }) do
    if p:find(w, 1, true) then return true end
  end
  return false
end

-- Turn a correction into a rule the model proposes; you choose where it goes (or skip / edit it).
function M.teach(feedback, code, file)
  file = file or vim.api.nvim_buf_get_name(0)
  local function go(text)
    if not text or text == '' then return end
    if not code and last_result and last_result.job.file == file then code = last_result.result.code end
    notify('turning that into a rule...')
    -- Same provider as :PairAsk jobs, so the rule is written by the model you are correcting.
    http('POST', '/learn', { feedback = text, code = code, file = file, options = M.request_options('job') }, function(data, err)
      if not data or data.error then return notify('could not propose a rule: ' .. (err or (data and data.error) or '?'), vim.log.levels.WARN) end
      local scope = #data.scope > 0 and ('[' .. table.concat(data.scope, ' ') .. '] ') or ''
      local function save(rule, where)
        http('POST', '/rules', { rule = rule, scope = data.scope, where = where, file = file }, function(res)
          if res and res.added then notify('rule added to ' .. res.file)
          elseif res then notify('that rule is already there') else notify('could not save the rule', vim.log.levels.WARN) end
        end)
      end
      vim.ui.select({ 'Add to this project', 'Add to global rules (all projects)', 'Edit, then add to this project', 'Skip' },
        { prompt = 'pair learned: ' .. scope .. data.rule }, function(_, idx)
          if idx == 1 then save(data.rule, 'project')
          elseif idx == 2 then save(data.rule, 'global')
          elseif idx == 3 then
            vim.ui.input({ prompt = 'Rule: ', default = data.rule }, function(edited) if edited and edited ~= '' then save(edited, 'project') end end)
          end
        end)
    end, 300)
  end
  if feedback and feedback ~= '' then go(feedback) else vim.ui.input({ prompt = 'What should pair do differently? ' }, go) end
end

local submit -- defined below; a job whose provider was unusable is submitted again

local function failed(job, data)
  pcall(vim.api.nvim_buf_del_extmark, job.buf, ns, job.status_mark)
  notify('job failed: ' .. (data.error or '?'), vim.log.levels.ERROR)
  if data.needsProvider ~= true then return end
  -- Not logged in, Ollama not running, no model yet...: pick something that works and the job runs on it.
  M.choose_provider(nil, false, function()
    if not vim.api.nvim_buf_is_loaded(job.buf) then return end
    local body = vim.tbl_extend('force', job.body, {})
    body.options = M.request_options('job')
    submit(vim.tbl_extend('force', job, { status = 'submitting', retried = false }), body)
  end)
end

local function poll()
  local pending = 0
  for _, id in ipairs(order) do
    local job = jobs[id]
    if job.status == 'queued' or job.status == 'running' then
      pending = pending + 1
      if job.inflight then goto continue end
      job.inflight = true
      http('GET', '/jobs/' .. id, nil, function(data)
        job.inflight = false
        if not data then return end
        job.status = data.status
        if data.status == 'done' then finish(job, data.result)
        elseif data.status == 'failed' then failed(job, data)
        elseif vim.api.nvim_buf_is_loaded(job.buf) then
          pcall(vim.api.nvim_buf_set_extmark, job.buf, ns, (vim.api.nvim_buf_get_extmark_by_id(job.buf, ns, job.mark, {})[1] or 0), 0,
            { id = job.status_mark, virt_text = { { ' pair: ' .. (data.progress ~= '' and data.progress or data.status), 'Comment' } }, virt_text_pos = 'eol' })
        end
      end)
    end
    ::continue::
  end
  if pending == 0 and timer then timer:stop(); timer:close(); timer = nil end
end

local function ensure_polling()
  if timer then return end
  timer = vim.uv.new_timer()
  timer:start(M.config.poll_ms, M.config.poll_ms, vim.schedule_wrap(poll))
end

function submit(job, body)
  job.body = body
  http('POST', '/jobs', body, function(data, err)
    if not data and not job.retried then
      job.retried = true
      return start_server(function(ok)
        if ok then submit(job, body) else notify('cannot reach or start the pair server (' .. (err or '') .. ')', vim.log.levels.ERROR) end
      end)
    end
    if not data or not data.id then
      pcall(vim.api.nvim_buf_del_extmark, job.buf, ns, job.status_mark)
      return notify('could not queue the job: ' .. (err or vim.inspect(data)), vim.log.levels.ERROR)
    end
    job.id = data.id
    job.status = data.status
    jobs[job.id] = job
    table.insert(order, job.id)
    ensure_polling()
    notify('queued' .. (data.position > 1 and (' (#' .. data.position .. ' in queue)') or '') .. ': ' .. job.prompt)
  end)
end

-- range: nil (cursor) or {line1, line2} (1-based, from a visual selection)
-- whole: replace the whole buffer (for changes that touch several places in a small file)
function M.ask(range, prompt, whole)
  local buf = vim.api.nvim_get_current_buf()
  local file = vim.api.nvim_buf_get_name(buf)
  if file == '' then return notify('save the buffer to a file first', vim.log.levels.WARN) end
  local s, e
  local expand = false
  if whole then
    s, e = 0, vim.api.nvim_buf_line_count(buf) - 1
  elseif range then
    s, e = range[1] - 1, range[2] - 1
  else
    local row = vim.api.nvim_win_get_cursor(0)[1] - 1
    local line = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1] or ''
    -- Blank line: write new code there. On code: change the declaration/statement under the cursor
    -- (the server widens the line to the whole function, member or statement).
    s, e = row, row
    expand = not line:match('^%s*$')
  end
  local function go(text)
    if not text or text == '' then return end
    local count = vim.api.nvim_buf_line_count(buf)
    local insert = e < s
    local mark
    if insert then
      -- Insertion point: stays attached to the line it was placed on.
      mark = vim.api.nvim_buf_set_extmark(buf, ns, math.min(s, count - 1), 0, { right_gravity = false })
    else
      -- The region itself: grows/shrinks/moves with edits.
      local last = vim.api.nvim_buf_get_lines(buf, e, e + 1, false)[1] or ''
      mark = vim.api.nvim_buf_set_extmark(buf, ns, s, 0, { end_row = e, end_col = #last, right_gravity = false, end_right_gravity = true })
    end
    local status_mark = vim.api.nvim_buf_set_extmark(buf, ns, math.max(0, math.min(s, vim.api.nvim_buf_line_count(buf) - 1)), 0,
      { virt_text = { { ' pair: queued', 'Comment' } }, virt_text_pos = 'eol' })
    local job = { buf = buf, file = file, prompt = text, mark = mark, insert = insert, status_mark = status_mark, status = 'submitting', created = os.time(), line = s }
    submit(job, {
      file = file, startLine = s, endLine = e, prompt = text, expand = expand, options = M.request_options('job'),
      text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), '\n'),
    })
  end
  if prompt then go(prompt) else vim.ui.input({ prompt = 'pair> ' }, go) end
end

function M.jobs()
  http('GET', '/jobs', nil, function(list, err)
    if not list then return notify(err or 'no server', vim.log.levels.WARN) end
    if #list == 0 then return notify('no jobs') end
    vim.ui.select(list, { prompt = 'pair jobs', format_item = function(j)
      return string.format('%-9s %s:%d  %s', j.status, vim.fn.fnamemodify(j.file, ':t'), j.startLine + 1, j.prompt)
    end }, function(j)
      if not j then return end
      http('GET', '/jobs/' .. j.id, nil, function(data)
        if data and data.result then scratch('pair://' .. j.id, result_lines({ prompt = j.prompt }, data.result))
        else notify(j.status .. ' ' .. (data and data.progress or '')) end
      end)
    end)
  end)
end

function M.last()
  if not last_result then return notify('no finished job yet') end
  scratch('pair://last', result_lines(last_result.job, last_result.result))
end

function M.cancel()
  for i = #order, 1, -1 do
    local job = jobs[order[i]]
    if job.status == 'queued' or job.status == 'running' then
      return http('POST', '/jobs/' .. job.id .. '/cancel', {}, function() notify('cancelled: ' .. job.prompt) end)
    end
  end
  notify('nothing to cancel')
end

function M.setup(opts)
  if M._setup_done then return end
  M._setup_done = true
  M.config = vim.tbl_deep_extend('force', M.config, opts or {})
  -- Inline completion (ghost text). Pass complete = false to turn it off, or a table of options.
  if M.config.complete ~= false then
    require('pair.complete').setup(M.config.url, type(M.config.complete) == 'table' and M.config.complete or {})
    -- Suggestions need the server running before you type: start it now if it is not up.
    vim.defer_fn(function()
      http('GET', '/health', nil, function(data)
        if not data and M.config.server_cmd then start_server(function() end) end
      end)
    end, 100)
  end
end

M._start_server = function(cb) start_server(cb or function() end) end

-- Poll /health until it stops answering (the port is free), or give up after timeout_ms.
local function wait_until_down(timeout_ms, cb)
  local deadline = vim.uv.now() + timeout_ms
  local function check()
    http('GET', '/health', nil, function(data)
      if not data then return cb(true) end
      if vim.uv.now() >= deadline then return cb(false) end
      vim.defer_fn(check, 200)
    end, 2)
  end
  check()
end

-- :PairRestart   stop the server (cancelling its jobs), wait for the port to free up, start it again.
-- Not running: just start it.
function M.restart(then_cb)
  then_cb = then_cb or function() end
  http('POST', '/shutdown', nil, function(data)
    if not data then
      notify('server is not running')
      return start_server(then_cb)
    end
    if data.error then
      -- A server started before /shutdown existed answers 404. It has to be stopped by hand once.
      notify('the running server cannot be stopped from here (' .. data.error .. '); kill the node process on '
        .. M.config.url .. ' once, then :PairRestart works', vim.log.levels.ERROR)
      return then_cb(false)
    end
    -- The server forgets its jobs, so stop showing them as running here.
    for _, id in ipairs(order) do
      local job = jobs[id]
      if job.status == 'queued' or job.status == 'running' then
        job.status = 'cancelled'
        pcall(vim.api.nvim_buf_del_extmark, job.buf, ns, job.status_mark)
      end
    end
    local n = data.cancelled or 0
    notify('stopping the server' .. (n > 0 and (' (cancelled ' .. n .. ' job' .. (n > 1 and 's' or '') .. ')') or '') .. '...')
    wait_until_down(10000, function(down)
      if not down then
        notify('server still answering after 10s; not restarting', vim.log.levels.ERROR)
        return then_cb(false)
      end
      start_server(then_cb)
    end)
  end, 5)
end

-- A command that needs you (a login, a download) in a terminal split; then_cb once it ends.
local function run_in_terminal(cmd, then_cb)
  vim.cmd('botright 15split | terminal ' .. table.concat(cmd, ' '))
  vim.api.nvim_create_autocmd('TermClose', { buffer = 0, once = true, callback = function() vim.schedule(then_cb) end })
  vim.cmd('startinsert')
end

-- A server from before this version has no /choices. Replace it, unless that would cancel a job.
local function replace_old_server(then_cb)
  http('GET', '/health', nil, function(h)
    if not h or h.running ~= vim.NIL or h.queued > 0 then
      return notify('the running server is from an older version; :PairRestart it when its jobs are done', vim.log.levels.WARN)
    end
    M.restart(function(ok) if ok then then_cb() end end)
  end)
end

-- :PairProvider [name]   pick the LLM for jobs: every Ollama model you have, Codex, and any configured server
-- :PairProvider! [name]  the same for ghost text
-- The server remembers the choice, so it holds for every Neovim on this machine. then_cb runs after a choice.
function M.choose_provider(name, for_complete, then_cb)
  local purpose = for_complete and 'complete' or 'chat'
  local what = for_complete and 'ghost text' or 'jobs'
  local again = function() M.choose_provider(name, for_complete, then_cb) end

  local function use(provider, model, label)
    http('POST', '/use', { purpose = purpose, provider = provider, model = model }, function(data, err)
      if data and data.error == 'not found' then return replace_old_server(again) end
      if not data or data.error then return notify('could not switch: ' .. (err or data.error), vim.log.levels.ERROR) end
      picked[purpose] = true
      notify(what .. ' now use ' .. label)
      if then_cb then then_cb() end
    end)
  end
  if name and name ~= '' then return use(name, nil, name) end

  http('GET', '/choices?purpose=' .. purpose, nil, function(data, err)
    if not data then
      return start_server(function(ok)
        if ok then again() else notify('cannot list the models (' .. err .. ')', vim.log.levels.ERROR) end
      end)
    end
    if data.error == 'not found' then return replace_old_server(again) end
    if data.error then return notify('cannot list the models: ' .. data.error, vim.log.levels.ERROR) end
    local rows = data.choices
    if data.picked ~= vim.NIL then
      table.insert(rows, { label = 'use the config', detail = 'forget this choice, go by ~/.pair/config.json', forget = true })
    end
    if #rows == 0 then return notify('nothing to pick: install Ollama or the Codex CLI', vim.log.levels.WARN) end
    local width = 0
    for _, r in ipairs(rows) do width = math.max(width, vim.fn.strdisplaywidth(r.label)) end
    vim.ui.select(rows, {
      prompt = 'pair: LLM for ' .. what,
      format_item = function(r)
        return (r.current and '● ' or '  ') .. r.label .. (' '):rep(width - vim.fn.strdisplaywidth(r.label) + 2) .. r.detail
      end,
    }, function(r)
      if not r then return end
      if r.unavailable then return notify(r.label .. ': ' .. r.unavailable, vim.log.levels.WARN) end
      if r.setup then return run_in_terminal(r.setup, again) end
      if r.forget then return use(nil, nil, 'the config') end
      use(r.provider, r.model, r.label .. ' (' .. r.type .. ')')
    end)
  end, 40)
end

-- For :checkhealth pair
function M._http(method, path, body, cb) http(method, path, body, cb) end

-- For tests.
M._jobs = jobs
M._poll = poll

return M
