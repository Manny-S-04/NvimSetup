-- Callback plumbing shared by the resource modules. All callbacks are cb(value, err).
local client = require("sprints.api.client")
local config = require("sprints.config")
local decode = require("sprints.api.decode")

local M = {}

--- Run fns (each fn(cb)) in parallel; cb(results_in_order) or cb(nil, first_err).
function M.all(fns, cb)
  local n, results, failed = #fns, {}, false
  if n == 0 then
    return vim.schedule(function()
      cb({}, nil)
    end)
  end
  local remaining = n
  for i, fn in ipairs(fns) do
    fn(function(value, err)
      if failed then
        return
      end
      if err then
        failed = true
        return cb(nil, err)
      end
      results[i] = value
      remaining = remaining - 1
      if remaining == 0 then
        cb(results, nil)
      end
    end)
  end
end

--- One fetch per key at a time: callers that arrive while `fetch` runs wait for its result
--- instead of firing the same requests (e.g. an item's comments and custom fields both
--- needing the item module on a cold cache). `waiting` is the caller's own table; the
--- closure keeps it, so a cache clear mid-fetch can't strand the queued callbacks.
---@param fetch fun(done: fun(value: any, err: table|nil))
function M.shared(waiting, key, fetch, cb)
  if waiting[key] then
    return table.insert(waiting[key], cb)
  end
  waiting[key] = { cb }
  fetch(function(value, err)
    local queue = waiting[key] or {}
    waiting[key] = nil
    for _, waiter in ipairs(queue) do
      waiter(value, err)
    end
  end)
end

function M.fail(cb, message, type)
  vim.schedule(function()
    cb(nil, { message = message, type = type or "validation" })
  end)
end

function M.ok(cb, value)
  vim.schedule(function()
    cb(value, nil)
  end)
end

--- GET every page of a list endpoint (Zoho pages with index = 1-based offset, range = size).
--- cb(bodies) — callers decode the bodies, since a page carries side tables (users etc.)
--- as well as the rows themselves.
---@param path string
---@param query table extra query params (action etc.)
---@param prefix string resource prefix used to count rows on a page
---@param cb fun(bodies: table[]|nil, err: table|nil)
function M.pages(path, query, prefix, cb)
  local size = config.options.page_size or 100
  local bodies, seen, total = {}, {}, 0
  local MAX_ROWS = 2000 -- past this it's a runaway, not a backlog

  -- Stops on an empty page, not a short one: if Zoho caps `range` below page_size without
  -- saying so, every page is "short" and stopping there would silently truncate the list.
  -- The cost is one extra (empty) request at the end. The next index advances by the rows
  -- actually returned, for the same reason.
  local function page(index)
    local q = vim.tbl_extend("force", {}, query or {}, { index = index, range = size })
    client.request("GET", path, { query = q }, function(result, err)
      if not result then
        return cb(nil, err)
      end
      local body = result.body or {}
      local rows = decode.rows(body, prefix)
      local fresh = 0
      for _, r in ipairs(rows) do
        if not seen[r.id] then
          seen[r.id], fresh = true, fresh + 1
        end
      end
      -- No new ids: the end, or the server ignoring `index` (repeating a page). Either way, stop.
      if fresh == 0 then
        if #bodies == 0 then
          table.insert(bodies, body) -- keep page 1 even if `prefix` didn't match: callers may decode it differently
        end
        return cb(bodies, nil)
      end
      table.insert(bodies, body)
      total = total + fresh
      if total >= MAX_ROWS then
        return cb(bodies, nil)
      end
      page(index + #rows)
    end)
  end
  page(1)
end

--- Rows of `prefix` across bodies, plus every other <x>JObj merged by id (side tables).
function M.merge(bodies, prefix)
  local rows, side, seen = {}, {}, {}
  for _, body in ipairs(bodies) do
    for _, r in ipairs(decode.rows(body, prefix)) do
      if not seen[r.id] then -- pages can overlap
        seen[r.id] = true
        table.insert(rows, r)
      end
    end
    for k in pairs(body) do
      local other = type(k) == "string" and k:match("^(.-)JObj$")
      if other and other ~= prefix then
        side[other] = side[other] or {}
        for id, row in pairs(decode.by_id(body, other)) do
          side[other][id] = row
        end
      end
    end
  end
  return rows, side
end

return M
