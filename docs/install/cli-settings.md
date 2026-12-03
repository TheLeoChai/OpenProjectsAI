# CLI settings agent-hub changes

This page lists every config change installing agent-hub makes, for each CLI. The installing AI shows you this page, you agree once, and it applies the changes with `scripts/sync-cli-configs.mjs` (see [INSTALL-PROMPT.md](INSTALL-PROMPT.md)). Nothing here is applied without that agreement, and every file is backed up first.

`<repo>` below is the absolute path of your agent-hub checkout, and `<node>` is the absolute path of the Node.js binary (the script writes the one it runs under).

Each vendor source was read on 2026-12-03. A quote marked "summary" was taken from a summary of the page, not word for word, and anything that could not be checked is marked UNVERIFIED with the source that would settle it.

## The one command

```bash
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact            # dry run: lists every change with its diff
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact --apply    # applies it, backs up every file, records an undo manifest
node scripts/sync-cli-configs.mjs --undo                                      # shows what an undo would put back
node scripts/sync-cli-configs.mjs --undo --apply                              # puts back every file the last applying run wrote
```

Without `--apply` nothing is written. The flags are independent: `--compact` is only the compaction trigger, `--claude-hooks` only the Claude hooks, `--hooks` only the Codex and Antigravity hooks. The MCP entries and `~/.agent-hub/config.json` are part of every run.

Before it writes a file, the script copies it to `<file>.bak-<timestamp>`. An applying run also writes `~/.agent-hub/install-backups/<timestamp>.json`, listing each file it wrote and its backup. The manifest is updated after every write, so a run that stops on an error (a running app holding its config file, say) exits with that error and still leaves a manifest, marked `"status": "partial"`, of the files it had already changed. `--undo --apply` restores the newest such run: each file from its backup, and a file the run created is deleted. It backs up the current file before restoring, then marks the manifest used, so the next `--undo` reaches the run before it.

Each file is written to `<file>.<pid>.tmp` and renamed over the original. A write that fails removes its temp file, and the file is in the manifest before the write starts, so `--undo --apply` restores it and removes any `<file>.<pid>.tmp` a killed run left beside it.

A file keeps its shape: one with CRLF line endings is written back with CRLF, and one that starts with a UTF-8 byte-order mark keeps it. A byte-order mark does not stop the run either; it is read past in every JSON file the script reads (the Codex and Antigravity hooks files among them). So the dry run diff is the whole change, line endings included.

## The compaction trigger at 70%

example's example: installing agent-hub sets every CLI to compact automatically at 70% of the context window, so a long session summarizes itself well before it runs out of room.

### Claude Code (both accounts)

| | |
|---|---|
| File | `~/.claude/settings.json` for the main account, `<CLAUDE_CONFIG_DIR>/settings.json` for each other account (for example `~/.claude-example/settings.json`) |
| Key | `env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` |
| Value | `"70"` (a string, as every value under `env` is) |
| Why | Claude Code has no settings key for the percentage, only this environment variable, and a variable under `env` in settings.json applies every time `claude` runs. |

Sources:

- https://code.claude.com/docs/en/env-vars: "Set the percentage (1-100) of the auto-compact window at which auto-compaction triggers. Lower values compact earlier in that window, and higher ones stop at its default threshold. It applies only in sessions that compact before the model's context limit. On native 1M models outside cloud sessions, it makes the default window 1M."
- https://code.claude.com/docs/en/env-vars: "A variable you set in your shell lasts for that terminal session, while a variable in a settings file applies every time `claude` runs." and "Add variables under the `env` key in a `settings.json` file, creating the file if it doesn't exist."
- https://code.claude.com/docs/en/settings: "To keep the home-directory files somewhere else, set `CLAUDE_CONFIG_DIR`; Claude Code then stores your settings, session history, and plugins there instead."

What 70% means in tokens, and the caveats you should know before agreeing:

1. On current models with a native 1M window (the Fable models, Sonnet 5 and later, Haiku 5.5, Opus 4.7 and later), the default is to compact near 400K. https://code.claude.com/docs/en/model-config: "On current models with a native 1M context window, `auto` is 400K, so your session compacts near 400K tokens, or later in some cases." The variable then makes the window 1M (quoted above), so 70% means about **700K**, which is later than today's default, not earlier. If you want earlier compaction on those models, the window can be set as well (`autoCompactWindow` in settings.json, or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`); this install does not set it. That choice is open for example.
2. On a model that compacts at its context limit by default, the variable may have no effect: it "applies only in sessions that compact before the model's context limit", and model-config says "If you don't set an auto-compact window, Claude Code compacts when the conversation reaches the model's context limit, except in these sessions". Whether 70% then applies at all is UNVERIFIED; settle it by running `/context` in such a session, or a session that grows past 70%, with the variable set.
3. The variable "Applies to both main conversations and subagents" (same env-vars row).

### Codex

| | |
|---|---|
| File | `~/.codex/config.toml` (`$CODEX_HOME/config.toml` when `CODEX_HOME` is set) |
| Key | `model_auto_compact_token_limit`, a top-level key (before the first `[table]`) |
| Value | 70% of the model's context window in tokens, rounded down. For a 500,000 token model that is `350000` (Codex's own `models_cache.json` gives `gpt-6.1-terra` 500,000; the models page names no window for it); for a 272,000 token model, `190400`. |
| Why | Codex takes the compaction threshold as a token count, not a percentage, so the script works out 70% of the window of the model your config selects. |

How the script finds the window, in order:

1. `model_context_window` in config.toml, if you set one.
2. Otherwise the `context_window` of your configured `model` in `models_cache.json`, the model list Codex keeps next to config.toml. This is Codex's own cache, not a documented interface, so its shape may change; that it stays readable is UNVERIFIED (settle by checking the file after a Codex upgrade).
3. Otherwise it changes nothing and reports `needs_context_window`; pass `--codex-context-window <tokens>`.

The limit is an absolute number tied to one model. After you change `model`, run the script again with `--compact`.

Sources:

- https://learn.chatgpt.com/docs/config-file/config-reference: `model_auto_compact_token_limit`: "Token threshold that triggers automatic history compaction (unset uses model defaults)." and `model_context_window`: "Context window tokens available to the active model."
- Same page: `model_auto_compact_token_limit_scope`: "Controls whether the auto-compaction threshold counts the full active context (`total`, the default) or only growth after the carried compaction-window prefix (`body_after_prefix`)." The script leaves it at the default, `total`, so 70% means 70% of everything in context.
- https://learn.chatgpt.com/docs/models (read 2026-12-03): only two models carry a "Default context in Codex": GPT-6.2 Sol, "500,000 tokens", and GPT-6.2 Astra, "272,000 tokens". The page says of GPT-6.1 Terra only "GPT-6.1 Terra requires Codex CLI 0.159.0 or later. To use it, run `codex -m gpt-6.1-terra`." and gives it no window, so the 500,000 in the example above comes from `models_cache.json`, not the page.
- What Codex does when the key is unset is UNVERIFIED: the docs say only "unset uses model defaults". Settle it in the openai/codex source (search `auto_compact_token_limit` under `codex-rs`).

Not used: `model_post_turn_compact_threshold_percent` is a percentage key, but it compacts only after a final response. Same config reference page: "Compact history after a final response when active context reaches this percentage of the usable context window. Omit or set to `0` to disable turn-end compaction. The usual auto-compaction limits still apply." It would not stop a long single turn from filling the window, which `model_auto_compact_token_limit` does.

### Antigravity (agy)

There is no setting. Antigravity documents no compaction threshold or context window setting in its settings file, its settings key table or its CLI flags. It compacts on its own near the model's limit:

- https://antigravity.google/docs/commands/compact: "Antigravity automatically compacts older turns when a conversation approaches the model's context limit"
- https://antigravity.google/docs/learn/context-and-tokens/: "Antigravity compacts older turns automatically as a thread nears the context limit."

So the script changes nothing for agy and reports `antigravity-compaction: no_setting`. In progress: the hub taking over compaction for agents that have no threshold setting, by keeping each agent's goals and working memory itself and starting a fresh session from them, is designed in [docs/design/long-memory-agents.md](../design/long-memory-agents.md) and not built. Until then a long agy session compacts at agy's own point.

Whether agy has an undocumented threshold is UNVERIFIED; settle it with the settings schema of an installed `agy` or Google's release notes.

## The hub's MCP server entry

Each CLI gets one MCP server named `agent-hub` that starts `<repo>/dist/index.js`. `AGENT_HUB_CLIENT_CLI` tells the hub which CLI it is serving, so sessions from different CLIs are told apart in the session tree. An entry that already exists keeps its own `command` and `args`; only that variable is added.

| CLI | File | Entry |
|---|---|---|
| Claude Code, main account | `~/.claude.json` | `mcpServers.agent-hub` = `{ "type": "stdio", "command": "node", "args": ["<repo>/dist/index.js"], "env": { "AGENT_HUB_CLIENT_CLI": "claude-code" } }` |
| Claude Code, other accounts | `<CLAUDE_CONFIG_DIR>/.claude.json` | the same |
| Codex | `~/.codex/config.toml` (`$CODEX_HOME/config.toml` when `CODEX_HOME` is set) | `[mcp_servers.agent-hub]` with `startup_timeout_sec = 60`, `command = '<node>'`, `args = ['<repo>/dist/index.js']`, and `[mcp_servers.agent-hub.env]` with `AGENT_HUB_CLIENT_CLI = "codex"` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `mcpServers.agent-hub` = `{ "command": "node", "args": ["<repo>/dist/index.js"], "timeoutSeconds": 600, "env": { "AGENT_HUB_CLIENT_CLI": "antigravity" } }` |
| Cursor, OpenCode | `~/.cursor/mcp.json`, `~/.config/opencode/opencode.json` | the same entry, only when the file already exists |

The Claude entry is written only when `.claude.json` exists, that is, once Claude Code has run in that profile. Codex is reported `not_installed` until its `config.toml` exists. The MCP entry, the `--hooks` files and the `--compact` limit all use the same Codex home: `$CODEX_HOME` when it is set (and no `--home` is given), else `~/.codex`.

Sources:

- https://code.claude.com/docs/en/settings, on `~/.claude.json`: "It holds your account details, MCP server configurations, per-project state such as trust decisions, and the global config keys that `/config` writes for you."
- https://learn.chatgpt.com/docs/config-file/config-reference (word for word, read 2026-12-03): `mcp_servers.<id>.command`: "Launcher command for an MCP stdio server."; `mcp_servers.<id>.env`: "Environment variables forwarded to the MCP stdio server." The keys themselves are also in https://raw.githubusercontent.com/openai/codex/main/codex-rs/core/config.schema.json (`RawMcpServerConfig`: `command`, `args`, `env`).
- https://antigravity.google/docs/mcp: "Global configuration: `~/.gemini/config/mcp_config.json`, which applies to all your projects." and "The root object contains an `mcpServers` map where each key is a unique server identifier."

## The hub's hooks

The hooks tell the hub's delivery daemon when a session starts, ends a turn or waits, and hand a waiting session its messages. They do nothing unless the daemon and the hub run with `AGENT_HUB_COMMS=1`, which is off by default, and they exit quietly when the daemon is down.

### Claude Code (both accounts), `--claude-hooks`

File: `settings.json` in each profile (`~/.claude/settings.json`, `<CLAUDE_CONFIG_DIR>/settings.json`). Under `hooks`, one entry each for `SessionStart`, `Stop` and `Notification`:

```json
{ "type": "command", "command": "<node>", "args": ["<repo>/hooks/claude/session-start.mjs", "--agent-hub-hook"], "timeout": 10 }
```

with `stop.mjs` for `Stop` and `notification.mjs` for `Notification`. `--daemon-url` and `--token-file` add `--url <url>` and `--token-file <file>` before the marker. The program and its arguments are kept apart so no shell parses them (a quoted path at the start of a command line fails under PowerShell). `--agent-hub-hook` marks the entry as the hub's, so a later run replaces only its own entries and `--claude-hooks --uninstall --apply` removes only them. Why: SessionStart registers the session and its inbox socket, Stop reports the end of a turn, and Notification reports a session waiting for permission.

Source: https://code.claude.com/docs/en/hooks: "A SessionStart hook can add context for Claude", and `additionalContext` is a "String added to Claude's context at the start of the conversation, before the first prompt." (Recorded in [docs/design/verification-2026-12-02-notes/v6-memory-hooks.md](../design/verification-2026-12-02-notes/v6-memory-hooks.md).)

### Codex, `--hooks`

| File | Change | Why |
|---|---|---|
| `~/.codex/config.toml` | top-level `notify = ["node", "<repo>/hooks/codex/notify.mjs"]`, only if no other `notify` is set (one that is not the hub's is left alone and reported `skipped_existing_notify`) | Codex runs the notify program when a turn completes, which is how the hub learns a turn ended. |
| `~/.codex/hooks.json` | `SessionStart`, `Stop` and `PermissionRequest`, each `node "<repo>/hooks/codex/hook.mjs" <Event>`; other hooks are kept | Register the thread, report its turn end and drain its inbox once, and report a permission wait. |

Codex asks you once, in its terminal UI, to trust a new hook.

Sources: https://learn.chatgpt.com/docs/hooks: "Hooks are enabled by default." and "Non-managed hooks must be reviewed and trusted before they run." (both as recorded in [docs/design/verification-2026-12-02-notes/v6-memory-hooks.md](../design/verification-2026-12-02-notes/v6-memory-hooks.md)). The `notify` key, from https://learn.chatgpt.com/docs/config-file/config-reference (read 2026-12-03): "Command invoked for notifications; receives a JSON payload from Codex."

### Antigravity, `--hooks`

| File | Change | Why |
|---|---|---|
| `~/.gemini/config/hooks.json` | `SessionStart` and `Stop`, each `node "<repo>/hooks/antigravity/stop.mjs" <Event>`; other hooks are kept | Register the conversation, and at its turn end hand it the messages waiting for it. |

Source: https://antigravity.google/docs/hooks: "Global level: `~/.gemini/config/hooks.json`. Hooks in `~/.gemini/antigravity-cli/settings.json` aren't loaded."

## The hub's own config

| File | Keys | Why |
|---|---|---|
| `~/.agent-hub/config.json` | `archiveDir` (default `exampleexample`), `archiveOnStop` (`true`), `daemonPort` (`8786`), each only when missing | The hub's own settings; see [Configuration](../reference.md#configuration). A value you already set is kept. |

## After applying

Restart each CLI: Claude Code, Codex and agy read these files when a session starts. Then run the checks in step 5 of [INSTALL-PROMPT.md](INSTALL-PROMPT.md).
