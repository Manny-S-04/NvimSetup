return {
    "nvim-lualine/lualine.nvim",
    config = function()
        -- sprints.nvim lists are named sprints://list/sprint/<id>: show the list's title
        -- ("Sprint 12", "Backlog") instead of a bare id like "S2".
        local filename = {
            "filename",
            fmt = function(s)
                local title = vim.b.sprints_list_title
                if type(title) ~= "string" or title == "" then return s end
                return title .. s:match("^%S*(.*)$")
            end,
        }
        require('lualine').setup({
            options = {
                theme = 'dracula'
                },
            sections = {
                lualine_c = { filename },
                -- While a debug session exists: the keys you need right now (lua/guide). Hidden otherwise.
                lualine_x = {
                    {
                        function() return require("guide").statusline() end,
                        cond = function() return package.loaded["guide"] and require("guide").statusline_active() end,
                        color = "WarningMsg",
                    },
                    "encoding", "fileformat", "filetype",
                },
            },
            inactive_sections = { lualine_c = { filename }, lualine_x = { "location" } },
        })
    end
}
