-- pair (LLM pair programmer) lives in this config repo (plugins-local/) so it syncs between machines.
-- Which LLM it uses is per machine: <leader>pp. Settings are in ~/.pair, never here.
return {
    dir = vim.fn.stdpath("config") .. "/plugins-local/pair",
    name = "pair",
    lazy = false,
    opts = {
        complete = { accept = "<C-y>", accept_line = "<M-y>" },
        -- provider = { "work", "home" },  -- LLM servers from ~/.pair/config.json (see pair's README)
    },
    keys = {
        { "<leader>pa", ":PairAsk<CR>", mode = { "n", "v" }, desc = "pair: ask" },
        { "<leader>pj", "<cmd>PairJobs<CR>", desc = "pair: jobs" },
        { "<leader>pl", "<cmd>PairLast<CR>", desc = "pair: last result" },
        { "<leader>pp", "<cmd>PairProvider<CR>", desc = "pair: LLM for jobs (Ollama models, Codex)" },
        { "<leader>pP", "<cmd>PairProvider!<CR>", desc = "pair: LLM for ghost text" },
        { "<leader>pt", "<cmd>PairTeach<CR>", desc = "pair: teach it a rule (stop repeating a mistake)" },
    },
}
