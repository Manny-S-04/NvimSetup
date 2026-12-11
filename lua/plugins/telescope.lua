return {
    {
        "nvim-telescope/telescope-ui-select.nvim",
    },
    {
        "nvim-telescope/telescope.nvim",
        tag = "0.1.8", -- 0.1.6 calls vim.tbl_islist: a deprecation warning on 0.11 on the first picker
        dependencies = { "nvim-lua/plenary.nvim" },
        config = function()
            vim.api.nvim_create_autocmd("User", {
                pattern = "TelescopePreviewerLoaded",
                callback = function(args)
                    vim.wo.wrap = true
                    vim.wo.linebreak = true
                end,
            })
            local builtin = require("telescope.builtin")
            vim.keymap.set("n", "<leader>ff", builtin.find_files, { desc = "Find files" })
            vim.keymap.set("n", "<leader>fs", builtin.live_grep, { desc = "Search text (live grep)" })
            vim.keymap.set("v", "<leader>fs", builtin.grep_string, { desc = "Search selected text" })
            vim.keymap.set("n", "<leader>ds", builtin.lsp_document_symbols, { desc = "Document symbols (outline)" })
            vim.keymap.set({"n", "v"}, "<leader>gr", builtin.lsp_references, { desc = "Find all references" })
            vim.keymap.set("n", "<A-F2>", builtin.lsp_implementations, { desc = "Go to implementation" })
            -- <F12> lives in lua/crash-guard.lua (native LSP jump + crash breadcrumb).
            vim.keymap.set("n", "<leader>le",
                function ()
                    builtin.diagnostics({
                        bufnr = 0,
                        severity = vim.diagnostic.severity.ERROR,
                        previewer = true,
                        layout_strategy = "vertical"
                    })
                end
                , { desc = "Errors in this file" })
            local width = 0.6

            require("telescope").setup({
                defaults = {
                    path_display = { "truncate" },
                },
                pickers = {
                    live_grep = {
                        layout_strategy = "horizontal",
                        layout_config = {
                            horizontal = {
                                preview_width = width,
                            },
                        },
                    },
                    lsp_references = {
                        layout_strategy = "horizontal",
                        layout_config = {
                            horizontal = {
                                preview_width = width,
                            },
                        },
                    },
                },
                extensions = {
                    ["ui-select"] = {
                        require("telescope.themes").get_dropdown({}),
                    },
                },
            })
            require("telescope").load_extension("ui-select")
        end,
    },
}
