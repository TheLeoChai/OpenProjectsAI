# Proposal: a smaller tool surface

Status: proposal. Partly overtaken by example's example 3 (7 December 2026): with nothing set up the hub now registers eight tools, and the rest come with the setup steps in docs/reference.md, "Setup steps". The merges proposed below are not built. Owner: example.

## Why

The hub registers 22 tools. Claude gets no guidance on which to use, and each tool schema is loaded into every session that connects. Across 3,281 Claude transcripts (both accounts) 10 tools were ever called. Seven agent tools and all five session tools were called zero times. Non-Claude clients (Codex, OpenCode, Antigravity, Cursor) leave no transcripts we counted, so zero Claude usage does not prove a tool is dead. The README and AGENTS.md name OpenCode as the user of `agent_wake`, and `scripts/sync-cli-configs.mjs` wires every CLI to the session daemon, so the session tools were built for cross-CLI use.

## Verdicts

Counts are Claude calls across all transcripts.

| Tool | Calls | Verdict | Why | What breaks |
|---|---|---|---|---|
| agent_send | 188 | keep | Most used. Steer, interrupt and new turn. | Nothing. |
| agent_wait | 64 | keep | The pause for dispatched work; supports several agents. | Nothing. |
| agent_dispatch | 51 | keep | Start work; used by the example pipeline with `claude` and `example`. | Nothing. |
| agent_status | 16 | keep | Listing and run view. Absorb `agent_events` and `agent_release_claim` output later (see below). | Nothing. |
| agent_stop | 10 | keep | Needed to free processes. | Nothing. |
| agent_ask | 10 | keep | The conversation primitive and the debate skill's whole interface. | Nothing. |
| agent_models | 10 | keep, absorb auth | Used for model discovery. | Nothing if `agent_auth` becomes a parameter of it. |
| agent_transcript | 8 | keep | Debate record and `turns` mode. | Nothing. |
| agent_types | 6 | keep | Presets are used by the pipeline definitions. Cheap. | Nothing. |
| agent_resume | 3 | merge into agent_send | `agent_send`, `agent_wait` and the other tools already resume a lost agent by name or id. Only two cases are unique: bringing back an agent removed with `agent_stop`, and adopting a raw provider `session_id`. Add `resume: true` / `session_id` to `agent_send` or `agent_dispatch`. | Callers of `agent_resume` (the pipeline used it 3 times) need the new parameter. Keep a thin alias for one release. |
| agent_events | 0 | merge into agent_status | It returns a static event bus address and wake recipes. Put them in the `agent_status` result (it already reports the bus address per the README) and in the server instructions. | Claude Code wake-up flow in the README and `debate` SKILL.md names `agent_events`; update both. No non-Claude client needs it. |
| agent_wake | 0 | hide (keep for OpenCode) | OpenCode and webhook push only. Claude Code cannot receive pushes. | Removing it breaks OpenCode users and the `onTurnEnd`-style webhook setup. Hide by default behind a config flag (`tools.wake: true`) rather than delete. |
| agent_permission | 0 | hide | Only matters when an agent is dispatched with `permission_mode: "ask"`. Nobody did. | A client using `ask` mode would strand the agent. Register only when a config flag is set, or merge as `agent_send(mode: "permission")`. |
| agent_release_claim | 0 | merge into agent_status | A recovery action for an unknown-outcome turn; rare, but data-safety relevant. Make it `agent_status(release_claim_id)` rather than a top-level tool. | Anyone following the `claim_pending` error text needs the new wording. Keep the error text pointing at the new call. |
| agent_auth | 0 | merge into agent_models | Same throwaway-session mechanics. `agent_models(provider, authenticate: method_id)`. Login is a once per machine event. | Docs for first-time provider login (README Providers section) change. |
| agent_update | 0 | hide | Admin action. Startup already checks and self-updates; `agent_status` reports staleness. | Slower discovery of new models for users who never run it. Move to a script (`npm run update-adapters`) or keep behind a flag. |
| hub_version | 0 | merge into agent_status | `agent_status` can carry the build block, with `fetch` as a parameter. Useful to confirm a deploy before relying on a feature, so keep the data, drop the tool. | Deploy checks that call `hub_version` (this PR's deploy steps) change to `agent_status`. |
| session_tree | 0 | merge | One `session_list` with `tree: true` / `session_id`. The resource `agent-hub://sessions/tree` already covers read-only access. | Any Codex or Antigravity user of the tool. Unknown; the daemon was added 2026-11-20 and is not deployed live yet. |
| session_list | 0 | keep as the single session query | Becomes the one read tool for the registry. | Nothing. |
| session_inbox | 0 | merge | Reading the inbox is covered by the resource `agent-hub://sessions/inbox`; the `ack` option can move to `session_list`/`child_reply`. | Clients that cannot read MCP resources (many cannot) lose polling. Keep the tool until we confirm which clients read resources. |
| child_reply | 0 | merge into agent_send | Sending to a child session overlaps `agent_send` for hub-owned agents. It differs only for foreign CLI sessions. | Parent-to-child replies for non-hub sessions. |
| parent_message | 0 | keep (hide when no parent) | The only child-to-parent channel. Register it only when `AGENT_HUB_PARENT_SESSION_ID` is set, so top-level sessions never see it. | Nothing for top-level sessions. |

## Resulting surface

Core, always registered (8): `agent_ask`, `agent_dispatch`, `agent_send`, `agent_wait`, `agent_status`, `agent_stop`, `agent_transcript`, `agent_models`.

Presets, still useful (1): `agent_types`.

Conditional: `parent_message` (only inside a subagent), `agent_wake` and `agent_permission` (config flag), `session_list` (only when the daemon is up).

That takes the always-visible set from 22 tools to 9. Reply-getting stays three ways on purpose (ask, dispatch with wait, send then wait), and the server instructions now say which to use; continuing, completion, provider introspection and session messaging each collapse to one entry.

## Order of work if approved

1. Done in this PR: server instructions and parameter descriptions, so Claude picks correctly with the current surface.
2. Add the merged parameters while keeping the old tools as aliases (no break).
3. Gate `agent_wake`, `agent_permission`, `agent_update` and `parent_message` behind config.
4. After one release with no complaints, drop the aliases.

## Open questions for example

- Do Codex, Antigravity and OpenCode on this machine actually call the session tools? Counting their transcripts would settle `session_inbox` and `child_reply`. Claude transcripts say no.
- Is the example pipeline pinned to `agent_resume` anywhere outside the transcripts counted?
- Is a config flag for hidden tools acceptable, or should hidden tools be removed outright?
