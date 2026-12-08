# Specifications

These are example's specifications for mcp-agent-hub, in his words as the orchestrator collected them on 6 December 2026. Each one has a status and the evidence for it. Every "built" status below was checked against the code on main at 6f116bc, except where a status names the rulings of 7 December 2026: those were checked against the branch that builds rulings 2 to 5.

example answered the open decisions on 7 December 2026. His rulings are in [example's rulings, 7 December 2026](#leos-rulings-7-december-2026) below, and they replace the recommendations that were raised to him.

Status words:

- Built and audited: the code exists and an independent audit round ran it live and passed it.
- Built, not tested live: the code exists and has tests with fakes or stand-ins, but nobody has run it against the real service.
- Designed, not built: a design document exists. There is no code.
- Not started: no code and no design.

The audit rounds are independent runs against a fresh clone. Their reports are kept outside the repository, in the orchestrator's audit folder (`comms-round-1` to `comms-round-13`). Rounds 1 to 13 cover main up to b3be253 (PR #52). PRs #53, #54 and #55 were reviewed by an agent but came after the last audit round.

## Summary

| Spec | Short name | Status |
|---|---|---|
| A1 | Works on all three CLIs, new providers need little code | Built and audited, with gaps listed below |
| A2 | Communication first | Built and audited |
| A3 | Summon cloud sessions on all three CLIs | Built and audited for Claude and agy. Codex start and reply: built, not tested live. Codex follow-ups: not supported by the Codex CLI |
| A4 | Wake a waiting agent, agents talk, everyone notified | Built and audited for hub started agents on all three. A CLI's own terminal session: partly |
| A5 | Several audit rounds before done | Followed: 13 audit rounds |
| A6 | New features behind switches, off by default | Replaced by example 3: complex features are inactive until a setup step. Built, not audited |
| B1 | Install through an AI session that lists every change | Built and audited (sandbox only) |
| B2 | Install sets auto compaction to 70% | Built and audited for Claude and Codex. agy has no setting |
| C1 | Only 1M+ context models | Built as ruled (example 4): refuse under 1M with hub memory on, warn otherwise. Not audited |
| C2 | Switch between hub memory and CLI compaction | Decided (example 5): CLI compaction is the default, hub memory opt-in. The opt-in exists; hub memory is not built |
| C3 | Context budget on a 1M model, compact at 70%, force at 80% | Not started. The 70% trigger exists through B2 |
| C4 | Custom compaction, fresh session seeded from memory | Designed, not built |
| D1 | Directives propagate to every worker and orchestrator | Not started |
| E1 | Risky actions escalate up to example | Not started |
| E2 | Azure read everywhere, dev changes with example's OK, prod never | Built (example 9), covered by tests; one live read and one parked and declined write on example's login. Not audited |
| E3 | Cloud MCP exposes named tools only | Built, not tested through the tunnel. The read-only mcp-db tools are offered to cloud lanes (example 10); Azure is not offered remotely |
| F1 | Slash command moves a session to the cloud | Designed, not built |
| G1 | Simple mode for orchestrating only | Built: eight simple tools until a setup step. Not audited |
| G2 | Help people learn it | Built, not tested with a new user |
| H1 | Agent review on every PR | Followed |
| H2 | Change record in every PR body | Followed since PR #40 |
| H3 | Unknowns raised to example as decisions | Followed |

## A. Scope and principle

### A1

"Any feature should work for any of the big 3 CLI (agy, cc, codex) and with possible expansions in the future." New providers should need little or no code.

Status: built and audited, with gaps.

Evidence:

- `src/providers/index.ts:28` lists the shipped providers: claude, codex, antigravity, gemini, cursor, opencode.
- `src/providers/index.ts:48` (`resolveProvider`) picks a provider's descriptor. A new entry under `providers` in `~/.agent-hub/config.json` whose command speaks ACP gets the generic descriptor in `src/providers/acp.ts` with no new code. It can then be started, resumed, woken, steered, watched for turn ends and stopped, as long as the hub started it. A `capabilities` block on the entry replaces the generic descriptor, and its claims are marked unverified.
- A second account of a known vendor is one more config entry. An entry that sets `CLAUDE_CONFIG_DIR` is treated as Claude (`src/providers/index.ts:66`).
- Audit round 12 passed wake, agent to agent, notices, permission parking, wait for reply, concurrency and long messages on agy, claude, example and codex.

Gaps, where a feature does not work the same on all three:

- Code is still needed per provider for anything outside a hub started session: waking a CLI's own terminal, resuming a stopped session by its vendor command, and cloud sessions. Those live in `src/channels/` (one file per provider, registered in `src/channels/index.ts`) and `src/cloud/`. Cursor, Gemini and OpenCode have no channel.
- Codex Cloud cannot take a follow-up message, because `codex cloud` has no command for it. The hub declines with one notice.
- The agy cloud reply poller runs on Windows only.
- agy has no compaction setting (see B2).

### A2

"We are just the agent hub": communication between every link first; manager and orchestrator layers come later.

Status: built and audited.

Evidence: the delivery daemon and ladder (`src/delivery/ladder.ts`, `src/session-daemon.ts`, `src/comms.ts`) implement `docs/design/comms-contract.md`. Audit rounds 1 to 13. Manager and orchestrator layers are not built (see C, D, E).

### A3

Actively summon cloud sessions for each of the three CLIs.

Status: built and audited for Claude and agy. Codex: built, not tested live.

Evidence:

- `src/cloud/claude-cloud.ts`, `src/cloud/antigravity-remote.ts`, `src/cloud/codex-cloud.ts`, started by `node dist/cloud/cli.js summon`.
- Replies without a tunnel: `src/cloud/poller.ts`, with `src/cloud/claude-sessions-api.ts` and `src/cloud/agy-remote-api.ts`. Follow ups: `claude -p --cloud` and `src/cloud/agy-remote-send.ts`. PRs #43, #49, #51, #52, #53, #54.
- Audit round 13 ran Claude (reused example session) and agy (one new summon) end to end: summon, one reply, short and 41,320 character follow ups, no redelivery after a restart, and the poll switch.
- Codex Cloud start and reply are built, not tested live. They need an environment id, and example has decided to skip the live Codex test for now. The Codex reply poller (PR #54) has tests only. Follow-up messages to a Codex Cloud task are not supported by the Codex CLI, which has no command to send one, so the hub declines them with one notice.

### A4

An active way to wake an agent that is waiting for input or done; agents can talk to each other; each gets notified.

Status: built and audited for agents the hub started, on all three. Partly built for a CLI's own terminal session.

Evidence:

- `agent_send(to)`, `peer_send`, `reply_to` and `agent_notify` (`agent_notify` at `src/hub.ts:1070` and `peer_send` at `src/uplink.ts:96` are registered only with the switch on), the delivery ladder in `src/delivery/ladder.ts` and the channels in `src/channels/`.
- Audit round 12 passed idle wake exactly once, four ordered agent pairs (agy to codex, claude to example, example to claude, codex to agy), turn end, done, failed and waiting for input notices, and delivery to a stopped agent in a trusted folder, on all four providers. The untrusted folder case failed for Claude in round 12 (F2), was fixed in PR #50 and passed in round 13.
- Turn ends that are not the result (built, not audited): a turn that ends with the agent's background work still running is marked `background_jobs_running` in `agent_wait`, `agent_status` and the turn-end and done notices, with an opt-in follow-up turn (`backgroundJobsFollowUp`); a turn a usage or rate limit stopped leaves the agent `rate_limited` on the same session with its reset time and no pending claim, the failed notice says when it resets, and `rateLimitRetry` (opt-in) continues it after the reset (`src/agent-run.ts`, `src/provider-errors.ts`, `noticeTexts` in `src/session-daemon.ts`). What each vendor can show is in `docs/reference.md`, "Background work left running at a turn end".
- A CLI's own session, not started by the hub: Claude on the example account is woken live through its inbox socket; the main account is covered by tests only. A Codex TUI started with `--remote` is woken at once; a plain `codex` TUI gets the message at its next turn end. An agy terminal relies on its Stop hook, checked against a stub only, so it is UNVERIFIED.

### A5

"I want everything to work": multiple audit rounds before calling it done; development by example agents, the main session only orchestrates.

Status: followed. Thirteen audit rounds ran between 2 and 4 December 2026. Every finding of rounds 10 to 13 was fixed in PRs #47 to #50 and #53. The share of work done by example agents is a process fact and is not visible in the code.

### A6

example does not want it started right after implementation: the live hub is updated only with his OK; new features stay behind switches (AGENT_HUB_COMMS, AGENT_HUB_REMOTE) and are off by default.

Status: built and audited, with two deviations.

Evidence:

- `AGENT_HUB_COMMS`: `src/comms.ts:47` and `src/config.ts:174` are on only for the value `1`, or `comms: true` in the config file (`src/config.ts:216`). The daemon reads only `AGENT_HUB_COMMS=1` (`src/daemon-entry.ts:18`).
- `AGENT_HUB_REMOTE`: the remote gateway is mounted only when the switch or `remoteMcp.enabled` is on (`src/daemon-entry.ts:24`, `src/remote/gateway.ts`). `summon` refuses without it (`src/cloud/cli.ts:35`). The cloud poller needs both switches (`src/cloud/poller.ts:613`).
- The live hub at `example\mcp-agent-hub` was not redeployed. It waits for example's OK.

Deviations are listed under Compliance below.

Update, example 3 (7 December 2026): "No gatekeeping by switches." The simple tools are always there; comms, cloud and the advanced tools appear once a setup step is recorded in `~/.agent-hub/config.json` (`node dist/setup.js comms|cloud|advanced`, `src/setup.ts`, `src/setup-state.ts`). The steps write the keys the switches already read (`comms`, `remoteMcp.enabled`), one new one (`advancedTools`) and, since PR #6 (audit round 15 F2, see Compliance item 14), a `setupStamp` that records which steps `setup.js` turned on. The top hub turns a step on only when the stamp matches, so a config written by hand or by a `setup.js` older than PR #6 is ignored after an upgrade: the hub starts with the simple tools and warns in its log, `agent_status.setup.warning` and the doctor. The fix is `node dist/setup.js accept` (accept what the file turns on now) or `node dist/setup.js <step>` for each step, then a restart of the CLI. `AGENT_HUB_COMMS`, `AGENT_HUB_REMOTE` and the new `AGENT_HUB_ADVANCED` still work, as overrides of the file. The daemon now reads the comms step from the file too (`src/daemon-entry.ts`), where it read only the environment before. `agent_status` (its `setup` field), the hub's MCP instructions and `node dist/cloud/cli.js doctor` say what is not set up and the command that sets it up. Tests: `test/setup-tiers.test.mjs` (tool surface with nothing set up, comms, cloud and all; the env overrides; the setup command; `agent_status`; the doctor) and `test/hub-tools.test.mjs` (each tool is still main's, unchanged). The live hub at `example\mcp-agent-hub` is still not redeployed without example's OK.

## B. Install

### B1

Installing the hub is always done through an AI session. A page lists every settings change per CLI; the installing person only agrees; then the AI makes the config changes.

Status: built and audited, in a sandbox only.

Evidence: `docs/install/INSTALL-PROMPT.md` (the prompt to paste), `docs/install/cli-settings.md` (every change per CLI), `scripts/sync-cli-configs.mjs` (dry run with diffs, backup of each file, `--undo`). Commit 3ecb17f. Audit round 8 passed the installer, dry run and undo against a sandbox home; its findings were fixed in PR #44. No audit installed into a real profile.

### B2

Install sets the auto compaction trigger to 70%.

Status: built and audited for Claude and Codex. agy has no setting to change.

Evidence: `scripts/sync-cli-configs.mjs:135` (`COMPACT_PERCENT = 70`). With `--compact`, which the install prompt always passes, it sets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` to `"70"` in every Claude profile (`:650`) and `model_auto_compact_token_limit` to 70% of the model's window in Codex's `config.toml` (`:689`). For agy it reports `no_setting` and changes nothing (`:704`). Tests in `test/install-settings.test.mjs`. Audit round 8.

## C. Memory and context

### C1

Support only 1M+ context models.

example 4 (7 December 2026): "1M+ models: refuse only when hub memory is on, warn otherwise."

Status: built as ruled, covered by tests, not audited.

Evidence: `src/model-window.ts` and `spawnAgent` in `src/hub.ts`. With hub memory on (`"memory": true` in the config file or `AGENT_HUB_MEMORY=1`), `agent_dispatch`, `agent_ask` and `agent_resume` (when it adopts a session by id) refuse an agent whose model has under 1M tokens, before the start when the model is named and right after it when the adapter picked its default (the agent is then stopped). With memory off they warn once per provider and model (`context_window_warning`). Windows come from each CLI's own data: a Claude model id with `[1m]`, or a full Claude id looked up in Anthropic's model table (https://platform.claude.com/docs/en/about-claude/models/overview: every current Claude model is 1M, `claude-haiku-4-5` is 200K; the table was read from the Claude API reference cached on 2026-11-03); for Codex, `model_context_window` in `config.toml` or the model's `context_window` in Codex's `models_cache.json` (every Codex model listed on this machine is 272K or 500K, `max_context_window` 872K). agy (`agy models` lists ids and names only), Gemini, Cursor and Claude Code aliases such as `opus` are UNKNOWN: warned about, never refused. Tests: `test/model-window.test.mjs`.

### C2

A switch chooses the hub memory system or the CLI's default compaction.

example 5 (7 December 2026): "Memory default: the CLI's own compaction; hub memory opt-in."

Status: decided. The default is each CLI's own compaction, with the 70% trigger from B2 for Claude and Codex. The opt-in is `memory` in the config file or `AGENT_HUB_MEMORY=1` (`src/config.ts`); today it only switches on the 1M check of C1, because hub memory is not built. Documented in `docs/reference.md`, "Setup steps".

### C3

On a 1M model: 20% reserved for high level memory plus working memory; up to 50% for conversation; compaction near 70%; forced at 80%, when high level and mid level memories are updated.

Status: not started. The 70% trigger exists through B2 for Claude and Codex. Nothing reserves a budget, forces compaction at 80% or updates memory tiers.

### C4

(Earlier ask) custom compaction that keeps a share of the conversation, auto-adds to working memory and can update high level goals. Transcript rewriting is optional; a fresh session seeded from memory tiers is the portable default (research done 3 Dec).

Status: designed, not built. Design: `docs/design/long-memory-agents.md` (memory tiers, templates, wake). The transcript research of 3 December is kept outside the repository, in the orchestrator's audit folder (`transcripts-research.md`).

## D. Directives

### D1

Decisions made by an orchestrator (project) or the global manager propagate to every worker and orchestrator. Examples: "hold all PRs for the next hour", "always run checks before pushing PRs".

Status: not started. `docs/design/host-handoff.md` mentions directives as part of a handoff bundle, but there is no design for storing or propagating them.

## E. Approvals and access

### E1

Risky actions (an Azure change, deleting a Linear comment, a GitHub force merge) escalate worker, orchestrator, manager, then example for approval.

Status: partly built (step 0 of `docs/design/next-phase.md`, not yet audited). Actions are now classified: the `policy` setup step writes `~/.agent-hub/policy.json`, whose default rules mark an admin merge, a force push to a default branch, a repository delete and a Linear delete as needs human, a PR merge and a push as needs supervisor, and credential reads as refused (`src/policy/evaluate.ts`). Hand-started Claude, Codex and agy sessions ask the daemon through a PreToolUse hook (`POST /v1/hooks/decide`, `hooks/policy/pre-tool-use.mjs`); hub-started agents in `auto` are put in their asking mode and checked in `handlePermission` (`src/agent-run.ts`). Nothing passes a request up the chain yet: until the approvals store of R8 is built, a call that needs approval is the CLI's own prompt in a hand-started Claude or agy session (agy with `force_ask`), refused in a hand-started Codex session because Codex hooks cannot ask, and a parked request answered with `agent_permission` for a hub-started agent, one level only. Tests: `test/policy.test.mjs`, `test/policy-hooks.test.mjs`; live on sandbox profiles of Claude, Codex and agy.

### E2

Azure: read access to all resources. Dev instances: orchestrators may change things only with example's example. Prod: never any change access.

Status: built as example 9 asks, covered by tests, not audited.

Evidence: the classifier `src/azure/classify.ts` sorts an `az` or `az devops` call into read, write, prod or refuse; the gate `src/azure/gate.ts` (stdio server `dist/azure/gate-server.js`, tool `az`) runs reads with the configured identity (example's own login by default, or a dedicated login in its own `AZURE_CONFIG_DIR`), runs a write only under a standing approval or a one-time grant that a person's `agent_permission` approval leaves (`src/azure/store.ts`, written in `resolvePermission`, `src/agent-run.ts`), and never runs prod or login changes; a prod refusal ends with the `! az ...` line for example. The policy rule `azure` (`classifier: "azure"` in `src/policy/evaluate.ts`) applies the same classes to shell `az` commands and to the gate tool, so a hub-started agent's write is parked and a hand-started Claude or agy session asks through its hook. The dev subscription list is a setup value (`node dist/setup.js azure --dev-subscription ...`), empty until example gives it; a write on an unlisted subscription always needs a person. Tests: `test/azure-gate.test.mjs`. Details: `docs/reference.md`, "Azure gate (example 9)".

### E3

A cloud MCP server exposes named tools only, never a terminal. The existing MCP db is the baseline; Azure is added with access control (for example only reading logs).

Status: the hub's own remote MCP endpoint is built, not tested through the tunnel. The read-only mcp-db tools are offered to cloud lanes granted `db_read` (example 10, `src/remote/db-proxy.ts`), with every write and schema tool hidden, and Routines to a caller granted `routine_start` and `routine_list` (Routines example, `src/cloud/routines.ts`). Azure is not offered remotely.

Evidence: `src/remote/mcp-http.ts:177` to `:300` registers five named tools (`session_whoami`, `parent_message`, `parent_inbox`, `agent_send`, `agent_status`), each only when the caller's token allows it, and nothing that runs a command. Access control, audit log and kill switch: `src/remote/callers.ts`, `src/remote/audit.ts`, `src/remote/kill.ts`. It needs a public URL; the Cloudflare Tunnel in `docs/cloudflare-setup.md` has not been run end to end. The MCP db server is a separate project kept outside this repository.

## F. Host and cloud handoff

### F1

If someone wants to turn the host machine off, a slash command migrates the session (for example the manager) to a cloud session, with its context and transcript. Claude first; GPT and Gemini later. Plan for example's restarts and Windows updates, and for people who do not keep a laptop on.

Status: designed, not built. Design: [docs/design/host-handoff.md](design/host-handoff.md), copied from PR #41 in the work repository. It proposes `/hub-restart` for planned restarts and `/hub-cloud` with a small always on relay for a host that stays off. Its open questions wait for example.

## G. Usability

### G1

A simple mode for users who only want to orchestrate other agents.

Status: built, not audited. With nothing set up the hub registers eight tools: `agent_dispatch`, `agent_wait`, `agent_status`, `agent_stop`, `agent_ask`, `agent_send`, `agent_transcript`, `agent_models` (README Part 1). Every tool belongs to one tier in `src/setup-state.ts`, and the hub stops at startup if one does not (`src/hub.ts`). Local `agent_dispatch` and `agent_ask` run live on all three providers.

### G2

Help people learn it: the learning curve is steep.

Status: built, not tested with a new user. The README is in layers and `docs/learn` has four step by step guides and a diagram (PR #55).

## H. Process

### H1

Every PR has an agent review; local agent review then merge is approved while GitHub Actions is blocked.

Status: followed. Review reports for PRs #31, #34, #37, #38 and #39 and for the fix PRs are in the orchestrator's audit folder.

### H2

Every PR body has a filled "Change record" section.

Status: followed since PR #40. Every merged PR from #40 to #55 and PR #1 in this repository has one. Several earlier PRs between #24 and #39 do not.

### H3

Things example asked for that we do not know how to build are raised to him as decisions, not guessed.

Status: followed. Open decisions are kept in the orchestrator state and in PR bodies. example answered the open ones on 7 December 2026 (next section).

## example's rulings, 7 December 2026

example's answers to the decisions raised in PR #2, as the orchestrator recorded them. Quotation marks mark his exact words; the rest is the orchestrator's record of what he said.

| # | example | What it changes | Status |
|---|---|---|---|
| 1 | Self-update stays ON by default. | Compliance item 1 is no longer a deviation. | No change needed |
| 2 | "All should be available, what is the point of gate keeping?" Hub-started workers should not be cut off from the user's tools (read as: pass through the profile's MCP servers except a second agent-hub). | A1, A6 (Compliance item 2) | Built (see item 2 below) |
| 3 | No gatekeeping by switches: complex features are inactive until set up through a setup process; without setup you get the simple tools only. | A6, G1 | Built (A6, G1) |
| 4 | 1M+ models: refuse only when hub memory is on, warn otherwise. | C1 | Built (C1) |
| 5 | Memory default: the CLI's own compaction; hub memory opt-in. | C2 | Decided and documented (C2) |
| 6 | Forced compaction: the hub saves memories and starts a fresh seeded session, but our compaction must be better than each CLI's own, with a benchmark to prove it; CLI compaction stays available as a fallback. | C3, C4 | Not started |
| 7 | Directives are enforced on all sessions as context. Also a central enforcer agent that oversees things and decides (like taking over the auto setting), default OFF and experimental. | D1 | Designed (`docs/design/next-phase.md`, R7). Its shared step 0 (policy, hook pack, asking mode) is built; directives and the enforcer are not |
| 8 | Approvals: worker, then orchestrator, then manager, then manual human approval. Separate "needs human approval" from "needs orchestrator/manager approval". A localhost approvals page: links to each worker session to talk, approve and decline buttons with optional text, a UI matching the type of question raised. | E1 | Step 0 built (the classes `needs_supervisor` and `needs_human` in the policy, see E1); the store, chain and page are not |
| 9 | Azure: "use my login in the future we may just provide a login for agents to use." Reads pass; DevOps and Azure writes need example's approval, which can be long standing for a service or category; never any change access to prod, and example gets `!` commands to run himself. | E2 | Built, not audited (E2) |
| 10 | Cloud MCP tools run on example's machine behind the tunnel; "cloud lanes should get the read only queries". | E3 | Built: the read-only mcp-db tools for cloud lanes (E3). Not tested through the tunnel |
| 11 | Host handoff: OK to create the `example` repo; the other PR #41 items as recommended. | F1 | Not started |
| 12 | "We should also be automatically closing stale agents so they dont take up RAM and we should have a mechanism to reliably delete old WTs and files that are no longer used." | A1 (every vendor, shared code) | Built, not audited (Compliance item 22) |
| 11 (Routines) | "cloud manager should be allowed to start routines and without daily cap (could optionally set)". Recorded as example 11 in the build brief for rulings 9 to 11, which reuses the number of the host handoff example above. | E3 | Built: `routine_start` and `routine_list` on the remote endpoint, no cap unless `cloud.routines.daily_cap` is set. One Routine started and listed live |

## Compliance

Checked on main at 6f116bc for every built spec. Deviations found:

1. A6. Resolved by example 1: self-update stays on by default. The hub updates itself at startup when it runs from a git checkout of `main` (`src/self-update.ts:432`, `:557` to `:563`) unless `AGENT_HUB_SELF_UPDATE=0` or `selfUpdate: false` is set. Kept here so the behaviour stays visible: a restart of a live hub that runs from such a checkout pulls and rebuilds.
2. A6. Fixed for example 2. Hub started workers get the profile's MCP servers minus any agent-hub (`src/profile-mcp.ts`). Claude keeps `strictMcpConfig` and the hub passes the profile's user and local scope servers itself, on new and resumed sessions. Codex gets `CODEX_HOME` pointing at a mirror (`<stateDir>/profiles/codex/<id>`) whose `config.toml` has no agent-hub entry, with sign-in, sessions and history linked to the real home and `CODEX_SQLITE_HOME` on the real home; the earlier `CODEX_CONFIG` `enabled: false` override only hid the tools, because codex-acp's session-title thread does not get it and started the process anyway (audit round 15 F1). It remains only as the fallback when no mirror can be made (keyring sign-in). Checked live through codex-acp with a sandbox Codex home: no profile agent-hub process under a worker or an orchestrator, which still gets the hub's nested server. agy gets `--gemini-dir` pointing at a mirror of `~/.gemini` under the hub's state dir whose `mcp_config.json` leaves agent-hub out; checked live that `agy acp --gemini-dir` loads the mirror's servers and keeps its sign-in. What remains: (a) a stopped agy agent the hub started is resumed by `agy --conversation <id>` in its real home with `--settings` holding the person's whole settings.json plus `mcp(<name>/*)` in `permissions.deny` for every agent-hub entry (agy replaces a named array, so their own deny rules are carried in it), and `AGENT_HUB_NO_PROFILE_HUB` naming a marker file with agy's pid, under which the hub's own entry exits at start when that agy is its direct parent, because the top-level `agy` has no `--gemini-dir` flag (`agy --help`), neither `XDG_CONFIG_HOME` nor `HOME` moves its MCP config (checked with `agy mcp list`), and agy offers no per-run way to leave a server out; the entry's process still starts but its calls are denied in every mode; a Codex thread the hub started is resumed with its agent-hub entries turned off by `-c` (audit round 19, R19-1); a session the person started by hand keeps its profile; (b) Claude workers do not get a project's `.mcp.json` servers, plugin servers or claude.ai connectors; (c) Codex project `.codex/config.toml` servers are not checked for an agent-hub; agy's workspace `.agents/mcp_config.json`, which the mirror cannot filter, is covered by the hub itself: agy does not apply the person's deny rules itself over ACP (checked live), so a hub-started `agy acp` runs on the profile copy with settings of its own (`--cli_dir_name ../agent-hub-cli`: the person's settings plus `toolPermission: "strict"`), under which it asks the hub before every tool action, workspace reads included, and the hub refuses, in every permission mode, a call to an agent-hub entry of either agy file and a call the person's `mcp`, `read_file`, `write_file` (agy's `write_file` and `edit_file`) or `command` deny rules match (audit round 20, R20-1 and R20-2; review of PR #14). Not enforced: `read_url`, `execute_url` and `unsandboxed` rules, file rules against shell commands, and agy's Project and Shared permission scopes. A turn with a refusal says so in its reply and done notice (the whole reply when the turn has no text, else after the text); a workspace read agy asks about only under `strict` is allowed unless a deny rule or a policy `refuse` rule matches it; an agy `settings.json` or `mcp_config.json` that cannot be parsed refuses the launch; (d) the Codex comms resume rung (`codex exec resume`) runs on the real `CODEX_HOME`, which is the session's provider's own `env.CODEX_HOME` when the hub's config sets one (audit round 16 O3), else the daemon's; a provider is mapped to its vendor's channels by what it runs, and every channel (Codex, Claude, agy) resumes a session with its provider's own env from the hub's config, so `codex-b`, `agy-b` and a Claude provider of any name resume in their own home (audit round 17 R17-3 and its review); agy builds its launch mirror from the same home (`env.USERPROFILE`/`HOME`, audit round 18 R18-1); a Claude worker is recorded with the `CLAUDE_CONFIG_DIR` it really ran with, inherited from the hub's process when its provider sets none, and resumes there, and a resume that finds no session in that profile fails with a notice rather than being marked delivered (R18-2); a session registered by the person's own CLI hook keeps the profile it recorded, none meaning the default `~/.claude`, whatever a hub provider points at (R18-4); (e) the agent-hub check reads what an entry launches (its command, the script node or tsx runs, the package npx and its kin run, the script `npm start` or `pnpm dev` runs from `package.json`, a wrapper's lines with their `cd`, a shell's or pwsh's command line, `NODE_OPTIONS` preloads, a launcher's remaining words) and never the data handed to another server (audit round 16 R16-1); it matches a launch only by the package name `mcp-agent-hub` and its real scripts, so other products launched as `agent-hub`, `@acme/agent-hub` or an `agent-hub-bridge` folder with its own `package.json` are kept when the entry's own name is not an agent-hub name; an entry named `agent-hub`, `agent-hub-*`, `mcp-agent-hub` or `Agent Hub`, or any name that holds the word `agenthub` or the words `agent` `hub` in a row once split at spaces, `-`, `_` and `.`, is always left out, because keeping it whenever its launch is unreadable would keep the person's own hub entry (audit round 17 R17-4, round 18 R18-6); it also reads commands split by newlines and by `&` without spaces, a wrapper's `npm run` line, pwsh's `Join-Path`, `node --run`, `deno task`, workspaces, dev runners such as `nodemon`, `NODE_OPTIONS` set on the command line, a bare-package or `data:` preload, `NODE_REPL_EXTERNAL_MODULE`, `dist`/`src` in any case on Windows and `wsl` with `/mnt/` paths (audit round 18 R18-3), and keeps a pwsh shell server rooted in a checkout, a search tool's words after `--`, and a container's or remote runner's words after `--` (R18-5); it cannot see a binary wrapper, a program in another language that spawns the hub, a nested wrapper or an npm script that runs another, a workspace selector by git ref or deeper than three levels, a package manager named as another program's option value followed by the hub's bin, a Linux path inside WSL, a bare command on `PATH`, a path or `NODE_OPTIONS` built at run time, a relative path without `cwd`, a renamed package, a fork renamed on GitHub or a tarball whose name does not say `mcp-agent-hub`, a container running the hub at a path inside its image, a launcher whose remaining words start with a program the check does not follow, after a launcher's `--` an extensionless bin shim path not on this machine or a hub script outside `dist/`, an unlisted node option whose value reads as a script, cmd's delayed expansion and `call :label`, or a hub over HTTP. Accepted false drops: a server whose data holds a bare program name followed by a hub script, and `node --<unlisted boolean> <unrunnable folder or extensionless missing path> <hub checkout>` (docs/reference.md).
3. A1. Waking a CLI's own terminal session, resuming by vendor command and cloud sessions need code per provider (`src/channels/`, `src/cloud/`). Only hub started sessions work with no code for a new ACP provider.
4. A1 and A4. The agy terminal wake through its Stop hook is UNVERIFIED, and the main Claude account's inbox socket wake is covered by tests only.
5. A1 and A3. Codex Cloud is not tested live, and cannot take follow up messages. The agy cloud reply poller is Windows only.
6. B2. agy gets no compaction setting, because agy documents none (`docs/install/cli-settings.md`, Antigravity section).
7. B2. On Claude models with a native 1M window, the override makes the window 1M, so 70% means about 700K tokens. Claude's own default compacts near 400K, so on those models the install delays compaction (`docs/install/cli-settings.md`, caveat 1).
8. B2. Codex takes an absolute token count. The 70% value is tied to the model in `config.toml` at install time and is stale after a model change until the script runs again.
9. B1. The installer was audited in a sandbox only. No audit installed into a real profile.
10. G1. Fixed for example 3: simple mode registers eight tools. The tools outside comms and cloud are in a third step, `advanced`, which is the orchestrator's reading of "without setup you get the simple tools only"; whether example wants that step, or some of its tools (`agent_types`, `agent_resume`) back among the simple ones, is raised to him in the PR. `permission_mode: "ask"` is refused without the advanced step, because `agent_permission` answers the parked requests.
11. A3. PR #54 (Codex reply poller) and PR #53 (agy User-Agent refresh) came after the last audit round.
12. C1. Model windows for agy, Gemini, Cursor and Claude Code aliases are UNKNOWN: those agents are warned about and never refused, also with hub memory on. The Claude windows come from a table in `src/model-window.ts` and need updating when Anthropic ships a model.
13. A6, G1, C1. The rulings of 7 December 2026 were built after the last audit round; no audit has run them.
14. A6, G1. PR #6 (audit round 15 F2): a worker could widen the top hub's tools by writing the config file. Nested hubs now take their steps from the parent through the environment, and the top hub trusts a step only when `setup.js` recorded it in `setupStamp` (`src/setup-stamp.ts`). Upgrade effect: a config with `comms`, `remoteMcp.enabled` or `advancedTools` turned on by hand, by the installer or by an older `setup.js` has no stamp, so after self-update the hub has the eight simple tools only until `node dist/setup.js accept` (or `setup.js <step>`) is run and the CLI restarted. Env overrides (`AGENT_HUB_COMMS=1` and the like in the CLI's MCP entry) are not affected. What it does not stop: a worker that runs `setup.js` itself or writes a matching stamp (audit round 16 R16-3, open for example: keep strict, or accept on upgrade).
15. A6. Audit round 16 fixes: the agent-hub check no longer drops servers that are only handed a hub checkout or the word agent-hub (R16-1), and now catches a hub run from its folder, without an extension, by `npm start`, from a git ref or a tarball (R16-2); `skills` and `plugins` are made in the real Codex home so the mirror links them (R16-5); a Codex mirror keeps its `auth.json` link only while a worker runs on it, and each hub start removes stale ones (R16-6); the Codex resume rung uses the provider's `env.CODEX_HOME` (O3). Not changed, waiting on example: R16-3 and the hand-started resume paths of Compliance item 2 (a) and (d).
16. A6. Audit round 17 fixes, same PR: hubs sharing a state dir build a Codex or agy mirror one at a time under a lock, with retried renames, and a passing build failure refuses the worker's launch instead of starting it on the plain profile (R17-1); the check now reads pwsh's short and prefixed options and `-EncodedCommand`, a wrapper's `cd` across lines, `node -pe`, Git Bash paths, `npm:` specifiers and aliases, cmd's `^`, `start` and blocks, `NODE_OPTIONS` preloads and npm scripts by their text (R17-2); providers map to their vendor by what they run (R17-3); and other scripts run in a checkout, a bare program after `--` and other products launched as `agent-hub` are kept (R17-4).
17. A6. Audit round 18 fixes, same PR: agy's mirror comes from the provider's own home (R18-1); a Claude worker is recorded with the config dir it inherits and resumes there, and a resume with no session fails with a notice (R18-2); the escapes of R18-3 are read (item 2 (e)); a hook session keeps its recorded profile (R18-4); the R18-5 false drops are kept; agy's build retries like Codex's; and the daemon writes its exit code and reason, and any event-loop stall over a second, to its log (observation O1). Review of those fixes: an unhandled rejection is logged and still exits 1; npm and pnpm options skip a word only when listed as taking a value; uvx and uv skip their options' values; a pnpm filter narrows `-r` and `!` excludes; nodemon's options are skipped; and a Claude cloud lane records and keeps the profile its summon ran in.
17. A6. Review of the round-17 fixes, same PR: a stale mirror lock is taken over by renaming it aside (only the hub whose rename succeeds goes on, and no hub removes a lock it did not take), a lock without owner is stale after 5 s and any lock after 20 s (pid reuse); the hub waits for a busy mirror without blocking its event loop; a lasting `EACCES`/`EPERM` is refused with its cause (path, permissions or ACL) instead of "try again"; the Claude and agy channels resume second accounts in their own home; and `tool --allow node npm start`, a sh subshell's `cd`, `pwsh -File:<script>` and `node_options` in any case on Windows are read as they run.
18. A6. Review of 17, same PR: the provider env of the hub's config applies only to sessions the hub started (`acp-<vendor>`), so a hook-registered session keeps its own home (a Claude hook session takes a provider's dir only for its own account); a hub shut down during a worker's mirror wait spawns no adapter for it; a stale-lock takeover checks that the folder it moved is the one it judged and puts a fresh lock back; a runtime word inside `docker run …` or in another option's text (`--desc "node …"`) is kept; channel tests point AGENT_HUB_CONFIG at a temp file, so no test reads the real `~/.agent-hub/config.json`.
19. A1. Resume permissions (PR #9, audit round 19): a stopped agent resumed by its vendor command keeps the permissions it was dispatched with, recorded on its session row by the hub (`hub_permission_mode`, `hub_tools`, `hub_chat_mode`), which only the daemon's admin token can write. `auto` becomes the vendor's approve-without-asking flag; `deny`, a `tools` allowlist and `chat_mode` become agy plan mode, Codex's read-only sandbox and Claude's `dontAsk`; an `ask` agent is held for `agent_resume` while its hub runs, else refused once. A row the hub created with nothing recorded, and a child a session credential registered (recorded as `deny` by the daemon), resume in the most restrictive mode and the sender is told, with a notice that names which of the two it was (audit round 20, R20-4); a session a person started by hand keeps its vendor's default. A hub-started agy or Codex agent resumes without the profile's agent-hub (R19-1). A resumed turn that answers nothing, is denied something, or is lost when the daemon stops gives the sender one notice. A resumed vendor process gets the daemon's environment without any `AGENT_HUB_*` variable (R20-3); a resumed Claude `--bg` session is stopped once its turn is over and it is idle (R20-6); an agy plan-mode resume killed on agy's mode warning is reported once its process has exited, saying whether it reported tool steps, never that nothing ran (R20-5). The daemon's cloud poller starts `agy` and `codex` on a worker thread, so the synchronous process start (1.6 to 3.9 s for `agy.exe` in a CPU profile) no longer blocks the daemon's event loop (audit round 20, item 7). Details: `docs/reference.md`, "Resume permissions".
20. A6, E1. Step 0 of `docs/design/next-phase.md` (this PR, not yet audited): a fourth setup step, `policy` (`node dist/setup.js policy`, after `advanced`), recorded as `policy.enabled` with the stamp. The stamp's hash takes the new value only when it is on, so every stamp written before stays valid. Without the step nothing changes: `POST /v1/hooks/decide` answers 404, no hook is installed, and `auto` agents behave as before. With it, `auto` agents are put in their asking mode (as `ask` does) and only what the policy allows is approved without asking. The hook's `allow` never grants anything in Claude or Codex (it prints nothing), so the policy can make a CLI stricter, never looser. Assumptions taken from the design's proposed answers, each behind config: none of Q1 to Q11 was needed. Assumptions of this step: a call that needs approval is `ask` until R8's store parks it (`deny` for Codex, which cannot ask); the policy step needs the advanced step, because `agent_permission` answers what it parks. Review of PR #10 (BLOCK), fixed in the same PR: the rules now read common spellings (`git -C`, `git.exe`, env prefixes, `&`, `( )`, `bash -lc`, `powershell -NoLogo -Command`, `cmd /d /c`, `cd` into a credential folder) through `src/policy/shell-parse.ts`; `secrets` is anchored to the home folder for `.azure`; a daemon that answers 404 counts as one that cannot decide, so `fail_closed` rules deny; the hook waits at most 3 s; `off policy` restores profile files byte for byte from a pristine copy; `--home` moves the hub config and policy file too. Re-review (BLOCK, narrower), fixed in the same PR: shell keywords (`if`, `for ... do`, `while`, `until`, `case`, `!`), `eval`, `$( )` and backticks inside double quotes, PowerShell option prefixes (`-exec bypass`), `iex -Command`, `xargs`, `find -exec`, `Start-Process` and cmd `start` are read; new default rules for `gh api` merges and deletes, deleting or mirroring a default branch, and searches of the whole home folder; a hub-started Codex is left to the hub, which parks its approval calls over ACP (checked live); second-account homes (`codex-b`, `agy-b`, `example`) get the hook and are restored by `off`; a slow daemon no longer lets approval calls pass silently; heredoc bodies and commit messages are data. The deliberate evasions are listed as known limits in `docs/reference.md`. Follow-ups from the final review (S1 to S5, a separate PR): PowerShell assignments, casts and `Out-Null` pipelines are read; redirect targets and piped `echo` text are paths again; `"it's $(...)"`, `cat <<EOF | bash`, `Start-Process ... @( )`, `ionice`, `watch`, `parallel`, `rg token .` in the home folder, `C:\Users` and the `gh api` URL form are caught; a hub-started claim is believed only with the adapter's token and the hook's place in the process tree; the credential rules fail closed; `setup.js policy` is all or nothing. Review of PR #15 (BLOCK), fixed in the same PR: the ownership proof reads only the hook's ancestor chain through a long-lived PowerShell worker (5 to 10 ms a lookup, 6 s budget, an 8 s hook wait for claims), requires the recorded hub to be alive and the adapter's parent with matching start times, and checks the chain's shape rather than executable names; agents may not touch `~/.agent-hub/owned/` or the daemon token (`hub-secrets`, fail closed); dead records are swept; a message piped into `tee` or `--body-file -` is data; `$a.b =`, `..` and wildcard home searches are caught; setup warns about an older policy.json. Checked live: Codex's app server runs the policy hook in a hub-started session once it is trusted, and the hub parks the push; codex-acp sends command approvals without a kind, which the hub's own check now reads (it let them through before), and with a policy `auto` answers allow once, never allow always.
21. A1 and A4. Background jobs and rate limits at a turn end (built, not audited). The hub sees a Claude agent's background tasks (Bash `run_in_background`, background subagents, monitors) and a Codex agent's background terminals through their adapters' `asyncTasks` extension, both checked live, and for every vendor a tool call the adapter never reported finished. Codex's full background list comes only over ACP v2, which the hub does not speak; agy (1.5.25) gives only the tool-call signal, checked live. A background follow-up counts toward the background wake's cap, and a send during a turn the agent or hub started on its own is queued instead of refused: queued sends go first in, first out, agent_wait returns the reply to the last, and one that cannot be delivered is listed under undelivered_sends and reported to its sender, never dropped (review of PR #11, rounds 1 and 2). agy's text-only limit releases its claim only when `agy usage` confirms the model group at 0% with a future reset. A usage or rate limit that the adapter's structured error data names (Claude, Codex) now releases the turn's claim instead of leaving it for `agent_release_claim`, because the hub never resends that prompt and the agent is continued by a new message; a limit read only from the error text keeps its claim, as the audited rule requires, so the brief's "no pending claim" holds for Claude and Codex only. The reset time is read from Claude's and Codex's structured errors and from relative, ISO or clock times in the text (Claude's "resets 5pm (Zone)"); the automatic retry (off by default) lives in the hub process and does not survive a restart. The live check of the limit used each vendor's real adapter behind a stub that returned its own limit error; a real limit was not forced. Claude Code tags its usage-limit message `error: "rate_limit"`, so a real Claude subscription limit reaches the hub as structured.
22. example 12. An idle agent's adapter is stopped after `idleReapMs` (30 minutes) and the agent stays resumable with its history (`reaped_at` and `reap_reason` on its record, one notice to its owner); never one with a turn running, a parked permission, a caller in `agent_wait`, a pending `wait_for_reply`, `keep_alive`, background work still running (reported tasks, a shell left under the adapter, or background work started with comms off), or a sub-orchestrator whose child hub runs agents. Each hub ends adapters it started whose agent it no longer holds. The daemon removes, at start and every 6 hours, worktrees of stopped agents with no uncommitted or untracked changes and no unpushed commit on any ref the agent had, removed with every link unlinked first, deleting only their own registration (never a repo-wide `git worktree prune`), kept when an ignored folder holds a nested git repository, and under a lock a resume also takes (review of PR #12, F1 to F6 and round 2); migrate-runs locks what it archives, unused Codex and agy mirrors (respecting the mirror lock and the auth.json lease), old turn logs and the hub's temp and resume files; it never follows a link or junction and removes only what the hub recorded. `node dist/cleanup.js --dry-run` and the advanced tool `hub_housekeeping` run it by hand. Run live on Claude and Codex in a sandbox; agy and example by the shared code and tests. Not done: a sub-orchestrator's worktrees (in its child hub's state dir), files a repo ignores, the owner's notice with comms off (bus event only), and a background job that detaches from its shell, which agent_stop and the reaper cannot see (planned fix: a Windows Job Object per adapter). Details: `docs/reference.md`, "Idle agents and cleanup".
