-- Inline completion: grey "ghost text" at the cursor while you type in insert mode (like Rider/Copilot).
-- Accept with <C-l> (configurable), ignore by typing on. Requests are debounced and cancelled as you type,
-- so the model only works on where you actually paused.
local M = {}

M.config = {
  enabled = true,
  debounce_ms = 350,
  accept = '<C-l>',          -- accept the whole suggestion
  accept_line = '<M-l>',     -- accept only its first line
  filetypes = nil,           -- nil = all buffers that are files; or e.g. { 'cs', 'typescript' }
}

local ns = vim.api.nvim_create_namespace('pair_ghost')
local state = { timer = nil, proc = nil, text = nil, buf = nil, row = nil, col = nil, tick = nil }

local function clear()
  if state.buf and vim.api.nvim_buf_is_valid(state.buf) then vim.api.nvim_buf_clear_namespace(state.buf, ns, 0, -1) end
  state.text = nil
end

local function cancel()
  if state.timer then state.timer:stop() end
  if state.proc then pcall(function() state.proc:kill(15) end); state.proc = nil end
end

local function show(buf, row, col, text)
  clear()
  if buf == 0 then buf = vim.api.nvim_get_current_buf() end
  local lines = vim.split(text, '\n', { plain = true })
  if lines[1] == '' and #lines == 1 then return end
  state.text, state.buf, state.row, state.col = text, buf, row, col
  local opts = { virt_text = { { lines[1], 'Comment' } }, virt_text_pos = 'inline', hl_mode = 'combine' }
  if #lines > 1 then
    opts.virt_lines = {}
    for i = 2, #lines do table.insert(opts.virt_lines, { { lines[i], 'Comment' } }) end
  end
  vim.api.nvim_buf_set_extmark(buf, ns, row, col, opts)
end

local function request(url, verbose)
  local say = function(m) if verbose then vim.notify('pair suggest: ' .. m) end end
  local buf = vim.api.nvim_get_current_buf()
  local file = vim.api.nvim_buf_get_name(buf)
  if file == '' or vim.bo[buf].buftype ~= '' then return say('not a file buffer') end
  local ft = M.config.filetypes
  if ft and not vim.tbl_contains(ft, vim.bo[buf].filetype) then return end
  local pos = vim.api.nvim_win_get_cursor(0)
  local row, col = pos[1] - 1, pos[2]
  local tick = vim.api.nvim_buf_get_changedtick(buf)
  local body = vim.json.encode({
    file = file, line = row, col = col, text = table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), '\n'),
    options = require('pair').request_options('complete'),
  })
  state.proc = vim.system({ 'curl', '-s', '-m', '30', '-X', 'POST', url .. '/complete', '-H', 'content-type: application/json', '--data-binary', '@-' },
    { stdin = body, text = true }, function(res)
      vim.schedule(function()
        state.proc = nil
        if res.code == 7 then
          -- Connection refused: the server is not running (e.g. it died with an old Neovim). Start it;
          -- the next pause in typing will get a suggestion.
          require('pair')._start_server()
          return say('server was not running; starting it (you get a message when it is up)')
        end
        if res.code ~= 0 or res.stdout == '' then
          if res.code ~= 0 and res.code ~= 143 and res.code ~= 15 and not state.warned then
            state.warned = true
            vim.notify('pair: suggestions cannot reach the server (curl exit ' .. res.code .. '). Is pair serve running?', vim.log.levels.WARN)
          end
          return say('no reply (curl exit ' .. res.code .. ')')
        end
        local ok, data = pcall(vim.json.decode, res.stdout)
        if ok and data.error then
          -- Ghost text fires on every pause: report a given error once, as one short line (a long message
          -- wraps and blocks you with "Press ENTER"). Details: verbose mode or ~/.pair/server.log.
          local msg = tostring(data.error):gsub('%s+', ' ')
          if state.last_error ~= msg then
            state.last_error = msg
            vim.notify('pair: suggestions failing: ' .. msg:sub(1, math.max(20, vim.o.columns - 40)), vim.log.levels.WARN)
          end
          return say('error: ' .. msg)
        end
        state.last_error = nil
        if not ok or not data.text or data.text == '' then return say('model returned nothing here') end
        say(('got %d chars in %dms'):format(#data.text, data.ms or 0))
        -- Only show it if you are still exactly where you paused.
        if vim.api.nvim_get_current_buf() ~= buf then return say('discarded: you switched buffer') end
        if not verbose and vim.fn.mode() ~= 'i' then return say('discarded: left insert mode') end
        if vim.api.nvim_buf_get_changedtick(buf) ~= tick then return say('discarded: buffer changed meanwhile') end
        local now = vim.api.nvim_win_get_cursor(0)
        if now[1] - 1 ~= row or now[2] ~= col then return say('discarded: cursor moved') end
        show(buf, row, col, data.text)
      end)
    end)
end

-- Typing over the suggestion: if what you typed since it appeared is the start of it, keep showing the rest
-- (no new request). Returns true when the suggestion was kept.
local function type_through()
  if not state.text or vim.api.nvim_get_current_buf() ~= state.buf then return false end
  local p = vim.api.nvim_win_get_cursor(0)
  local row, col = p[1] - 1, p[2]
  if row ~= state.row or col < state.col then return false end
  if col == state.col then return true end
  local line = vim.api.nvim_buf_get_lines(state.buf, row, row + 1, false)[1] or ''
  local typed = line:sub(state.col + 1, col)
  if state.text:sub(1, #typed) ~= typed then return false end
  local rest = state.text:sub(#typed + 1)
  if rest == '' or rest:sub(1, 1) == '\n' then return false end
  show(state.buf, row, col, rest)
  return true
end

function M.trigger(url)
  if type_through() then cancel(); return end
  cancel()
  clear()
  if not M.config.enabled then return end
  state.timer = state.timer or vim.uv.new_timer()
  state.timer:start(M.config.debounce_ms, 0, vim.schedule_wrap(function() request(url) end))
end

-- Insert the suggestion (or its first line) at the cursor.
function M.accept(only_line)
  if not state.text then return false end
  local text = state.text
  if only_line then text = vim.split(text, '\n', { plain = true })[1] end
  local buf, row, col = state.buf, state.row, state.col
  clear()
  local lines = vim.split(text, '\n', { plain = true })
  -- Auto-pairs put closers after the cursor (`(|)`). If the suggestion writes them itself, drop the auto ones,
  -- or accepting `x + 1) % 360;` would leave `x + 1) % 360;)`.
  local cur = vim.api.nvim_buf_get_lines(buf, row, row + 1, false)[1] or ''
  local after = cur:sub(col + 1)
  local closers = after:match('^[%)%]}"\'`]+')
  local endcol = col
  if closers and lines[1]:find(closers, 1, true) then endcol = col + #closers end
  vim.api.nvim_buf_set_text(buf, row, col, row, endcol, lines)
  local last_row = row + #lines - 1
  local last_col = (#lines == 1 and col or 0) + #lines[#lines]
  vim.api.nvim_win_set_cursor(0, { last_row + 1, last_col })
  return true
end

function M.visible() return state.text ~= nil end

function M.setup(url, opts)
  M.config = vim.tbl_deep_extend('force', M.config, opts or {})
  local group = vim.api.nvim_create_augroup('pair_complete', { clear = true })
  vim.api.nvim_create_autocmd({ 'TextChangedI', 'TextChangedP' }, { group = group, callback = function() M.trigger(url) end })
  vim.api.nvim_create_autocmd({ 'InsertLeave', 'BufLeave' }, { group = group, callback = function() cancel(); clear() end })
  vim.api.nvim_create_autocmd('CursorMovedI', { group = group, callback = function()
    if state.text and not type_through() then clear() end
  end })
  -- Keys fall through to their normal meaning when there is no suggestion.
  local function map(lhs, only_line)
    if not lhs or lhs == '' then return end
    -- An <expr> mapping may not change text (E565), so the insert happens right after it returns.
    vim.keymap.set('i', lhs, function()
      if state.text then
        vim.schedule(function() M.accept(only_line) end)
        return ''
      end
      return vim.api.nvim_replace_termcodes(lhs, true, false, true)
    end, { expr = true, desc = 'pair: accept suggestion' })
  end
  map(M.config.accept, false)
  map(M.config.accept_line, true)
  -- Ask for a suggestion right now and report what happened (for when you see nothing).
  vim.api.nvim_create_user_command('PairSuggest', function() cancel(); clear(); request(url, true) end, {})
  vim.api.nvim_create_user_command('PairCompleteToggle', function()
    M.config.enabled = not M.config.enabled
    if not M.config.enabled then cancel(); clear() end
    vim.notify('pair: inline completion ' .. (M.config.enabled and 'on' or 'off'))
  end, {})
end

M._state = state
M._show = show
return M
