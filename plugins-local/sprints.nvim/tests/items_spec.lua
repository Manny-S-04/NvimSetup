local client = require("sprints.api.client")
local config = require("sprints.config")
local fields = require("sprints.api.fields")
local items = require("sprints.api.items")
local workspace = require("sprints.api.workspace")

local function await(fn)
  local done, a, b = false, nil, nil
  fn(function(x, y)
    done, a, b = true, x, y
  end)
  vim.wait(1000, function()
    return done
  end, 5)
  assert.is_true(done, "callback never ran")
  return a, b
end

local META = {
  ["/itemstatus/"] = { statusJObj = { s1 = { "To do" }, s2 = { "In Progress" }, s3 = { "Done" } }, statusIds = { "s1", "s2", "s3" } },
  ["/itemtype/"] = { projItemTypeJObj = { t1 = { "Story" } } },
  ["/priority/"] = { projPriorityJObj = { p1 = { "High" } } },
  ["/users/"] = {
    userJObj = { u1 = { "Manny", "manny@example.com" }, u2 = { "Sam", "sam@example.com" } },
    user_prop = { userName = 0, email = 1 },
  },
  ["/settings/customization/modules/"] = {
    custommodule_prop = { moduleName = 0, entityType = 1 },
    custommoduleJObj = { M0 = { "sprint", 2 }, M1 = { "item", 3 } },
  },
  ["/customization/modules/M1/fields/"] = {
    customfield_prop = { fieldName = 0, fieldType = 3, udfName = 6, optionGroups = 11 },
    customfieldJObj = {
      f1 = { "AI Assisted", "", false, 7, false, false, "UDF_PKL1", 0, 2, {}, 0, { { "", { ["101"] = { "Yes" }, ["102"] = { "No" } } } } },
      f2 = { "Notes", "", false, 1, false, false, "UDF_CHAR1", 0, 2, {}, 0, {} },
      f3 = { "Status", "", true, 7, false, false, "STATUS_ID", 0, 2, {}, 0, {} },
    },
  },
  ["/projects/P/modules/M1/"] = {
    customfield_prop = { sequence = 0, isMandatory = 3 },
    sectionVSfields = { sec = { fieldJObj = { f1 = { 2, "", "", true }, f2 = { 1, "", "", false }, f3 = { 0, "", "", true } } } },
  },
}

local function item_page(rows, start)
  local body = { itemIds = {}, itemJObj = {}, item_prop = { itemName = 0, itemNo = 1, statusId = 2, ownerIds = 3, projItemTypeId = 4, projPriorityId = 5 } }
  for i, r in ipairs(rows) do
    local id = tostring(start + i - 1)
    table.insert(body.itemIds, id)
    body.itemJObj[id] = r
  end
  return body
end

describe("sprints.api.items", function()
  local original_request
  local requests

  before_each(function()
    config.setup({ dc = "eu", client_id = "i", client_secret = "s", refresh_token = "r", email = "MANNY@example.com", page_size = 2 })
    workspace.clear_cache()
    fields.clear_cache()
    require("sprints.api.sprints").clear_cache()
    original_request = client.request
    requests = {}
  end)

  after_each(function()
    client.request = original_request
  end)

  local function stub(handler)
    client.request = function(method, path, opts, cb)
      table.insert(requests, { method = method, path = path, opts = opts })
      for suffix, body in pairs(META) do
        if path:sub(-#suffix) == suffix then
          return vim.schedule(function() cb({ status = 200, body = body }) end)
        end
      end
      local body, err = handler(method, path, opts)
      vim.schedule(function()
        cb(body and { status = 200, body = body } or nil, err)
      end)
    end
  end

  local ref = { team = "T", project = "P", sprint = "S" }

  it("pages through a sprint and resolves names from project metadata", function()
    stub(function(_, path, opts)
      assert.are.equal("/team/T/projects/P/sprints/S/item/", path)
      if opts.query.index == 1 then
        return item_page({ { "A", "I1", "s1", { "u1" }, "t1", "p1" }, { "B", "I2", "s2", { "u1", "u2" }, "t1", "p1" } }, 1)
      end
      return item_page({ { "C", 3, "s3", {}, "t1", "p1" } }, 3)
    end)
    local list, err = await(function(cb) items.list(ref, cb) end)
    assert.is_nil(err)
    assert.are.equal(3, #list)
    assert.are.same({ "I1", "I2", "I3" }, { list[1].key, list[2].key, list[3].key })
    assert.are.equal("In Progress", list[2].status)
    assert.are.equal("indeterminate", list[2].status_category)
    assert.are.equal("done", list[3].status_category)
    assert.are.equal("Manny, Sam", list[2].assignee)
    assert.are.equal("Story", list[1].issue_type)
    assert.are.equal("High", list[1].priority)
    assert.are.same({ team = "T", project = "P", sprint = "S", item = "2" }, list[2].ref)
  end)

  it("finds me by email and filters to my items", function()
    stub(function()
      return item_page({ { "A", "I1", "s1", { "u2" } }, { "B", "I2", "s1", "u1" } }, 1)
    end)
    local me = await(function(cb) workspace.me("T", "P", cb) end)
    assert.are.equal("u1", me)
    local mine = await(function(cb) items.list_owned(ref, me, cb) end)
    assert.are.equal(1, #mine)
    assert.are.equal("B", mine[1].summary)
  end)

  it("gets an item with comments, and survives a failing comments call", function()
    local comments_ok = true
    stub(function(_, path)
      if path:find("/notes/$") then
        if not comments_ok then
          return nil, { message = "nope" }
        end
        assert.are.equal("/team/T/projects/P/modules/M1/entity/9/notes/", path)
        return {
          notesJObj = { n1 = { "n1", "<div>hi</div>", "u2", "2026-11-05T10:00:00Z" } },
          notes_prop = { noteId = 0, notes = 1, createdBy = 2, createdOn = 3 },
          permissionJObj = { n1 = { false, true } },
          permission_prop = { hasEditPermission = 0, hasDeletePermission = 1 },
        }
      end
      local body = item_page({ { "A", "I9", "s1", { "u1" }, "t1", "p1", "101" } }, 9)
      body.item_prop.UDF_PKL1 = 6
      return body
    end)
    local item = await(function(cb) items.get(vim.tbl_extend("force", ref, { item = "9" }), cb) end)
    assert.are.equal("A", item.summary)
    -- comments and custom fields both need the item module: one shared lookup on a cold cache
    local module_lookups = vim.tbl_filter(function(r)
      return r.path == "/team/T/settings/customization/modules/"
    end, requests)
    assert.are.equal(1, #module_lookups)
    assert.is_false(item.comments[1].can_edit)
    assert.is_true(item.comments[1].can_delete)
    -- custom fields: the project's UDF fields in layout order, option ids shown as titles
    assert.are.same({ "Notes", "AI Assisted" }, vim.tbl_map(function(v) return v.field.name end, item.custom_fields))
    assert.is_nil(item.custom_fields[1].text)
    assert.are.equal("Yes", item.custom_fields[2].text)
    assert.is_true(item.custom_fields[2].field.mandatory)
    assert.are.equal("Sam", item.comments[1].author)
    assert.are.equal("<div>hi</div>", item.comments[1].body)

    comments_ok = false
    item = await(function(cb) items.get(vim.tbl_extend("force", ref, { item = "9" }), cb) end)
    assert.are.equal("nope", item.comments_error)
  end)

  it("posts status, owners and comments as form fields", function()
    stub(function()
      return {}
    end)
    local iref = vim.tbl_extend("force", ref, { item = "9" })
    await(function(cb) items.set_status(iref, "s3", cb) end)
    await(function(cb) items.toggle_me(iref, { "u2" }, true, cb) end) -- add me, keep u2
    await(function(cb) items.toggle_me(iref, { "u2", "u1" }, false, cb) end) -- remove only me
    await(function(cb) items.add_comment(iref, "a <b>\n\nc", cb) end)
    await(function(cb) items.update(iref, { name = "N", points = 3, priority_id = "p1" }, cb) end)
    local posts = vim.tbl_filter(function(r) return r.method == "POST" end, requests)
    assert.are.same({ statusid = "s3" }, posts[1].opts.form)
    assert.are.same({ newusers = { "u1" } }, posts[2].opts.form) -- only the diff, never `users`
    assert.are.same({ delusers = { "u1" } }, posts[3].opts.form)
    assert.are.equal("/team/T/projects/P/modules/M1/entity/9/notes/", posts[4].path)
    assert.are.equal("addnotes", posts[4].opts.form.action)
    assert.are.equal("<div>a &lt;b&gt;</div><div>c</div>", posts[4].opts.form.name)
    assert.are.same({ name = "N", point = "3", projpriorityid = "p1" }, posts[5].opts.form)
  end)

  it("sends owner changes on update as newusers / delusers diffs", function()
    stub(function()
      return {}
    end)
    local iref = vim.tbl_extend("force", ref, { item = "9" })
    await(function(cb) items.set_owners(iref, { "u1", "u2" }, { "u2", "u3" }, cb) end) -- swap u1 for u3
    await(function(cb) items.set_owners(iref, { "u1", "u2" }, {}, cb) end) -- remove all
    local before = #requests
    assert.is_true(await(function(cb) items.set_owners(iref, { "u1" }, { "u1" }, cb) end))
    assert.are.equal(before, #requests) -- no change: no request
    local posts = vim.tbl_filter(function(r) return r.method == "POST" end, requests)
    assert.are.same({ newusers = { "u3" }, delusers = { "u1" } }, posts[1].opts.form)
    assert.are.same({ delusers = { "u1", "u2" } }, posts[2].opts.form)
  end)

  it("owner_changes / update_fields are pure diffs", function()
    assert.are.same({}, items.owner_changes({ "u1" }, { "u1" }))
    assert.are.same({ add_owner_ids = { "5" } }, items.owner_changes(nil, { 5, "5" }))
    local fields = { name = "N", owner_ids = { "u2" } }
    assert.are.same({ name = "N", add_owner_ids = { "u2" }, del_owner_ids = { "u1" } }, items.update_fields(fields, { "u1" }))
    assert.are.same({ name = "N", owner_ids = { "u2" } }, fields) -- input untouched
  end)

  it("keeps users create-only and newusers / delusers update-only", function()
    stub(function() error("no request expected") end)
    local iref = vim.tbl_extend("force", ref, { item = "9" })
    local ok, err = await(function(cb) items.update(iref, { owner_ids = { "u1" } }, cb) end)
    assert.is_nil(ok)
    assert.truthy(err.message:find("owner_ids can't be sent on update", 1, true))
    local none, cerr = await(function(cb) items.create(ref, { name = "X", add_owner_ids = { "u1" } }, cb) end)
    assert.is_nil(none)
    assert.truthy(cerr.message:find("add_owner_ids can't be sent on create", 1, true))
  end)

  it("sends nothing for an empty update and rejects unknown fields", function()
    stub(function() error("no request expected") end)
    local iref = vim.tbl_extend("force", ref, { item = "9" })
    assert.is_true(await(function(cb) items.update(iref, {}, cb) end))
    local ok, err = await(function(cb) items.update(iref, { nmae = "typo" }, cb) end)
    assert.is_nil(ok)
    assert.truthy(err.message:find("unknown item field nmae", 1, true))
  end)

  it("creates in the given sprint and returns the new ref", function()
    stub(function(method, path, opts)
      assert.are.equal("POST", method)
      assert.are.equal("/team/T/projects/P/sprints/B/item/", path)
      assert.are.same({ name = "New", users = { "u1" } }, opts.form)
      return { addedItemId = "77" }
    end)
    local new_ref = await(function(cb) items.create({ team = "T", project = "P", sprint = "B" }, { name = "New", owner_ids = { "u1" } }, cb) end)
    assert.are.same({ team = "T", project = "P", sprint = "B", item = "77" }, new_ref)
    local none, err = await(function(cb) items.create(ref, { name = " " }, cb) end)
    assert.is_nil(none)
    assert.are.equal("an item needs a title", err.message)
  end)

  it("edits and deletes comments by note id", function()
    stub(function()
      return {}
    end)
    local iref = vim.tbl_extend("force", ref, { item = "9" })
    assert.is_true(await(function(cb) items.edit_comment(iref, "n1", "new", cb) end))
    assert.is_true(await(function(cb) items.delete_comment(iref, "n1", cb) end))
    local calls = vim.tbl_filter(function(r) return r.path:find("/notes/") end, requests)
    assert.are.equal("POST", calls[1].method)
    assert.are.equal("/team/T/projects/P/modules/M1/entity/9/notes/n1/", calls[1].path)
    assert.are.same({ action = "updatenotes", name = "<div>new</div>" }, calls[1].opts.form)
    assert.are.equal("DELETE", calls[2].method)
    assert.are.equal("/team/T/projects/P/modules/M1/entity/9/notes/n1/", calls[2].path)
  end)

  it("sends mandatory field values with a status change", function()
    stub(function()
      return {}
    end)
    local iref = vim.tbl_extend("force", ref, { item = "9" })
    await(function(cb) items.set_status(iref, "s3", cb, { UDF_PKL1 = "o1" }) end)
    local post = vim.tbl_filter(function(r) return r.method == "POST" end, requests)[1]
    assert.are.same({ statusid = "s3", UDF_PKL1 = "o1", chkdependent = "true" }, post.opts.form)
  end)

  it("uses item_module_id from setup without asking for the modules list", function()
    config.setup({ dc = "eu", client_id = "i", client_secret = "s", refresh_token = "r", item_module_id = "MX" })
    stub(function()
      return {}
    end)
    await(function(cb) items.add_comment(vim.tbl_extend("force", ref, { item = "9" }), "x", cb) end)
    assert.are.equal(1, #requests)
    assert.are.equal("/team/T/projects/P/modules/MX/entity/9/notes/", requests[1].path)
  end)

  it("still opens the item when custom fields can't load", function()
    stub(function(_, path)
      if path:find("/notes/$") then
        return {}
      end
      return item_page({ { "A", "I9", "s1", {} } }, 9)
    end)
    local saved = META["/projects/P/modules/M1/"]
    META["/projects/P/modules/M1/"] = nil
    local orig = client.request
    client.request = function(method, path, opts, cb)
      if path == "/team/T/projects/P/modules/M1/" then
        return vim.schedule(function() cb(nil, { message = "scope" }) end)
      end
      orig(method, path, opts, cb)
    end
    local item = await(function(cb) items.get(vim.tbl_extend("force", ref, { item = "9" }), cb) end)
    META["/projects/P/modules/M1/"] = saved
    assert.are.equal("A", item.summary)
    assert.are.equal("scope", item.fields_error)
  end)

  it("rejects empty comments without a request", function()
    stub(function() error("no request expected") end)
    local ok, err = await(function(cb) items.add_comment({}, "  ", cb) end)
    assert.is_nil(ok)
    assert.are.equal("comment is empty", err.message)
  end)

  it("fills the browse url template", function()
    config.options.item_url = "https://sprints.zoho.{dc}/t/{team}/{project}/{sprint}/{item}/{no}"
    assert.are.equal("https://sprints.zoho.eu/t/T/P/S/9/9",
      items.browse_url({ team = "T", project = "P", sprint = "S", item = "9" }, "I9"))
  end)

  it("builds the live web link from the workspace and project number", function()
    config.options.item_url = config.defaults and config.defaults.item_url
      or "https://sprints.zoho.{dc}/workspace/{workspace}#P{project_no}/itemdetails/I{no}/details"
    assert.are.equal("https://sprints.zoho.eu/workspace/woodwardassociates#P15/itemdetails/I22709/details",
      items.browse_url({ team = "T", project = "P", item = "9" }, "22709",
        { workspace = "woodwardassociates", project_no = "15" }))
  end)

  it("gives no link rather than a dead one when the project number is unknown", function()
    config.options.item_url = "https://sprints.zoho.{dc}/workspace/{workspace}#P{project_no}/itemdetails/I{no}/details"
    assert.is_nil(items.browse_url({ team = "T", project = "P", item = "9" }, "22709", { workspace = "w" }))
  end)

  it("reads an item's releases (live details shape, names trimmed)", function()
    local item = items.normalise({
      id = "9",
      releaseIds = { "46699000000135061" },
      releaseInfo = { ["46699000000135061"] = { no = "27", name = "2027.01\r\n" } },
    }, { team = "T", project = "P", sprint = "S" }, {}, {})
    assert.are.same({ "46699000000135061" }, item.release_ids)
    assert.are.equal("2027.01", item.release)
  end)

  it("sends releases as releaseids with chkdependent", function()
    assert.are.same({ releaseids = '["r1","r2"]', chkdependent = "true", statusid = "s2" },
      items.to_form({ release_ids = vim.json.encode({ "r1", "r2" }), check_dependent = "true", status_id = "s2" }, "update"))
  end)
end)
