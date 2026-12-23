-- :checkhealth pair
local M = {}

local function sync_http(path)
  local done, result, err = false, nil, nil
  require('pair')._http('GET', path, nil, function(d, e) result, err, done = d, e, true end)
  vim.wait(8000, function() return done end, 50)
  return result, err or (not done and 'timed out' or nil)
end

function M.check()
  local h = vim.health
  local pair = require('pair')
  h.start('pair')

  if vim.fn.has('nvim-0.10') == 1 then h.ok('Neovim ' .. tostring(vim.version())) else h.error('Neovim 0.10+ required') end
  for _, exe in ipairs({ 'node', 'curl' }) do
    if vim.fn.executable(exe) == 1 then h.ok(exe .. ': ' .. vim.fn.exepath(exe)) else h.error(exe .. ' not found on PATH') end
  end

  local health, err = sync_http('/health')
  if not health then
    h.warn(('pair server not reachable at %s (%s). It starts automatically on first use, or run `pair serve`.'):format(pair.config.url, err or '?'))
    return
  end
  h.ok('pair server at ' .. pair.config.url)

  local data = sync_http('/providers')
  if data and data.providers then
    for _, p in ipairs(data.providers) do
      local line = ('%s (%s) %s  model %s'):format(p.name, p.type, p.url, p.model or '?')
      if not p.ok then h.warn(line .. ' — not reachable: ' .. (p.error or '?'))
      elseif p.hasModel == false then h.warn(line .. ' — model not on the server')
      else h.ok(line) end
    end
  end
  h.info('jobs use: ' .. (pair.config.provider and vim.inspect(pair.config.provider) or 'server default (' .. vim.inspect(data and data.provider) .. ')'))
  h.info('ghost text uses: ' .. (pair.config.complete_provider and vim.inspect(pair.config.complete_provider)
    or (pair.config.provider and vim.inspect(pair.config.provider))
    or 'server default (' .. vim.inspect(data and (data.completeProvider or data.provider)) .. ')'))
end

return M
