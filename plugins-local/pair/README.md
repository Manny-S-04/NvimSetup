# pair: a local pair programmer for Neovim

You mark a spot in a buffer and say what you want. You go and work somewhere else. A few minutes later the code
appears in that spot, already compiled against your project. It runs on your own hardware: Ollama on your machine, or a
model server on your network, or your ChatGPT plan through the Codex CLI if you pick that.

```
:PairAsk  "implement Transfer, reject insufficient funds"
   │
   ├─ context: your file (unsaved buffer) + the real signatures and short bodies of the types and methods the code
   │           near the cursor uses (tree-sitter repo map), so it calls YOUR API instead of a generic one
   ├─ model:   one chat request (Ollama or OpenAI-compatible), one fenced code block back (no agent framework, no tool calls)
   ├─ verify:  compile a private copy of the repo with the snippet in place (dotnet build / cargo check / tsc / go build)
   │           only NEW errors count; your half-written code elsewhere may be broken
   ├─ retry:   feed the new errors back, plus the real members of every type named in them, up to 4 attempts
   └─ result:  replaces the region in your buffer (tracked by an extmark, so editing elsewhere is fine).
               Did not compile, or you edited that region meanwhile? It opens in a split instead.
```

Full reference inside Neovim: `:help pair`.

## Install

Requires Neovim 0.10+, Node 20+, curl, an LLM server (Ollama locally, or any OpenAI-compatible server, see
[Providers](#providers-which-llm-answers)), and the build tool of your language on PATH (`dotnet` for C#) for verification.

1. Clone it, e.g. `git clone https://github.com/<your-github-user>/pair ~/AI/pair`.
2. Pull a code model, e.g. `ollama pull qwen2.5-coder:7b`.
3. Optional: put the clone on your PATH for the `pair` CLI (`pair.cmd` on Windows, `bin/pair.mjs` elsewhere).
4. Neovim, with lazy.nvim:

```lua
{
  '<your-github-user>/pair',   -- or dir = '~/AI/pair' for a local clone
  opts = {},                   -- see Configuration
  keys = {
    { '<leader>pa', ':PairAsk<CR>', mode = { 'n', 'v' }, desc = 'pair: ask' },
    { '<leader>pj', '<cmd>PairJobs<CR>', desc = 'pair: jobs' },
    { '<leader>pl', '<cmd>PairLast<CR>', desc = 'pair: last result' },
    { '<leader>pp', '<cmd>PairProvider<CR>', desc = 'pair: LLM for jobs' },
    { '<leader>pP', '<cmd>PairProvider!<CR>', desc = 'pair: LLM for ghost text' },
    { '<leader>pt', '<cmd>PairTeach<CR>', desc = 'pair: teach a rule' },
  },
}
```

5. `:checkhealth pair` (or `pair doctor --root path/to/repo`) checks node, curl, the server and every provider.

The plugin starts the server itself (`node bin/pair.mjs serve --detach`: a background process that outlives Neovim
and keeps the model warm). If that fails you get the reason as a message; the log is `~/.pair/server.log`. You can
also run `pair serve` in a terminal to watch it live.

## Use

- **Normal mode, blank line** `<leader>pa`: new code is written there.
- **Normal mode, on code** `<leader>pa`: the function / method / statement under the cursor is the target and gets
  *replaced* ("make this 1D", "handle nulls here"). Cursor inside a function = the whole function.
- **Visual mode** `<leader>pa`: exactly the selection is replaced.
- **`:PairAsk!`**: the whole file is the target, for changes that touch several places (e.g. change a variable's
  type AND every use of it). Fine for small files; a 7B model gets slow and sloppy on big ones.
- Code the task did not ask to remove (a function, an `export` line) must still be there, or the answer is sent
  back. Say "remove"/"delete"/"rename" when you do want something gone.
- Ask for several things in different buffers: they queue and run one at a time (one GPU).
- Inserted lines are highlighted until your next edit; `u` undoes the whole insertion.
- `:PairJobs` lists jobs and shows any result; `:PairLast` reopens the last one; `:PairCancel` stops the newest.
- `:PairRestart` restarts the server (e.g. after editing `~/.pair/config.json`). It cancels queued and running jobs and
  clears the job history; if no server is running it just starts one.
- `:PairProvider` switches the LLM (see [Switching](#switching-the-llm)); `:PairTeach` saves a rule.

### Inline suggestions (ghost text)

While you type in insert mode and pause, a grey suggestion appears at the cursor (fill-in-the-middle: the model
sees the code before AND after the cursor, plus outlines of the types used nearby). `<C-l>` accepts it,
`<M-l>` accepts only its first line, typing on ignores it; keep typing what it shows and it stays (shrinking)
without asking the model again. `:PairCompleteToggle` turns it off/on.
Options: `require('pair').setup({ complete = { accept = '<Tab>', debounce_ms = 300, filetypes = { 'cs' } } })`,
or `complete = false`. Server side, `completeModel` in config.json picks a different (faster) model; by default
it is the same model, so only one model sits in VRAM.

Rider-style refactorings ("create and assign field from constructor parameter") are also available, exact and
instant, from your C# language server: cursor on the parameter, `:lua vim.lsp.buf.code_action()`.

### Rules: make it write sensible code, not literal code

Put rules in `~/.pair/rules.md` (all projects; `%USERPROFILE%\.pair` on Windows) and/or `<repo>/.pair/rules.md` (one project).
They are added to every job. A section tagged `## C# [cs]` only applies to files with those extensions (untagged
sections apply to all), so one global file can hold rules for every language. `pair rules <file>` shows what a
file gets.

**Self-healing rules.** When you correct a result ("don't wrap it in Task.Run"), pair offers to turn the correction
into a rule: the model proposes one short rule, you pick *this project*, *global*, *edit* or *skip*, and it is appended
under `## Learned [ext]`. It triggers on its own when a follow-up on the same spot reads like a correction, or run
`:PairTeach <what to do differently>` (CLI: `pair learn <file> "..."`). Nothing is written without your OK: rules
the model adds unsupervised drift and bloat, and a long rules file makes a small model worse. Prune `## Learned`
now and then. Start from `examples/rules.md`. Keep rules few and concrete; a 7B model
follows a handful of clear rules well and fifty badly. Every answer also starts with a one-line PLAN
(shown in `:PairLast` and the logs), which makes the model decide what the code should do before writing it.

Command line, the same engine (handy for testing and scripts):

```
pair ask src/LedgerService.cs --line 23 --prompt "implement Transfer"            # print the code
pair ask src/LedgerService.cs --line 23-25 --prompt "..." --apply                # write it into the file
pair context src/LedgerService.cs --line 23 --prompt "..."                       # exactly what the model sees
pair bench --model qwen3.5:9b                                                    # compare models on C# tasks
pair bench --provider codex                                                      # the same tasks on Codex
pair bench --review                                                              # does the review step judge well?
```

Lines are 1-based. `--line N` inserts before line N; `--line N-M` replaces lines N..M.

## Configuration

Defaults < `~/.pair/config.json` < `<repo>/.pair.json` (or `<repo>/.pair/config.json`) < per-request options:

| key | default | |
|---|---|---|
| `model` | `qwen2.5-coder:7b` | any Ollama model; run `pair bench` to compare |
| `numCtx` | 16384 | context window requested per call (no need for `-16k` model copies) |
| `contextTokens` | 7000 | how much repo context to send |
| `maxAttempts` | 4 | compile-and-retry rounds |
| `review` / `reviewRounds` | true / 1 | after the code compiles, the model checks it against the existing code in the file (error handling, ordering, naming) and fixes mismatches; every issue must quote real code from the file. Your rules beat the file on style; the file wins on how failures reach the caller. Unfixed findings come back as `review:` notes. Two short extra calls per job. Off for Codex unless its provider entry has `"review": true` |
| `timeBudgetSec` | 600 | give up after this, return the best attempt |
| `check` | auto | your own command (e.g. `"dotnet build src/Ledger.Api --nologo -v q"`), or `false` to skip |
| `ollamaUrl` | `http://127.0.0.1:11434` | |
| `port` | 7777 | server port (also set `url` in the plugin's `setup`) |
| `providers` | `{}` | named LLM servers, see below; empty = one Ollama at `ollamaUrl` / `model` |
| `provider` / `completeProvider` | first one | which provider jobs / ghost text use; a list = first reachable |
| `completeModel` | same as `model` | a smaller, faster model for ghost text |
| `completeFamily` | `auto` | fill-in-the-middle format; `auto` reads it from the model name |

Neovim side, `require('pair').setup({ ... })`: `url` (server), `provider` / `complete_provider` (override per editor),
`teach_on_correction` (offer a rule after a correcting follow-up, default on), `complete = { accept, accept_line,
debounce_ms, filetypes }` or `complete = false`.

### Switching the LLM

`:PairProvider` lists everything this machine can use and switches jobs to what you pick; `:PairProvider!` does the
same for ghost text. It goes through `vim.ui.select`, so it is a Telescope picker if you have telescope-ui-select.

- Every model in Ollama (what `ollama list` shows). Ollama installed but empty: the row pulls a model for you.
- Codex, if `codex --version` works: its default model and each model it offers. Not logged in: the row runs
  `codex login`. Needs no configuration. **Your code context goes to OpenAI** and each job uses your plan's quota.
- Every model of the servers in `providers`.

The choice is kept in `~/.pair/picked.json` for every Neovim on this machine and beats `config.json`; "use the config"
in the list forgets it. When a job fails because its LLM is unusable (Ollama not running, Codex logged out or out of
quota), the list opens and the job runs on what you pick. pair never moves to Codex on its own.

Codex answers from the same prompt a local model gets: read-only, no shell, in an empty folder, without your
`~/.codex/config.toml`. It has no fill-in-the-middle, so ghost text stays on a local model. To pin a model or
reasoning effort: `"providers": { "codex": { "type": "codex", "model": "...", "effort": "medium" }, ... }`.

### Providers: which LLM answers

One Ollama on your machine needs no configuration. For more (a bigger model on a work server, a laptop that uses
the desktop's GPU), name them in `~/.pair/config.json`:

```json
{
  "providers": {
    "work": { "type": "openai", "url": "http://gpu-box.office:8000/v1", "model": "deepseek-coder-v2", "apiKeyEnv": "WORK_LLM_KEY" },
    "home": { "type": "ollama", "url": "http://127.0.0.1:11434", "model": "qwen2.5-coder:7b", "completeModel": "qwen2.5-coder:1.5b" }
  },
  "provider": ["work", "home"],
  "completeProvider": "home"
}
```

- `type`: `ollama` (default), `openai` (any OpenAI-compatible server: vLLM, LM Studio, llama.cpp server, TGI...) or `codex`.
- A list means "the first one that answers", so the same config works in the office and at home.
  Reachability is cached for a minute.
- API keys never go in the file: `apiKeyEnv` names the environment variable that holds it.
- Per machine without editing the shared file: `PAIR_PROVIDER=home` / `PAIR_COMPLETE_PROVIDER=home`.
- Ghost text needs a fill-in-the-middle format. It is detected from the model name (Qwen, DeepSeek Coder,
  StarCoder, CodeLlama); on Ollama anything else uses Ollama's own suffix support; on an OpenAI-compatible
  server set `"fim": "deepseek"` (or `qwen`, `starcoder`, `codellama`) for that provider.
- Reasoning models' `<think>...</think>` is stripped from answers.
- `pair doctor` / `:checkhealth pair` show every provider and whether it is reachable.

Logs of every job (the exact prompt, every reply, every compile) are in `~/.pair/logs/`.
When a result is bad, read the log first: it shows whether the context was missing something or the model was.

## What it is not

- Not autocomplete: a job takes seconds to minutes. It is for "write this method" sized work.
- Compiling is checked, behaviour is not. Read what it wrote; it is a pair, not an oracle.
- C#, TypeScript/JavaScript, Rust, Go, Python and Lua get a repo map; any other file still works but with
  only the file itself as context. Verification needs a build command (auto-detected for dotnet, cargo, tsc, go).

## Tests

`npm test` (74 tests): repo map, context, reply parsing, error parsing, providers (Ollama, OpenAI-compatible, Codex,
API keys, fallback order, FIM formats, the picker), rules and `:PairTeach`, the compile-retry loop against real dotnet with a
scripted model, the job server, and the Neovim plugin driven headless. Tests that need `nvim` or `dotnet` on PATH
are skipped without them.

Third-party: `vendor/web-tree-sitter` and `vendor/grammars` (MIT, from web-tree-sitter 0.20.8 and tree-sitter-wasms 0.1.13).

## License

MIT, see [LICENSE](LICENSE).
