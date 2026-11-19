-- Debugging UI. The .NET adapter/configurations are registered by easy-dotnet (dotnet.lua).
-- Visual Studio keys live in lua/vs-keymaps.lua.
return {
    {
        "mfussenegger/nvim-dap",
        dependencies = {
            "rcarriga/nvim-dap-ui",
            "nvim-neotest/nvim-nio",
            "theHamsta/nvim-dap-virtual-text",
        },
        config = function()
            local dap, dapui = require("dap"), require("dapui")

            -- Visual Studio-ish layout: Locals/Watch/Call Stack/Breakpoints on the left,
            -- program output + Immediate window (REPL) along the bottom.
            dapui.setup({
                layouts = {
                    {
                        position = "left",
                        size = 45,
                        elements = {
                            { id = "scopes", size = 0.40 },
                            { id = "watches", size = 0.20 },
                            { id = "stacks", size = 0.25 },
                            { id = "breakpoints", size = 0.15 },
                        },
                    },
                    {
                        position = "bottom",
                        size = 12,
                        elements = {
                            { id = "console", size = 0.55 },
                            { id = "repl", size = 0.45 },
                        },
                    },
                },
            })
            require("nvim-dap-virtual-text").setup({}) -- variable values inline, like VS DataTips

            -- Breakpoint glyphs: red dot / condition / logpoint, current line highlighted.
            vim.fn.sign_define("DapBreakpoint", { text = "●", texthl = "DiagnosticError" })
            vim.fn.sign_define("DapBreakpointCondition", { text = "◆", texthl = "DiagnosticError" })
            vim.fn.sign_define("DapLogPoint", { text = "◉", texthl = "DiagnosticInfo" })
            vim.fn.sign_define("DapBreakpointRejected", { text = "○", texthl = "DiagnosticWarn" })
            vim.fn.sign_define("DapStopped", { text = "➜", texthl = "DiagnosticWarn", linehl = "Visual" })

            -- Panels follow what you're doing, not whether a session exists:
            --   paused (breakpoint / step)  -> panels open
            --   running (F5 continue)       -> panels close, you get your code back
            -- Stepping (F10/F11) sends "continued" then "stopped" a few ms apart, so the close
            -- is delayed and cancelled if we stop again: no flicker while stepping.
            -- Space du still shows/hides them by hand (e.g. to read program output while running).
            local HIDE_DELAY_MS = 400
            local hide_timer = nil ---@type uv.uv_timer_t|nil

            local function cancel_hide()
                if hide_timer then
                    hide_timer:stop()
                    hide_timer:close()
                    hide_timer = nil
                end
            end

            local function show()
                cancel_hide()
                require("zoom").unzoom() -- a breakpoint hit wins over zoom: you want to see locals
                dapui.open()
            end

            local function hide_soon()
                cancel_hide()
                hide_timer = vim.defer_fn(function()
                    hide_timer = nil
                    local s = dap.session()
                    if not (s and s.stopped_thread_id) then dapui.close() end
                end, HIDE_DELAY_MS)
            end

            local function hide_now()
                cancel_hide()
                dapui.close()
            end

            dap.listeners.after.event_stopped.dapui_config = show
            dap.listeners.after.event_continued.dapui_config = hide_soon
            dap.listeners.before.event_terminated.dapui_config = hide_now
            dap.listeners.before.event_exited.dapui_config = hide_now

            -- Stopping must also stop the app. With console = "integratedTerminal" the app runs
            -- as a job in dap-ui's console buffer ("[easydotnet] debugger", unlisted, so :ls
            -- doesn't show it). nvim-dap only frees that buffer when the job exits, and Shift+F5
            -- ends the debug session without killing the app on Windows. The next F5 then tries
            -- to start a terminal in the still-busy buffer ("jobstart(term=true) requires
            -- unmodified buffer"), netcoredbg never hears back ("Debug adapter didn't respond"),
            -- and only restarting Neovim (which kills the job) got you out.
            local function kill_console_job(buf)
                if not (buf and vim.api.nvim_buf_is_valid(buf)) then return end
                local chan = vim.bo[buf].channel
                if not chan or chan <= 0 then return end
                local ok, pid = pcall(vim.fn.jobpid, chan)
                if ok and pid and pid > 0 and vim.fn.has("win32") == 1 then
                    -- the whole tree: the app may have spawned children holding the port/dll
                    vim.fn.system({ "taskkill", "/T", "/F", "/PID", tostring(pid) })
                end
                pcall(vim.fn.jobstop, chan)
                -- wait for it to really exit, then mark the buffer reusable (what nvim-dap does
                -- itself on exit) so the next launch can't race the exit callback
                pcall(vim.fn.jobwait, { chan }, 2000)
                pcall(function() vim.bo[buf].modified = false end)
            end

            local function kill_session_app(session)
                kill_console_job(session and session.term_buf)
            end
            dap.listeners.after.event_terminated.kill_app = kill_session_app
            dap.listeners.after.disconnect.kill_app = kill_session_app

            -- Belt and braces for sessions that died without those events (adapter crash):
            -- clear any console still running a job before a new launch needs it.
            local function free_consoles()
                for _, buf in ipairs(vim.api.nvim_list_bufs()) do
                    local ft = vim.api.nvim_buf_is_valid(buf) and vim.bo[buf].filetype or ""
                    if ft == "dapui_console" or ft == "dap-terminal" then kill_console_job(buf) end
                end
            end
            dap.listeners.before.launch.free_consoles = free_consoles
            dap.listeners.before.attach.free_consoles = free_consoles
        end,
    },
}
