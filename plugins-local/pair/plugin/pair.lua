if vim.g.loaded_pair then return end
vim.g.loaded_pair = true

vim.api.nvim_create_user_command('PairAsk', function(o)
  local range = o.range > 0 and { o.line1, o.line2 } or nil
  require('pair').ask(range, o.args ~= '' and o.args or nil, o.bang)
end, { range = true, bang = true, nargs = '*', desc = 'pair: generate code at the cursor or for the selection' })
vim.api.nvim_create_user_command('PairJobs', function() require('pair').jobs() end, { desc = 'pair: list jobs' })
vim.api.nvim_create_user_command('PairLast', function() require('pair').last() end, { desc = 'pair: show last result' })
vim.api.nvim_create_user_command('PairCancel', function() require('pair').cancel() end, { desc = 'pair: cancel newest job' })
vim.api.nvim_create_user_command('PairRestart', function() require('pair').restart() end,
  { desc = 'pair: restart the server (cancels queued and running jobs)' })
vim.api.nvim_create_user_command('PairProvider', function(o) require('pair').choose_provider(o.args, o.bang) end,
  { nargs = '?', bang = true, desc = 'pair: choose the LLM, Ollama or Codex (! = for ghost text)' })
vim.api.nvim_create_user_command('PairTeach', function(o) require('pair').teach(o.args ~= '' and o.args or nil) end,
  { nargs = '*', desc = 'pair: turn a correction into a rule so the mistake is not repeated' })

-- If nothing called require('pair').setup() (e.g. a plugin-manager config that never ran), start with
-- defaults anyway, so inline suggestions and :PairSuggest exist.
vim.api.nvim_create_autocmd('VimEnter', { once = true, callback = function()
  vim.schedule(function()
    local pair = require('pair')
    if not pair._setup_done then pair.setup({}) end
  end)
end })
if vim.v.vim_did_enter == 1 then vim.schedule(function() local p = require('pair'); if not p._setup_done then p.setup({}) end end) end
