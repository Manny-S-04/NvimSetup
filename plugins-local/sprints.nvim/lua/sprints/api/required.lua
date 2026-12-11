-- Fields a status change needs that Zoho doesn't tell the API about.
--
-- Zoho can make a field required for one transition only (e.g. Release for "Ready to test").
-- That rule isn't in the layout (isMandatory is false there) and the refusal ("Please fill up
-- the mandatory fields") doesn't name the field. So the plugin learns it: on that refusal you
-- pick which empty field Zoho wants, the change is retried with it, and what worked is saved
-- per project + target status, to be asked for up front next time. A new rule at work then
-- costs one extra prompt, not a code change.
--
-- A field here is { key, name }: key "release" (the built-in Release field) or a UDF column
-- ("UDF_PKL1"). Everything but load/save is pure.
local M = {}

M.RELEASE = "release"

--- Zoho's refusal for an empty required field. Pure.
---@param err table|nil
function M.is_refusal(err)
  local msg = err and (err.message or "") or ""
  return msg:lower():find("mandatory", 1, true) ~= nil
end

--- The item's empty fields a rule could be asking for, built-ins first. Pure.
---@param item table from items.get (release_ids, custom_fields)
---@return { key: string, name: string, field: table|nil }[]
function M.empty_fields(item)
  local out = {}
  if #(item.release_ids or {}) == 0 then
    table.insert(out, { key = M.RELEASE, name = "Release" })
  end
  for _, v in ipairs(item.custom_fields or {}) do
    if v.text == nil and v.field.udf then
      table.insert(out, { key = v.field.udf, name = v.field.name, field = v.field })
    end
  end
  return out
end

local function rule_key(project, status_id)
  return tostring(project) .. "/" .. tostring(status_id)
end

--- Saved keys for this change that the item leaves empty, as fields. Pure.
---@param store table { ["project/status"] = { key, ... } }
function M.needed(store, project, status_id, item)
  local want = {}
  for _, k in ipairs(store[rule_key(project, status_id)] or {}) do
    want[k] = true
  end
  return vim.tbl_filter(function(f)
    return want[f.key]
  end, M.empty_fields(item))
end

--- store with `keys` added to this change's rule (no duplicates). Returns the same table. Pure.
function M.remember(store, project, status_id, keys)
  local k = rule_key(project, status_id)
  local list = store[k] or {}
  for _, key in ipairs(keys) do
    if not vim.tbl_contains(list, key) then
      table.insert(list, key)
    end
  end
  if #list > 0 then
    store[k] = list
  end
  return store
end

function M.path()
  return vim.fn.stdpath("data") .. "/sprints-required.json"
end

--- The saved rules ({} when there are none or the file is unreadable).
function M.load()
  local f = io.open(M.path(), "r")
  if not f then
    return {}
  end
  local text = f:read("*a")
  f:close()
  local ok, decoded = pcall(vim.json.decode, text)
  return ok and type(decoded) == "table" and decoded or {}
end

function M.save(store)
  local ok, text = pcall(vim.json.encode, store)
  local f = ok and io.open(M.path(), "w")
  if not f then
    return false
  end
  f:write(text)
  f:close()
  return true
end

return M
