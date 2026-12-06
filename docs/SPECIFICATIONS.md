# Specifications

These are example's specifications for mcp-agent-hub, in his words as the orchestrator collected them on 6 December 2026. Each one has a status and the evidence for it. Every "built" status below was checked against the code on main at 6f116bc.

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
| A6 | New features behind switches, off by default | Built and audited, with two deviations |
| B1 | Install through an AI session that lists every change | Built and audited (sandbox only) |
| B2 | Install sets auto compaction to 70% | Built and audited for Claude and Codex. agy has no setting |
| C1 | Only 1M+ context models | Not started |
| C2 | Switch between hub memory and CLI compaction | Not started |
| C3 | Context budget on a 1M model, compact at 70%, force at 80% | Not started. The 70% trigger exists through B2 |
| C4 | Custom compaction, fresh session seeded from memory | Designed, not built |
| D1 | Directives propagate to every worker and orchestrator | Not started |
| E1 | Risky actions escalate up to example | Not started |
| E2 | Azure read everywhere, dev changes with example's OK, prod never | Not started |
| E3 | Cloud MCP exposes named tools only | Built, not tested live for the hub's own remote tools. Azure: not started |
| F1 | Slash command moves a session to the cloud | Designed, not built |
| G1 | Simple mode for orchestrating only | Built, with one deviation |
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

Status: not started. Nothing in `src` checks a model's context window.

### C2

A switch chooses the hub memory system or the CLI's default compaction.

Status: not started. No such switch exists in `src/config.ts`.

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

Status: not started. The hub can park an agent's tool request and let its caller answer it (`permission_mode: "ask"`, `agent_permission`), one level only. Nothing classifies actions as risky or passes a request up the chain.

### E2

Azure: read access to all resources. Dev instances: orchestrators may change things only with example's example. Prod: never any change access.

Status: not started.

### E3

A cloud MCP server exposes named tools only, never a terminal. The existing MCP db is the baseline; Azure is added with access control (for example only reading logs).

Status: the hub's own remote MCP endpoint is built, not tested live. Azure tools: not started.

Evidence: `src/remote/mcp-http.ts:177` to `:300` registers five named tools (`session_whoami`, `parent_message`, `parent_inbox`, `agent_send`, `agent_status`), each only when the caller's token allows it, and nothing that runs a command. Access control, audit log and kill switch: `src/remote/callers.ts`, `src/remote/audit.ts`, `src/remote/kill.ts`. It needs a public URL; the Cloudflare Tunnel in `docs/cloudflare-setup.md` has not been run end to end. The MCP db server is a separate project kept outside this repository.

## F. Host and cloud handoff

### F1

If someone wants to turn the host machine off, a slash command migrates the session (for example the manager) to a cloud session, with its context and transcript. Claude first; GPT and Gemini later. Plan for example's restarts and Windows updates, and for people who do not keep a laptop on.

Status: designed, not built. Design: [docs/design/host-handoff.md](design/host-handoff.md), copied from PR #41 in the work repository. It proposes `/hub-restart` for planned restarts and `/hub-cloud` with a small always on relay for a host that stays off. Its open questions wait for example.

## G. Usability

### G1

A simple mode for users who only want to orchestrate other agents.

Status: built, with one deviation. Simple mode is the hub with both switches off, described in Part 1 of the README (PR #55). Local `agent_dispatch` and `agent_ask` run live on all three providers.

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

Status: followed. Open decisions are kept in the orchestrator state and in PR bodies.

## Compliance

Checked on main at 6f116bc for every built spec. Deviations found:

1. A6. The hub updates itself at startup by default. When it runs from a git checkout of `main` (`src/self-update.ts:432`), `src/self-update.ts:557` to `:563` enable the startup update unless `AGENT_HUB_SELF_UPDATE=0` or `selfUpdate: false` is set in the config file. A restart of a live hub that runs from such a checkout would pull and rebuild without example's OK.
2. A6. Hub started Claude workers load only the hub's MCP servers (`src/agent-run.ts:87`, `strictMcpConfig: true`, and `--strict-mcp-config` in `src/channels/claude-channel.ts:397`). This came in with PR #40 and is not behind a switch.
3. A1. Waking a CLI's own terminal session, resuming by vendor command and cloud sessions need code per provider (`src/channels/`, `src/cloud/`). Only hub started sessions work with no code for a new ACP provider.
4. A1 and A4. The agy terminal wake through its Stop hook is UNVERIFIED, and the main Claude account's inbox socket wake is covered by tests only.
5. A1 and A3. Codex Cloud is not tested live, and cannot take follow up messages. The agy cloud reply poller is Windows only.
6. B2. agy gets no compaction setting, because agy documents none (`docs/install/cli-settings.md`, Antigravity section).
7. B2. On Claude models with a native 1M window, the override makes the window 1M, so 70% means about 700K tokens. Claude's own default compacts near 400K, so on those models the install delays compaction (`docs/install/cli-settings.md`, caveat 1).
8. B2. Codex takes an absolute token count. The 70% value is tied to the model in `config.toml` at install time and is stale after a model change until the script runs again.
9. B1. The installer was audited in a sandbox only. No audit installed into a real profile.
10. G1. Simple mode still registers 22 tools. Only `agent_notify` is hidden when the switch is off (`src/hub.ts:1070`). [PROPOSAL-tool-surface.md](../PROPOSAL-tool-surface.md) at the repository root suggests about 9.
11. A3. PR #54 (Codex reply poller) and PR #53 (agy User-Agent refresh) came after the last audit round.
