-- A project's releases, for the item's Release field (a built-in field, not a UDF).
--
-- Live-confirmed 2026-12-08 from the web UI:
--   setting it: POST the item update with releaseids=["<release id>", ...] (a JSON array of
--               every release the item should be in) and chkdependent=true
--   one release: GET /team/T/release/?releaseids=["id"]&action=primarydata
--                -> release_prop { projectId 0, releaseId 1, releaseName 2, releaseNo 3,
--                   startDate 5, releaseDate 6, statusId 8, ... }, releaseJObj, releaseIds
--   on an item:  item_prop releaseIds (id list) and releaseInfo ({ [id] = { no, name } })
-- NOT yet confirmed: the list endpoint below (`:SprintsRaw releases` shows what it returns).
-- An older note says the release list needs an OAuth scope this token may not have, so a
-- failure here says so instead of looking like "no releases".
local async = require("sprints.api.async")
local client = require("sprints.api.client")
local decode = require("sprints.api.decode")

local M = {}

M.LIST_PATH = "/team/%s/projects/%s/release/"
M.LIST_QUERY = { action = "data", index = 1, range = 100 }

local cache = {} -- "team/project" -> releases
local waiting = {}

function M.clear_cache()
  cache = {}
end

--- Zoho stores some names with a trailing "\r\n" ("2027.01\r\n"). Pure.
function M.clean_name(s)
  return s and vim.trim((tostring(s):gsub("[\r\n]", " "))) or nil
end

--- A release list body -> { { id, name, no }, ... } in Zoho's order. Pure.
function M.parse(body)
  local out = {}
  for _, r in ipairs(decode.rows(body or {}, "release")) do
    table.insert(out, {
      id = r.id,
      name = M.clean_name(decode.pick(r, { "releaseName", "name" })) or r.id,
      no = r.releaseNo and tostring(r.releaseNo) or nil,
    })
  end
  return out
end

--- cb(releases, err), cached per project (cleared with the other project caches).
function M.list(team, project, cb)
  local key = team .. "/" .. project
  if cache[key] then
    return async.ok(cb, cache[key])
  end
  async.shared(waiting, key, function(finish)
    client.request("GET", M.LIST_PATH:format(team, project), { query = M.LIST_QUERY }, function(result, err)
      if not result then
        local msg = (err and err.message or "request failed")
          .. " (the release list may need another OAuth scope, e.g. ZohoSprints.release.READ: see :SprintsRaw releases)"
        return finish(nil, { message = msg, status = err and err.status, body = err and err.body })
      end
      local list = M.parse(result.body)
      cache[key] = list
      finish(list, nil)
    end)
  end, cb)
end

--- An item row's releases -> ids, display text. Pure.
---@return string[] ids, string|nil text
function M.of_row(row)
  local ids = decode.id_list(row and row.releaseIds)
  local info = type(row and row.releaseInfo) == "table" and row.releaseInfo or {}
  local names = {}
  for _, id in ipairs(ids) do
    local r = info[id]
    table.insert(names, (type(r) == "table" and M.clean_name(r.name)) or id)
  end
  return ids, #names > 0 and table.concat(names, ", ") or nil
end

return M
