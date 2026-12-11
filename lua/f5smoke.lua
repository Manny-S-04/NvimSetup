-- F5 smoke test: presses your real <F5> mapping N times and checks the app answers HTTP each time,
-- then stops it with your real <S-F5>. Every run records how far it got, so a flaky F5 shows up as
-- a number ("19/20, run 7 stuck at build") instead of a feeling.
--
--   :F5Smoke [runs] [timeout_s] [url]    url defaults to the first http:// applicationUrl in
--                                        launchSettings.json under the cwd
--   let g:f5smoke_fast = 1               restart straight after Shift+F5 (the race that breaks F5)
--   scripts/f5-smoke.ps1                 does the setup (throwaway web app or your project),
--                                        runs this, prints the table, exits 1 on any failure
--
-- Stages, in order:  pressed -> session (dap started) -> initialized -> configured
--                    (configurationDone ok) -> http (app answered) -> stopped (port free again)
-- Report: stdpath("log")/f5smoke/report.json (nvim-data\f5smoke\ on Windows), plus the dap log.
local M = {}

local is_win = vim.fn.has("win32") == 1
local uv = vim.uv or vim.loop

local function now_ms() return uv.hrtime() / 1e6 end

local function report_dir()
    local dir = vim.fn.stdpath("log") .. "/f5smoke"
    vim.fn.mkdir(dir, "p")
    return dir
end

--- First http:// applicationUrl in a launchSettings.json under root, or nil.
function M.launch_url(root)
    local files = vim.fs.find("launchSettings.json", { path = root, limit = 1 })
    if #files == 0 then return nil end
    local f = io.open(files[1], "r")
    if not f then return nil end
    local text = f:read("*a"):gsub("^\239\187\191", "") -- PowerShell 5 writes a BOM
    f:close()
    local ok, json = pcall(vim.json.decode, text)
    if not ok or type(json) ~= "table" or type(json.profiles) ~= "table" then return nil end
    for _, profile in pairs(json.profiles) do
        for url in tostring(profile.applicationUrl or ""):gmatch("[^;]+") do
            if url:match("^http://") then return (url:gsub("://[*+]", "://localhost")) end
        end
    end
    return nil
end

--- Calls cb(status) with the HTTP status code, 0 when nothing answered.
local function probe(url, cb)
    local cmd = { is_win and "curl.exe" or "curl", "-s", "-o", is_win and "NUL" or "/dev/null",
        "-w", "%{http_code}", "--max-time", "2", url }
    local ok = pcall(vim.system, cmd, { text = true }, function(r)
        vim.schedule(function() cb(tonumber(r.stdout) or 0) end)
    end)
    if not ok then cb(0) end
end

--- Normal mode in a window showing buf, so <F5> reaches the normal-mode mapping.
local function focus(buf)
    vim.cmd("stopinsert")
    for _, win in ipairs(vim.api.nvim_list_wins()) do
        if vim.api.nvim_win_get_buf(win) == buf then
            vim.api.nvim_set_current_win(win)
            return
        end
    end
    vim.api.nvim_set_current_buf(buf)
end

local function press(keys) vim.api.nvim_feedkeys(vim.keycode(keys), "m", false) end

local function err_text(err)
    if type(err) ~= "table" then return tostring(err) end
    return err.message or (err.body and err.body.error and err.body.error.format) or vim.inspect(err)
end

function M.run(fargs)
    local runs = tonumber(fargs[1]) or 10
    local timeout = (tonumber(fargs[2]) or 180) * 1000
    local url = fargs[3] or M.launch_url(vim.fn.getcwd())
    local quit = vim.g.f5smoke_quit == 1
    if not url then
        vim.notify("F5Smoke: no http:// applicationUrl in launchSettings.json; pass a url", vim.log.levels.ERROR)
        if quit then vim.cmd("cquit 2") end
        return
    end

    local dap = require("dap")
    dap.set_log_level("TRACE")
    local src = vim.api.nvim_get_current_buf()
    local results, cur, t0 = {}, nil, 0
    local group = vim.api.nvim_create_augroup("F5Smoke", { clear = true })
    local function at() return math.floor(now_ms() - t0) end
    local rank = { pressed = 0, session = 1, initialized = 2, configured = 3, http = 4 }
    local function mark(stage)
        if cur and not cur.ms[stage] then
            cur.ms[stage] = at()
            -- events can land between polls in any order; the label is the furthest stage reached
            if rank[stage] > rank[cur.stage] then cur.stage = stage end
        end
    end
    local function note(msg)
        if cur and #cur.notes < 20 then table.insert(cur.notes, ("%6d ms  %s"):format(at(), msg)) end
    end

    -- Everything that goes wrong tends to surface as an error notification (build failed,
    -- adapter died); keep them per run without swallowing them.
    local orig_notify = vim.notify
    vim.notify = function(msg, level, opts)
        if level and level >= vim.log.levels.WARN then
            local text = tostring(msg):gsub("\n", " | ")
            note(text)
            -- these never recover into a running app; say so now instead of at the timeout
            local low = text:lower()
            for _, fatal in ipairs({ "build failed", "debugger failed", "failed to attach", "couldn't connect" }) do
                if cur and not cur.error and low:find(fatal, 1, true) then cur.error = text end
            end
        end
        return orig_notify(msg, level, opts)
    end

    local L = dap.listeners
    L.after.event_initialized.f5smoke = function() mark("initialized") end
    L.after.configurationDone.f5smoke = function(_, err)
        if err then cur.error = "configurationDone: " .. err_text(err) else mark("configured") end
    end
    L.after.launch.f5smoke = function(_, err)
        if err then cur.error = "launch: " .. err_text(err) end
    end
    L.after.event_exited.f5smoke = function(_, body) note("process exited, code " .. tostring(body and body.exitCode)) end
    L.after.event_terminated.f5smoke = function()
        note("session terminated")
        if cur then cur.ended = true end
    end

    -- First F5 in a new folder asks for project/profile; take the first entry, like the startup project.
    vim.api.nvim_create_autocmd("FileType", {
        group = group, pattern = "TelescopePrompt",
        callback = function()
            if vim.g.f5smoke_autopick == 0 then return end
            note("picker opened, choosing first entry")
            vim.defer_fn(function() vim.api.nvim_feedkeys(vim.keycode("<CR>"), "n", false) end, 500)
        end,
    })

    local function finish()
        vim.notify = orig_notify
        for _, ev in ipairs({ "event_initialized", "event_exited", "event_terminated" }) do L.after[ev].f5smoke = nil end
        L.after.configurationDone.f5smoke, L.after.launch.f5smoke = nil, nil
        pcall(vim.api.nvim_del_augroup_by_id, group)
        local passed = #vim.tbl_filter(function(r) return r.ok end, results)
        local report = {
            url = url, cwd = vim.fn.getcwd(), nvim = tostring(vim.version()), runs = results,
            passed = passed, total = #results, dap_log = vim.fn.stdpath("cache") .. "/dap.log",
            finished = os.date("%Y-%m-%d %H:%M:%S"),
        }
        local path = report_dir() .. "/report.json"
        local f = io.open(path, "w")
        if f then f:write(vim.json.encode(report)); f:close() end
        vim.notify(("F5Smoke: %d/%d runs reached the app. Report: %s"):format(passed, #results, path),
            passed == #results and vim.log.levels.INFO or vim.log.levels.ERROR)
        if quit then vim.cmd(passed == #results and "qa!" or "cquit 1") end
    end

    -- Shift+F5, then wait for the session to end and the port to go quiet.
    -- fast = 1 (g:f5smoke_fast): only wait for the session, then F5 straight away, like pressing
    -- Shift+F5, F5 to restart, while the old app may still be shutting down.
    local fast = vim.g.f5smoke_fast == 1
    local function stop(done)
        local deadline = now_ms() + 30000
        if dap.session() then focus(src); press("<S-F5>") end
        local function wait()
            probe(url, function(code)
                if not dap.session() and (fast or code == 0) then return done(true) end
                if now_ms() > deadline then
                    note("still running 30 s after Shift+F5 (session " .. tostring(dap.session() ~= nil) .. ", http " .. code .. ")")
                    pcall(dap.terminate)
                    return done(false)
                end
                vim.defer_fn(wait, 500)
            end)
        end
        vim.defer_fn(wait, 500)
    end

    local start_run
    local function next_run(i)
        if i > runs then return finish() end
        vim.defer_fn(function() start_run(i) end, fast and 50 or 2000) -- let the OS release the port and pipes
    end

    start_run = function(i)
        cur = { run = i, ok = false, stage = "pressed", ms = vim.empty_dict(), notes = {} }
        table.insert(results, cur)
        probe(url, function(busy)
            if busy ~= 0 and not fast then
                cur.error = "port already answering before F5 (previous app still running)"
                return stop(function() next_run(i + 1) end)
            end
            t0 = now_ms()
            focus(src)
            press("<F5>")
            local function poll()
                if dap.session() then mark("session") end
                if cur.ended and not cur.error then
                    cur.error = ("debug session ended before the app answered (stage '%s')"):format(cur.stage)
                end
                if cur.error then
                    return stop(function() next_run(i + 1) end)
                end
                if at() > timeout then
                    cur.error = ("timed out after %d s at stage '%s'"):format(timeout / 1000, cur.stage)
                    return stop(function() next_run(i + 1) end)
                end
                probe(url, function(code)
                    -- only counts once the debugger is attached to this run (configurationDone ok),
                    -- so a previous app still answering on the port can't pass for this one
                    if code > 0 and cur.ms.configured then
                        mark("http")
                        cur.http = code
                        cur.ok = true
                        return stop(function(stopped)
                            cur.ms.stopped = stopped and at() or nil
                            if not stopped then cur.ok, cur.error = false, "Shift+F5 did not stop the app" end
                            next_run(i + 1)
                        end)
                    end
                    vim.defer_fn(poll, 500)
                end)
            end
            vim.defer_fn(poll, 500)
        end)
    end

    vim.notify(("F5Smoke: %d runs against %s"):format(runs, url))
    next_run(1)
end

return M
