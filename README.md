# clik-agent

Zero-dependency Node.js ESM headless CLI coding agent. Works against any OpenAI-compatible or Anthropic Messages endpoint — including the local `clik` router at `http://127.0.0.1:47615/v1` — with built-in permission modes, session persistence, context compaction, unified-diff file tools, and machine-readable output formats.

Requires Node.js >= 20. No runtime dependencies (stdlib only).

## Quick start

```bash
# one-shot headless run
node bin/clik-agent.mjs -p "Summarize this repo"

# piped stdin + machine-readable event stream
echo "Fix the failing test" | node bin/clik-agent.mjs -p --output-format stream-json

# read-only plan mode (no writes, no mutating shell commands)
node bin/clik-agent.mjs -p --permission-mode plan "How should I refactor auth?"

# fully autonomous with guardrails
node bin/clik-agent.mjs -p --permission-mode full-auto \
  --disallowedTools "Bash(rm:*),Bash(git push:*)" "Migrate config to YAML"

# pick a model / upstream
node bin/clik-agent.mjs -p --model power-auto "Write a fib impl"

# resume work
node bin/clik-agent.mjs -p -c "keep going"          # latest session for cwd
node bin/clik-agent.mjs -p --resume <session-id> "follow up"

# bare mode: skip config files, AGENTS.md, memory, slash commands (CI-safe)
echo "task" | node bin/clik-agent.mjs -p --bare --output-format json

# stable headless audit mode: terse evidence gathering + non-empty partials
node bin/clik-agent.mjs -p --bare --stable --permission-mode plan \
  --max-turns 5 --time-budget-s 60 --cwd /path/to/target \
  "Audit exact-file.js only; cite lines; do not write"
```

Without `-p` on a TTY, `clik-agent` starts an interactive REPL (`/help`, `/compact`, `/session`, `/cost`, custom `.clik-agent/commands/*.md` commands, `[y/N]` permission prompts).

## Flags

| Flag | Description |
|---|---|
| `-p`, `--print` | Headless mode: run prompt and exit |
| `-c`, `--continue` | Continue most recent session |
| `--resume <id>` | Resume a specific session |
| `--model <name>` | Model (default `iceman-free`, or `CLIK_MODEL`) |
| `--provider <openai\|anthropic>` | API protocol |
| `--base-url <url>` | API base (default `http://127.0.0.1:47615/v1`) |
| `--api-key <key>` | Bearer key |
| `--permission-mode <mode>` | `suggest` \| `auto-edit` \| `full-auto` \| `bypassPermissions` \| `plan` |
| `--allowedTools <rules>` | Allow rules, repeatable/comma-separated, e.g. `Bash(git diff:*)`, `Edit(src/**)` |
| `--disallowedTools <rules>` | Deny rules (always win, even over `full-auto`) |
| `--max-turns <n>` | Agent loop turn cap (default 20; stable mode caps unspecified default at 8) |
| `--time-budget-s <n>` | Wall-clock budget; provider calls are hard-capped and exit is 6 |
| `--stable`, `--system`, `--shstem` | Headless stability mode: terse local-evidence protocol, deterministic prefetch of explicitly named small files, no nested agents/custom tools, duplicate-call cache/guard, reserves final budget for a no-tools partial report |
| `--system-prompt <text>` / `--system-prompt-file <path>` | Specialist prompt; additive in stable mode, full override otherwise |
| `--max-budget-usd <n>` | Cost circuit breaker |
| `--context-window <n>` | Compaction threshold window (default 128000) |
| `--loop-threshold <n>` | Repeated identical tool-call breaker (default 3) |
| `--output-format <fmt>` | `text` \| `json` \| `stream-json` |
| `--cwd <dir>` | Workspace root (path escape guard applies) |
| `--session-dir <dir>` | Session storage dir (default `.clik-agent/sessions`) |
| `--bare` | Skip config files, AGENTS.md, memory, commands |
| `--verbose` | Tool diagnostics on stderr (text format) |
| `--no-session(-persistence)` | Disable session persistence |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | completed |
| 1 | provider/tool error |
| 2 | usage error (bad flags, missing prompt) |
| 3 | max turns reached |
| 4 | max budget exceeded |
| 5 | duplicate tool-call loop detected |
| 6 | time budget reached |
| 130 | interrupted (SIGINT) |

## Output formats

- `text` — clean final answer on stdout; tool diagnostics on stderr with `--verbose`.
- `json` — single JSON object: `result`, `session_id`, `token_usage`, `cost`, `exit_reason`, `exit_code`, `turns`, `compactions`, `stable`. Stable-mode forced syntheses that finish inside the hard turn/time cap exit 0 with `recovered`/`stabilization` metadata (and `partial` when the model labels the report partial). If the hard cap wins before synthesis, the exit remains nonzero but `result` still contains a deterministic transcript evidence digest instead of an empty string.
- `stream-json` — newline-delimited events (`init`, `thought`, `tool_call`, `tool_result`, `assistant_delta`, `compaction`, `final_result`) for programmatic consumption.

## Architecture

```
bin/clik-agent.mjs    entrypoint
src/cli.mjs           arg parsing, headless/REPL modes, system prompt
src/config.mjs        env defaults, config-file loading, model pricing
src/permissions.mjs   permission modes, tool-rule parser, shell segmenter
src/provider.mjs      OpenAI + Anthropic clients, SSE parsing, retries
src/loop.mjs          agent loop, circuit breakers, stable finalization/loop recovery
src/spawn-tools.mjs   bounded parallel child-agent delegation
fleet.mjs             specialist fleet runner with honest partial recovery
src/compaction.mjs    80%-threshold context compaction with diff preservation
src/session.mjs       atomic session store, checkpoints, recent diffs
src/emitter.mjs       text/json/stream-json event emission
src/tools/            read_file, write_file, edit_file, list_dir, glob,
                      grep_search, bash (workspace-locked, timeouts, truncation)
test/                 node:test suite + scriptable mock OpenAI server
```

## Testing

```bash
npm test          # node --test test/*.test.mjs — 51 hermetic tests
```
