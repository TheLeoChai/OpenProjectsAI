# Specifications

These are the design goals of mcp-agent-hub, each with a status and the code that backs it. Statuses were checked against the code on `main`. The README has the short version, for anyone who wants to help.

Status words:

- Built and audited: the code exists and an independent run against the real service passed it.
- Built, not tested live: the code exists and has tests with fakes or stand-ins, but nobody has run it against the real service.
- Designed, not built: a design document exists. There is no code.
- Not started: no code and no design.

## Summary

| Spec | Short name | Status |
|---|---|---|
| A1 | Works on the three big CLIs, new providers need little code | Built and audited, with gaps listed below |
| A2 | Communication first | Built and audited |
| A3 | Summon cloud sessions on all three CLIs | Built and audited for Claude and agy. Codex start and reply: built, not tested live. Codex follow-ups: not supported by the Codex CLI |
| A4 | Wake a waiting agent, agents talk, everyone notified | Built and audited for hub-started agents on all three. A CLI's own terminal session: partly |
| A5 | Several audit rounds before done | Followed |
| A6 | Complex features inactive until set up | Built: setup steps record what is on. Not audited |
| B1 | Install through an AI session that lists every change | Built and audited (sandbox only) |
| B2 | Install sets auto compaction to 70% | Built and audited for Claude and Codex. agy has no setting |
| C1 | Only 1M+ context models | Built: refuse under 1M with hub memory on, warn otherwise. Not audited |
| C2 | Choose between hub memory and CLI compaction | Decided: CLI compaction is the default, hub memory is opt-in. The opt-in exists; hub memory is not built |
| C3 | Context budget on a 1M model, compact at 70%, force at 80% | Not started. The 70% trigger exists through B2 |
| C4 | Custom compaction, fresh session seeded from memory | Designed, not built |
| D1 | Directives propagate to every worker and orchestrator | Not started |
| E1 | Risky actions escalate up a chain to a person | Partly built (the policy step). Not audited |
| E2 | Azure read everywhere, changes only with approval, prod never | Built, covered by tests. Not audited |
| E3 | Cloud MCP exposes named tools only | Built, not tested through the tunnel |
| F1 | Slash command moves a session to the cloud | Designed, not built |
| G1 | Simple mode for orchestrating only | Built: eight simple tools until a setup step. Not audited |
| G2 | Help people learn it | Built, not tested with a new user |

## A. Scope and principle

### A1

Any feature should work for the three big CLIs (agy, Claude Code, Codex) and for future ones. New providers should need little or no code.

Status: built and audited, with gaps.

- `src/providers/index.ts` lists the shipped providers: claude, codex, antigravity, gemini, cursor, opencode. `resolveProvider` picks a provider's descriptor. A new entry under `providers` in `~/.agent-hub/config.json` whose command speaks ACP gets the generic descriptor in `src/providers/acp.ts` with no new code. It can then be started, resumed, woken, steered, watched for turn ends and stopped, as long as the hub started it.
- A second account of a known vendor is one more config entry. An entry that sets `CLAUDE_CONFIG_DIR` is treated as Claude.

Gaps, where a feature does not work the same on all three:

- Code is still needed per provider for anything outside a hub-started session: waking a CLI's own terminal, resuming a stopped session by its vendor command, and cloud sessions. Those live in `src/channels/` (one file per provider) and `src/cloud/`. Cursor, Gemini and OpenCode have no channel.
- Codex Cloud cannot take a follow-up message, because `codex cloud` has no command for it. The hub declines with one notice.
- The agy cloud reply poller runs on Windows only.
- agy has no compaction setting (see B2).

### A2

Communication between every link comes first. Manager and orchestrator layers come later.

Status: built and audited. The delivery daemon and ladder (`src/delivery/ladder.ts`, `src/session-daemon.ts`, `src/comms.ts`) implement `docs/design/comms-contract.md`. Manager and orchestrator layers are not built (see C, D, E).

### A3

Actively summon cloud sessions for each of the three CLIs.

Status: built and audited for Claude and agy. Codex: built, not tested live.

- `src/cloud/claude-cloud.ts`, `src/cloud/antigravity-remote.ts` and `src/cloud/codex-cloud.ts`, started by `node dist/cloud/cli.js summon`.
- Replies without a tunnel: `src/cloud/poller.ts`, with `src/cloud/claude-sessions-api.ts` and `src/cloud/agy-remote-api.ts`. Follow-ups: `claude -p --cloud` and `src/cloud/agy-remote-send.ts`.
- Codex Cloud start and reply need an environment id and have tests only. The Codex CLI has no command to send a follow-up to a task, so the hub declines them with one notice.

### A4

An active way to wake an agent that is waiting for input or done. Agents can talk to each other and each gets notified.

Status: built and audited for agents the hub started, on all three. Partly built for a CLI's own terminal session.

- `agent_send(to)`, `peer_send`, `reply_to` and `agent_notify`, the delivery ladder in `src/delivery/ladder.ts` and the channels in `src/channels/`.
- A turn that ends with the agent's background work still running is marked `background_jobs_running`. A turn a usage or rate limit stopped leaves the agent `rate_limited` on the same session, resumable.
- A CLI's own session, not started by the hub: Claude with a second account is woken live through its inbox socket; the main account is covered by tests only. A Codex TUI started with `--remote` is woken at once; a plain `codex` TUI gets the message at its next turn end. An agy terminal relies on its Stop hook, checked against a stub only, so it is UNVERIFIED.

### A5

Several independent audit rounds before a feature counts as done.

Status: followed.

### A6

Complex features stay inactive until set up.

Status: built, not audited. The simple tools are always there. Comms, cloud, the advanced tools and the policy step appear once a setup step is recorded in `~/.agent-hub/config.json` (`node dist/setup.js comms|cloud|advanced|policy`, `src/setup.ts`, `src/setup-state.ts`). The steps write the keys the environment switches already read (`comms`, `remoteMcp.enabled`), and the top hub trusts a step only when `setup.js` recorded it in `setupStamp` (`src/setup-stamp.ts`). The hub updates itself at startup when it runs from a git checkout of `main`, unless `AGENT_HUB_SELF_UPDATE=0` or `selfUpdate: false` is set.

## B. Install

### B1

Installing the hub is done through an AI session. A page lists every settings change per CLI; the installing person only agrees; then the AI makes the config changes.

Status: built and audited, in a sandbox only. `docs/install/INSTALL-PROMPT.md` is the prompt to paste, `docs/install/cli-settings.md` lists every change per CLI, and `scripts/sync-cli-configs.mjs` does the work (dry run with diffs, a backup of each file, `--undo`). No audit installed into a real profile.

### B2

Install sets the auto compaction trigger to 70%.

Status: built and audited for Claude and Codex. agy has no setting to change. With `--compact`, which the install prompt always passes, `scripts/sync-cli-configs.mjs` sets `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` to `"70"` in every Claude profile and `model_auto_compact_token_limit` to 70% of the model's window in Codex's `config.toml`. For agy it reports `no_setting` and changes nothing. Tests are in `test/install-settings.test.mjs`.

## C. Memory and context

### C1

Support only 1M+ context models.

Status: built, covered by tests, not audited. `src/model-window.ts` and `spawnAgent` in `src/hub.ts`. With hub memory on (`"memory": true` in the config file or `AGENT_HUB_MEMORY=1`), `agent_dispatch`, `agent_ask` and `agent_resume` refuse an agent whose model has under 1M tokens. With hub memory off the hub warns once per provider and model.

### C2

A switch chooses the hub memory system or the CLI's default compaction.

Status: decided. The default is each CLI's own compaction, with the 70% trigger from B2 for Claude and Codex. The opt-in is `memory` in the config file or `AGENT_HUB_MEMORY=1` (`src/config.ts`); today it only switches on the 1M check of C1, because hub memory is not built. Documented in `docs/reference.md`, "Setup steps".

### C3

On a 1M model: 20% reserved for high level memory plus working memory, up to 50% for conversation, compaction near 70%, forced at 80% when the high level and mid level memories are updated.

Status: not started. The 70% trigger exists through B2 for Claude and Codex. Nothing reserves a budget, forces compaction at 80% or updates memory tiers.

### C4

Custom compaction that keeps a share of the conversation, adds to working memory automatically and can update high level goals. A fresh session seeded from memory tiers is the portable default, and the hub's compaction must beat each CLI's own on a benchmark before it is used.

Status: designed, not built. Design: `docs/design/long-memory-agents.md`.

## D. Directives

### D1

Decisions made by an orchestrator (project) or the global manager propagate to every worker and orchestrator, for example "hold all PRs for the next hour" or "always run checks before pushing PRs".

Status: designed in the next-phase design, not built. Its shared step 0 (policy, hook pack, asking mode) is built.

## E. Approvals and access

### E1

Risky actions (an Azure change, deleting a Linear comment, a GitHub force merge) escalate from worker to orchestrator to manager to a person for approval.

Status: partly built (step 0 of the next-phase design, not yet audited). These are guardrails, not a sandbox, and an unreadable call goes to the CLI's own permission prompt, never to allow. Actions are classified: the `policy` setup step writes `~/.agent-hub/policy.json`, whose default rules mark an admin merge, a force push to a default branch, a repository delete and a Linear delete as needs human, a PR merge and a push as needs supervisor, and credential reads as refused (`src/policy/evaluate.ts`). The approvals store, chain and page are not built.

### E2

Azure: read access to all resources. Changes only with approval, which can be standing for a named service or category. Prod: never any change access.

Status: built, covered by tests, not audited. The classifier `src/azure/classify.ts` sorts an `az` or `az devops` call into read, write, prod or refuse. The gate `src/azure/gate.ts` (stdio server `dist/azure/gate-server.js`, tool `az`) runs reads with the configured identity (the user's own login by default, or a dedicated login in its own `AZURE_CONFIG_DIR`), runs a write only under a standing approval or a one-time grant, and refuses prod with a `!` command the user can run in their own session. See "Azure gate" in `docs/reference.md`.

### E3

A cloud MCP server exposes named tools only, never a terminal.

Status: the hub's own remote MCP endpoint is built, not tested through the tunnel. The read-only mcp-db tools are offered to cloud lanes granted `db_read` (`src/remote/db-proxy.ts`), with every write and schema tool hidden, and Routines to a caller granted `routine_start` and `routine_list` (`src/cloud/routines.ts`). Azure is not offered remotely. `src/remote/mcp-http.ts` registers the named tools, each only when the caller's token allows it, and nothing that runs a command. Access control, audit log and kill switch: `src/remote/callers.ts`, `src/remote/audit.ts`, `src/remote/kill.ts`. It needs a public URL; the Cloudflare Tunnel setup is in `docs/cloudflare-setup.md`.

## F. Host and cloud handoff

### F1

If someone wants to turn the host machine off, a slash command migrates the session (for example the manager) to a cloud session, with its context and transcript. Claude first; GPT and Gemini later.

Status: designed, not built. The proposal has `/hub-restart` for planned restarts and `/hub-cloud` with a small always-on relay for a host that stays off.

## G. Usability

### G1

A simple mode for users who only want to orchestrate other agents.

Status: built, not audited. With nothing set up the hub registers eight tools: `agent_dispatch`, `agent_wait`, `agent_status`, `agent_stop`, `agent_ask`, `agent_send`, `agent_transcript`, `agent_models`. Every tool belongs to one tier in `src/setup-state.ts`, and the hub stops at startup if one does not (`src/hub.ts`).

### G2

Help people learn it.

Status: built, not tested with a new user. The README is in layers and `docs/learn` has four step by step guides and a diagram.

## Known limitations

1. Waking a CLI's own terminal session, resuming by vendor command and cloud sessions need code per provider (`src/channels/`, `src/cloud/`). Only hub-started sessions work with no code for a new ACP provider.
2. The agy terminal wake through its Stop hook is UNVERIFIED, and the main Claude account's inbox socket wake is covered by tests only.
3. Codex Cloud is not tested live and cannot take follow-up messages. The agy cloud reply poller is Windows only.
4. agy gets no compaction setting, because agy documents none (`docs/install/cli-settings.md`, Antigravity section).
5. On Claude models with a native 1M window, the 70% override means about 700K tokens, while Claude's own default compacts near 400K, so on those models the install delays compaction (`docs/install/cli-settings.md`, caveat 1).
6. Codex takes an absolute token count. The 70% value is tied to the model in `config.toml` at install time and is stale after a model change until the script runs again.
7. The installer was audited in a sandbox only.
8. Model windows for agy, Gemini, Cursor and Claude Code aliases are UNKNOWN: those agents are warned about and never refused, also with hub memory on. The Claude windows come from a table in `src/model-window.ts` and need updating when Anthropic ships a model.
9. A worker the hub starts runs as the user and can write the config file. Nested hubs take their steps from the parent through the environment, and the top hub trusts a step only when `setup.js` recorded it in `setupStamp`. A config with `comms`, `remoteMcp.enabled` or `advancedTools` turned on by hand needs `node dist/setup.js accept` once after an upgrade.
10. Idle agents are stopped after `idleReapMs` (30 minutes) and stay resumable with their history; old worktrees and files are cleaned up by the daemon (`src/housekeeping.ts`). Details and exclusions are in `docs/reference.md`, "Idle agents and cleanup".
