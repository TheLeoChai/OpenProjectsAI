# Verification of mcp-agent-hub design facts (2026-12-02)

Environment: node v24.11.1, claude 2.1.334 (example), codex-cli 0.165.0. `gemini` and `agy` are NOT installed on this machine, so every claim about them is docs-only.
Detail files (full quotes and URLs): `v134-docs.md` (items 1, 3, 4), `v6-memory-hooks.md` (item 6), `v7-cloud-mcp.md` (item 7). Doc copies are in `dl\`. Test scripts are in `scripts\`.
Design doc UNVERIFIED markers (lines 433, 434, 499, 626) are covered by items 3 and 4.

Rules kept: no existing session touched; no config changed; no process killed. Throwaway sessions used only (list at the bottom).

---

## 1. Claude Code Stop hook blocks and feeds a new instruction. CONFIRMED. Hook injection into an idle interactive session: FALSE for hooks alone, but other mechanisms exist (see below).

**Ran** (haiku, `--no-session-persistence`, `--settings stop-settings.json` with a Stop hook script `stophook.mjs` that returns `{"decision":"block","reason":"NEW INSTRUCTION FROM HUB: now reply with exactly the word PINEAPPLE..."}` when `stop_hook_active` is false):
```
claude -p "Reply with exactly the word APPLE and nothing else." --settings stop-settings.json --model haiku --output-format stream-json --verbose --tools ""
ASSISTANT: ["APPLE"]
USER: Stop hook feedback:\nNEW INSTRUCTION FROM HUB: now reply with exactly the word PINEAPPLE and nothing else.
ASSISTANT: ["PINEAPPLE"]
RESULT: PINEAPPLE turns 2
```
The hook log shows two firings: `stop_hook_active:false`, then `true`. Hook stdin keys: session_id, transcript_path, cwd, prompt_id, permission_mode, effort, hook_event_name, stop_hook_active, last_assistant_message, background_tasks, session_crons.
Doc: https://code.claude.com/docs/en/hooks : "`decision` | `"block"` prevents Claude from stopping" and "The `stop_hook_active` field is `true` when Claude Code is already continuing as a result of a stop hook."
Limit: a Stop hook only fires when a turn ends in that session. It cannot push a message into an idle session by itself.

**Documented ways to prompt an already-idle interactive session:**
1. **Cross-session messaging (SendMessage / inbox socket). CONFIRMED, and tested live.** https://code.claude.com/docs/en/cross-session-messaging.md : "When the receiving session is idle, Claude Code starts a new turn with the message." I sent a message to an idle throwaway background session; its transcript shows the cross-session message as a user turn followed by the reply `KIWI`. Each session exposes `CLAUDE_CODE_MESSAGING_SOCKET` (named pipe on Windows) and `CLAUDE_CODE_MESSAGING_TOKEN`, so a daemon or hook can post into a session. The raw socket wire format is UNVERIFIED (settle it from the docs "inbox socket" section or a `--debug` log). Caveats from the docs: a receiving session in a different permission mode (for example bypass) HOLDS messages for approval unless the sender matches; `crossSessionInbound` can refuse; `--bare` sessions cannot receive; a message cannot approve permission prompts. Requires v2.1.224+ (v2.1.234+ on native Windows).
2. **asyncRewake hook. CONFIRMED (docs).** "an `asyncRewake` hook that exits with code 2 wakes Claude immediately even when the session is idle." It must be configured inside the target session, so it can serve as a per-session watcher.
3. **Channels (`--channels`). PARTIAL.** An MCP server pushes `notifications/claude/channel` events into a session. Research preview; idle-wake is implied, not stated; Team/Enterprise orgs must enable it.
4. **Remote Control. CONFIRMED but human-driven.** No programmatic API is documented.
- Not injectors: Notification hook (FALSE; "Exit code and stderr are ignored"); UserPromptSubmit `additionalContext` (PARTIAL; only applies when a turn already starts).

## 2. `claude --bg --resume <session>` resumes and delivers a prompt. CONFIRMED for a stopped session; FALSE for delivering into a live idle session (it forks a copy).

Flags in `claude --help` 2.1.334: `-r, --resume [value]`, `--fork-session`, `--bg/--background`, `-p/--print`, `--session-id <uuid>`, `-c/--continue`, `--input-format stream-json` (print mode), `--cloud`, `--teleport`, `--remote-control`, plus commands `agents`, `attach`, `logs`, `stop`, `respawn`, `rm`. Help text for `--bg`: "With --resume <session-id>, continues that session in the background under the same ID, or starts a copy and says so when the session is already running".

**Ran:**
- `claude -p "Remember MANGO..." --session-id <uuid>`, then `claude -p "What was the secret word?" --resume <uuid>` returned `BANANA` in the equivalent first test (history is kept).
- `--resume <uuid> --fork-session --output-format json` returned a NEW session_id (`c33348e7-...`) with the answer `BANANA`. Fork works.
- `claude --bg --resume <uuid> "What was the secret word?..."` printed `backgrounded · 7a6db765`; the transcript `7a6db765-3d85-...jsonl` shows the same session id with the original 2 messages plus `MANGO`. Same ID, history kept, new prompt delivered. 
- Second `claude --bg --resume <same uuid>` while that session was running (idle) printed: `note: session 7a6db765 is already running in the background, so this started a copy as 3077957d.` That is a DUPLICATE session. This is what example's example 8 forbids ("a request to an existing agent ... should not just go to a new agent duplicated"). To reach a live session use cross-session messaging (item 1), a hub-owned stream-json process, or stop it first.
- `--bg` needs a trusted workspace: from untrusted directories it printed `Workspace not trusted. Run claude in <dir> once and accept the trust prompt`. I did not accept any prompt (no config change); `example` was already trusted. The hub must run background resumes only in trusted cwds.
- Docs: https://code.claude.com/docs/en/agent-view.md : "On v2.1.257 or later, Claude Code either continues that session under the same ID, or starts a copy under a new ID and prints a `note:` line explaining why".
- `claude -p --resume <id> "<prompt>"` also works for a session that is not running (tested). `--input-format stream-json` allows streaming prompts into a hub-spawned `-p` process (flag exists; not exercised here).

## 3. Codex CLI: `queue`, `notify`/hooks, `exec resume`, `fork`. CONFIRMED, with one PARTIAL.

`codex --help` (0.165.0) lists `queue` ("Queue a message for an existing session"), `resume`, `fork`, `agents` ("Browse all agent sessions on the shared local app-server daemon"), `app-server`, `remote-control`, `cloud`, `exec`. `codex exec --help` lists subcommands `resume`, `fork`, `review`. `codex exec resume [SESSION_ID] [PROMPT]` takes `--last`, `--json`, `-o`. `codex fork [SESSION_ID] [PROMPT]`. `codex queue --thread <UUID|name> --message <TEXT>` with `--remote <ADDR>` and `--remote-auth-token-env`. `codex features list`: `hooks stable true`.
- `notify`: CONFIRMED. https://learn.chatgpt.com/docs/config-file/config-advanced : "Use `notify` to trigger an external program whenever Codex emits supported events (currently only `agent-turn-complete`)." "The script receives a single JSON argument" (fields: type, thread-id, turn-id, cwd, input-messages, last-assistant-message). The design doc's "UNVERIFIED against 0.165.0" is settled on the docs side; I did not run a live turn.
- Hooks: CONFIRMED. https://learn.chatgpt.com/docs/hooks : "Hooks are enabled by default." Events include SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop, PreCompact, PostCompact, SessionEnd. Stop with `decision:"block"` continues with `reason` as a new prompt. Non-managed hooks must be reviewed and trusted first.
- `codex queue` doc: "Queue a text message for an existing session by UUID or exact name." "Add `--resume` to queue the message and then resume the session if it isn't already loaded." "Resuming requires a running local daemon or a server selected with `--remote`." Wake of an idle loaded thread: PARTIAL / UNVERIFIED. openai/codex PR #28267 says queued items start when the thread goes idle via an atomic idle gate; no sentence says an already-idle thread wakes immediately, and a TUI thread not hosted by the shared app-server may not be reachable. Settle with a `codex queue` test against a throwaway thread (not run, to stay within the rules about harmless tests only).
- App-server API: `turn/start`, `turn/steer` ("append user input to the currently in-flight turn without creating a new turn"), `thread/resume`, `thread/fork` (developers.openai.com/codex/app-server).

## 4. Antigravity (`agy`): resume by id, cloud/remote. CONFIRMED (docs only; `agy` not installed here).

Source: https://antigravity.google/docs/cli/reference/ . Subcommands: `acp` ("Start the Agent Client Protocol (ACP) stdio server."), agents, changelog, conversations (list/clean/compact), help, install, mcp, mic-serve, models, plugin, remote-control, update.
- Resume: `-c/--continue` "Continue the most recent conversation."; `--conversation` "Resume a previous conversation by ID." `--resume` and `--session` flags are FALSE (not documented). Headless: `-p/--print`, `--output-format text|json|stream-json`.
- Cloud: `--remote-agent` "Run the session's conversations on Remote Agents." https://antigravity.google/docs/remote-agents : Google-managed isolated environment; `agy --remote-agent --conversation=<id>`; CLI 1.4.12+. So the design doc's guess that `agent-platform` suggests a hosted mode is CONFIRMED in substance; the dispatch command is `--remote-agent`.
- `remote-control` subcommand: "register an always-on headless CLI instance"; prompts come from the user's own browser/phone. No programmatic send documented; idle behavior UNVERIFIED.
- ACP `session/load` support is still UNVERIFIED (settle by running the adapter's `initialize` and reading its capabilities, which needs `agy` installed).

## 5. `node:sqlite` with FTS5 on the installed Node. CONFIRMED.

`node --version` -> v24.11.1. Script `scripts/fts5.mjs` created `CREATE VIRTUAL TABLE t USING fts5(body, tokenize='porter unicode61')`, inserted rows, ran `MATCH 'resume*'` with `bm25()` and `snippet()`:
```
[{"rowid":1,"score":-9.24e-7,"s":"the agent [resumed] an idle…"}]
{"v":"3.50.4"}   compile_options: ENABLE_FTS3, ENABLE_FTS3_PARENTHESIS, ENABLE_FTS5
```
Porter stemming, bm25 and snippet all work. Prints an ExperimentalWarning ("SQLite is an experimental feature"). 

---

## 6. Three-tier memory forced into each CLI (hook points). Full quotes in `v6-memory-hooks.md`.

| | (a) inject at session start | (b) run before/at compaction | (c) cap window / auto-compact threshold | (d) add system prompt text |
|---|---|---|---|---|
| **Claude Code** | CONFIRMED: SessionStart `additionalContext` (matchers startup, resume, clear, compact, fork); plain stdout too | CONFIRMED: PreCompact hook; exit 0 stdout becomes summary instructions (10,000-char cap); exit 2 or `decision:"block"` blocks; `/compact [instructions]`; PostCompact event. "# Compact instructions" in CLAUDE.md: PARTIAL (costs page only; test with a marker) | CONFIRMED: `--autocompact <auto\|tokens>` (seen in local --help), `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (>=100000, wins over flag and setting), `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, settings `autoCompactWindow`/`autoCompactEnabled`, `DISABLE_AUTO_COMPACT`, `CLAUDE_CODE_DISABLE_1M_CONTEXT` | CONFIRMED: `--append-system-prompt[-file]`, `--system-prompt[-file]` (local help). Note `--system-prompt-snapshot` (default on) reuses the first-request prompt on resume until compaction |
| **Codex** | CONFIRMED: SessionStart stdout/`additionalContext` as developer context; re-runs with `source:"compact"` | PARTIAL: `compact_prompt` / `experimental_compact_prompt_file` config; PreCompact can only block (`continue:false`), stdout ignored; `/compact <instr>` UNVERIFIED | CONFIRMED: `model_auto_compact_token_limit`, `model_context_window` (settable via `-c`) | CONFIRMED: `developer_instructions`, `model_instructions_file`, AGENTS.md (32 KiB default `project_doc_max_bytes`); no dedicated CLI flag (local help) |
| **Gemini CLI** | CONFIRMED: SessionStart `additionalContext` (first turn / prepended); GEMINI.md | PARTIAL: PreCompress is advisory ("cannot block or modify the compression process"); no custom compaction prompt documented | PARTIAL: `model.compressionThreshold` (default 0.5 in current docs; an older page said 0.7); no window-cap setting; `model.chatCompression` FALSE | PARTIAL: `GEMINI_SYSTEM_MD` is a full replacement; append only via GEMINI.md |
| **Antigravity** | CONFIRMED: SessionStart `injectSteps` (`systemMessage`/`userMessage`; no `additionalContext` field); rules AGENTS.md/GEMINI.md/`.agents/rules` with `always_on` | PARTIAL: manual `/compact <message>` (CLI v1.2.15+, works with `-p`); no compaction hook | UNVERIFIED: docs say it auto-compacts "when a conversation approaches the model's context limit", no setting; forum reports of ~256K clamp are unofficial. Settle with `agy` settings schema/release notes | PARTIAL: rules (20,000-token budget) and hook `systemMessage`; no override flag documented |

Feasibility read for the 300k-low-tier design: Claude can hold a ~300k window with `CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000` plus a PreCompact hook that returns the hub's high/mid memory as summary instructions, then SessionStart(compact) re-injects. Codex can approximate with `model_auto_compact_token_limit` + `compact_prompt` + SessionStart(compact). Gemini and Antigravity cannot be steered at compaction by a hook, so the hub would have to own compaction: it reads the transcript and restarts or resumes the session with the tiers injected at SessionStart. That is a design decision, not a verified capability.

## 7. Cloud agents calling back. Full quotes in `v7-cloud-mcp.md`.

- **Claude Code cloud + remote MCP: CONFIRMED.** https://code.claude.com/docs/en/cloud-environments : "Your repo's `.mcp.json` MCP servers | Yes, in a session with one repository". Servers added with `claude mcp add` at local or user scope do NOT carry over; commit `.mcp.json` (`--scope project`). A cloud thread inside a Claude "project" starts without `.mcp.json` servers.
- **Headers: CONFIRMED for `.mcp.json`/CLI** (`claude mcp add --help`: `-H, --header` for HTTP/SSE; `.mcp.json` `headers` with `${VAR}` expansion). claude.ai custom connector headers: PARTIAL ("in beta and available to a limited set of organizations"; Anthropic approves each header name; whether `CF-Access-Client-*` is approved is UNVERIFIED; settle by saving one in Organization settings > Connectors).
- **Egress: CONFIRMED.** Environment network levels None / Limited / Full; "A leading `*.` matches every subdomain", so add the tunnel hostname. A `.mcp.json` server is not a connector, so its host must be allowed (connectors bypass the allowlist). Environment "network secrets" let Anthropic's proxy add a header for listed hosts; whether one secret can carry two header rows (Id and Secret) is UNVERIFIED. Environment variables are readable by anyone using the environment.
- **Codex cloud: MCP UNVERIFIED (unlikely).** Docs: "Local MCP servers and transports may not be available in the cloud". Internet allowlist and HTTP secrets are CONFIRMED. If the allowlist is restricted to GET/HEAD/OPTIONS, MCP POSTs would break. Codex CLI (local) supports `[mcp_servers.x]` `url`, `bearer_token_env_var`, `http_headers`, `env_http_headers` (CONFIRMED; `codex mcp add` has no `--header`).
- **ChatGPT custom connectors: PARTIAL.** OAuth / no-auth only in documented modes; custom header support not in official docs.
- **Google:** Jules MCP exists (2026-02-02 changelog) with a fixed partner list and API-key auth; custom remote URL/headers UNVERIFIED. Antigravity MCP: "Remote MCP servers must use the Streamable HTTP transport", `headers` supported (docs); Remote Agents surface exists, header support there UNVERIFIED. Gemini CLI: `headers` supported, but it is a local CLI.
- **Cloudflare Tunnel + Access service token: CONFIRMED.** Service token doc: add `CF-Access-Client-Id` and `CF-Access-Client-Secret` "to the headers of any HTTP request", with a Service Auth policy. Tunnel doc: "Cloudflare Tunnel allows you to publish local applications to the Internet via a public hostname"; `cloudflared` makes outbound-only connections. MCP portals accept service tokens (2026-06-26 changelog). Long-lived SSE: PARTIAL; Proxy Read Timeout is 125 s (HTTP 524), so send heartbeats well under 100 s or use short Streamable HTTP request/response; settle with a live cloudflared test.
- Clients that can only do OAuth cannot send service-token headers; they would need Cloudflare's MCP portal with managed OAuth.
- Security (per example's orchestrator note): exposed hub MCP plus a Service Auth policy, an allowlist of callers, and a narrowed remote tool set are all still design requirements; nothing here removes them.

---

## Throwaway artifacts left behind
- Sessions created by me (all on example, trivial prompts): `69115342-476f-43d4-9850-236b779f3447`, fork `c33348e7-04ad-4af2-9379-261e848d76e6`, `scripts/sid2.txt` session (in the job tmp dir), and two background sessions `7a6db765` ("secret word request") and `3077957d` ("reply single word pear"), both idle. I did not stop them, per the no-kill rule; `claude stop 7a6db765` and `claude stop 3077957d` clean them up if wanted.
- `sandbox-cwd\`, `scripts\`, `dl\` under the job tmp dir; `design-doc.md` is a copy of the design doc.
