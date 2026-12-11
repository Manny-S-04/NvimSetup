local releases = require("sprints.api.releases")
local required = require("sprints.api.required")
local workspace = require("sprints.api.workspace")

describe("required fields Zoho won't name", function()
  local item = {
    release_ids = {},
    custom_fields = {
      { field = { udf = "UDF_PKL1", name = "Requested By" }, text = "Imperial" },
      { field = { udf = "UDF_CHAR1", name = "Notes" }, text = nil },
    },
  }

  it("spots Zoho's refusal", function()
    assert.is_true(required.is_refusal({ message = "Please fill up the mandatory fields" }))
    assert.is_false(required.is_refusal({ message = "Internal error" }))
    assert.is_false(required.is_refusal(nil))
  end)

  it("offers the empty fields, Release first, filled ones left out", function()
    assert.are.same({ "release", "UDF_CHAR1" }, vim.tbl_map(function(f)
      return f.key
    end, required.empty_fields(item)))
    local with_release = vim.tbl_extend("force", item, { release_ids = { "r1" } })
    assert.are.same({ "UDF_CHAR1" }, vim.tbl_map(function(f)
      return f.key
    end, required.empty_fields(with_release)))
  end)

  it("remembers per project + status, without duplicates, and asks only what's empty", function()
    local store = required.remember({}, "P", "s2", { "release" })
    required.remember(store, "P", "s2", { "release", "UDF_CHAR1" })
    assert.are.same({ ["P/s2"] = { "release", "UDF_CHAR1" } }, store)
    assert.are.same({ "release", "UDF_CHAR1" }, vim.tbl_map(function(f)
      return f.key
    end, required.needed(store, "P", "s2", item)))
    assert.are.same({}, required.needed(store, "P", "s3", item))
    local filled = { release_ids = { "r1" }, custom_fields = {} }
    assert.are.same({}, required.needed(store, "P", "s2", filled))
  end)

  it("saves and loads the rules", function()
    local path = vim.fn.tempname()
    local orig = required.path
    required.path = function()
      return path
    end
    assert.are.same({}, required.load())
    assert.is_true(required.save({ ["P/s2"] = { "release" } }))
    assert.are.same({ ["P/s2"] = { "release" } }, required.load())
    required.path = orig
  end)
end)

describe("releases", function()
  it("parses the release shape (live primarydata), trimming names", function()
    local body = {
      release_prop = { projectId = 0, releaseId = 1, releaseName = 2, releaseNo = 3 },
      releaseIds = { "r2", "r1" },
      releaseJObj = { r1 = { "P", "r1", "2026.04", "20" }, r2 = { "P", "r2", "2027.01\r\n", "27" } },
    }
    assert.are.same({ { id = "r2", name = "2027.01", no = "27" }, { id = "r1", name = "2026.04", no = "20" } },
      releases.parse(body))
  end)

  it("reads an item row with no releases", function()
    local ids, text = releases.of_row({})
    assert.are.same({}, ids)
    assert.is_nil(text)
  end)
end)

describe("web link parts", function()
  it("reads the project number (live project details shape)", function()
    local body = {
      project_prop = { projName = 0, projNo = 3 },
      projectIds = { "46699000000135003" },
      projectJObj = { ["46699000000135003"] = { "Clearview", 1, "ACTIVE", "15" } },
    }
    assert.are.equal("15", workspace.parse_project_no(body, "46699000000135003"))
  end)
end)
