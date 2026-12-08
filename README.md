# mcp-agent-hub

[![CI](https://github.com/examplemcp-agent-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/examplemcp-agent-hub/actions/workflows/ci.yml)

mcp-agent-hub is an MCP server. It lets the AI coding CLI you already use (Claude Code, Codex or Antigravity `agy`) start other AI agents, give them work, and collect their answers. The agents can run on Codex, Claude, Antigravity (Gemini), Cursor, Gemini or any agent that speaks the Agent Client Protocol (ACP). Each agent keeps its own login and runs as its own process. The hub keeps the transcripts and state.

This README is in layers. Read the first part to orchestrate other agents. Stop there if that is all you need. The later parts add agents that message each other, then cloud sessions.

If you prefer to learn by doing, follow the guides in [docs/learn](docs/learn):

1. [Your first agent](docs/learn/01-first-agent.md), about 5 minutes.
2. [Two agents talking](docs/learn/02-two-agents-talking.md).
3. [A cloud session](docs/learn/03-cloud-session.md).
4. [Troubleshooting](docs/learn/04-troubleshooting.md).

[How it works](docs/learn/how-it-works.md) has one diagram of the pieces.

## What is finished and what is not

example's specifications, A1 to H3, are in [docs/SPECIFICATIONS.md](docs/SPECIFICATIONS.md), each in his words with its status and evidence. This section is the short version, for anyone who wants to help.

A full implementation means the code exists and an independent audit ran it against the real service and passed it.

### Full implementation

- Local agents on Claude, Codex and Antigravity (agy): start, follow up, wait, stop (`agent_dispatch`, `agent_ask`, `agent_send`, `agent_wait`, `agent_stop`).
- Agents the hub started, on all three: waking an idle agent, messages by name between agents, notices of turn end, done, failed and waiting for input, delivery to a stopped agent (A2, A4).
- Cloud sessions for Claude and agy: start, reply without a tunnel, follow-up messages (A3). The agy reply poller runs on Windows only. Its User-Agent refresh after a 403 (PR #53) has not been audited yet.
- Install through an AI session that shows every change and sets auto compaction to 70% for Claude and Codex (B1, B2). Audited in a sandbox home.

### Built for example's rulings of 7 December 2026, not yet audited

- Setup steps instead of switches (example's example 3). With nothing set up the hub has eight simple tools. `node dist/setup.js comms`, `cloud` and `advanced` record a step in the hub's config file, with a `setupStamp` that says `setup.js` wrote it, and bring in the rest of the tools; `agent_status` and the doctor say what is not set up and how. The top hub ignores a step the file turns on without a matching stamp, so a config written by hand or by an older `setup.js` stops working after an upgrade until you run `node dist/setup.js accept` once (see [After upgrading](#after-upgrading-from-a-config-without-a-setup-stamp)). The environment variables still work as overrides. Covered by tests, not yet audited live (G1, A6).
- Hub-started workers get the profile's own MCP servers, without a second agent-hub, on Claude, Codex and agy (example's example 2). Run live for Claude on example. Codex and agy: the mechanism was checked live with each CLI, the worker path is covered by tests.
- Idle agents are stopped and old files removed (example's example of 7 December 2026, "automatically closing stale agents so they dont take up RAM" and "reliably delete old WTs and files that are no longer used"). The hub stops an agent's process after 30 minutes with no turn (`idleReapMs`); the agent keeps its history, `agent_status` shows it as `reaped` with the reason, its owner gets one notice, and `agent_send` or `agent_resume` brings it back. Never stopped: a turn running, a parked permission, a caller in `agent_wait`, a pending `wait_for_reply`, `keep_alive`, background work still running (a task it reported, a shell left under its adapter, or background work started with comms off, whose end the hub cannot see), or a sub-orchestrator whose child hub still runs agents. Every ten minutes the hub also ends adapters it started whose agent it no longer holds. The session daemon runs a file cleanup at start and every 6 hours (`cleanupIntervalMs`): worktrees of stopped agents with no uncommitted or untracked changes and no commit missing from a remote on any ref the agent had (its branch, HEAD, HEAD's reflog, branches it checked out), removed with every symlink and junction unlinked first so nothing outside is touched, unused Codex and agy profile mirrors, old turn logs, temp and resume files; anything else is listed and kept. By hand: `node dist/cleanup.js --dry-run` or the advanced tool `hub_housekeeping`. Shared code for every provider; run live on Claude and Codex in a sandbox (an idle agent of each reaped, then a message resumed it with its history; a dirty worktree kept and a clean one removed). Not audited.
- Background work left running at a turn end. When a worker ends its turn while a background job it started is still running, `agent_wait`, `agent_status` and the done notice carry `warning: "background_jobs_running"` with the jobs, so the orchestrator knows the reply is not the result. `backgroundJobsFollowUp` (off by default) makes the hub send one follow-up turn asking the agent to wait for the jobs in the foreground and report. Claude's and Codex's adapters report their background tasks to the hub; for every vendor, a tool call never reported finished is seen too. A follow-up counts toward the same cap as the background wake, so the two cannot loop. A message sent while the agent is in a turn nobody asked for (Claude's own turn after its job ends) is queued instead of refused as busy; queued messages go in order, one turn each, `agent_wait` returns the reply to the last one, and one that cannot be sent is listed under `undelivered_sends` and its sender is sent a failed notice. Checked live on Claude, Codex and agy; what each vendor can and cannot show is in the [reference](docs/reference.md#background-work-left-running-at-a-turn-end).
- Resume after a rate limit. A usage cap or rate limit leaves the agent `rate_limited` on the same session, with the reset time when the vendor gives one. When the adapter's structured error says it was a limit (Claude and Codex do), no claim is left pending, so `agent_send` or `agent_resume` on the same name continues it after the reset, also after a hub restart; a limit read only from the error text keeps its claim, as before. Watchers get a notice with the reset time. `rateLimitRetry` (off by default) retries it by itself after the reset. Reset times are read from structured fields and from Claude's "resets 5pm (Zone)" style text. Checked live with real Claude, Codex and agy sessions behind a stub that returns each vendor's own limit error (agy: text only); a real limit was not forced.
- The tool-call policy, step 0 of [the next-phase design](docs/design/next-phase.md) (the shared piece of example's rulings 7, 8 and 9). `node dist/setup.js policy` writes `~/.agent-hub/policy.json` (ordered rules that classify a tool call as allow, needs supervisor, needs human or refuse), installs a PreToolUse policy hook in every Claude profile, Codex and agy that asks the daemon's new `POST /v1/hooks/decide`, and puts hub-started agents in `auto` into their asking mode so the policy sees their calls. The rules read the spellings agents produce (`git -C`, `git.exe`, env prefixes, `bash -lc`, `powershell -NoLogo -Command`, `cmd /d /c` and the like), and `setup.js off policy` puts every profile file back byte for byte. Covered by tests, and run live on sandbox profiles (all three CLIs at first; Claude and Codex again after the review fixes). Reviewed twice (BLOCK both times, the second on a narrower basis); every finding of both reviews is fixed, the second round not yet re-reviewed. Not built yet: the approvals store and page that will take the calls the policy parks (R8), directives and the enforcer (R7), the Azure gate (R9). Until then a call that needs approval is the CLI's own prompt in a hand-started Claude or agy session, refused in a hand-started Codex session (Codex hooks cannot ask), and parked for `agent_permission` in a hub-started one (checked live for a hub-started Codex). Deliberate evasions of the shell reader (`g\it push`, globs, a script piped to a shell) are known limits, listed in the reference.
- The 1M context window rule (example's example 4): with hub memory on, an agent whose model has under 1M tokens is refused; otherwise the hub warns once. Windows come from Claude's model ids and Codex's own model cache; anything else is UNKNOWN and only warned about. Covered by tests (C1).

### Not finished, and how to help

Each item says what is missing and where the code would go. Items marked "needs a decision" wait for a product choice from example; please open an issue before writing code for them.

| Item | State | How to help |
|---|---|---|
| Codex Cloud start and reply (A3) | Built, not tested live. example has decided to skip the live Codex test for now. | Code: `src/cloud/codex-cloud.ts`, `src/cloud/poller.ts`. Missing: one run against a real Codex Cloud environment. If you have one, follow [guide 3](docs/learn/03-cloud-session.md) with `--provider codex` and report what happened in an issue. |
| Codex Cloud follow-up messages (A3) | Not supported by the Codex CLI. `codex cloud` has no command that sends a message to an existing task, so the hub declines with one notice. | Nothing to build in the hub until Codex adds such a command. Then it goes beside the decline in `src/cloud/codex-cloud.ts`. |
| agy cloud reply on Linux and macOS (A3) | Windows only. agy's token is read from the Windows Credential Manager. | Code: `readAgyToken` in `src/cloud/agy-remote-api.ts`. Missing: where agy keeps its token on other systems. |
| Waking a CLI's own terminal session (A4) | Partly. Claude on the main account is tested with fakes only; agy's Stop hook is checked against a stub only. | Code: `src/channels/claude-socket.ts`, `hooks/antigravity/stop.mjs`, `src/channels/antigravity.ts`. Missing: a live run with the hooks installed (`node scripts/sync-cli-configs.mjs --claude-hooks --hooks --apply`), reported in an issue. |
| Cursor, Gemini and OpenCode in agent messaging (A1) | Work as hub-started agents only. They have no channel, so a session the hub did not start cannot be woken or resumed. | Add a file in `src/channels/` modelled on `codex.ts` and register it in `src/channels/index.ts`. The contract is [docs/design/comms-contract.md](docs/design/comms-contract.md). |
| agy auto compaction (B2) | No setting exists in agy, so the install changes nothing. | Depends on the memory work below. |
| Installer on real profiles (B1) | Audited in a sandbox only. | Run the dry run in [docs/install/INSTALL-PROMPT.md](docs/install/INSTALL-PROMPT.md) on your machine and report anything wrong. Code: `scripts/sync-cli-configs.mjs`. |
| Remote MCP endpoint and tunnel (E3) | Built, not tested live. Five named tools, no terminal. | Code: `src/remote/`. Missing: an end to end run through the Cloudflare Tunnel in [docs/cloudflare-setup.md](docs/cloudflare-setup.md). |
| Memory system and context budget (C2 to C4) | example decided on 7 December 2026: the default stays each CLI's own compaction, hub memory is opt-in, and the hub's compaction must beat each CLI's own on a benchmark before it is used. C4 designed, not built; C2 and C3 not started. The 1M window check (C1) is built. | Design: [docs/design/long-memory-agents.md](docs/design/long-memory-agents.md). The opt-in is `memory` in `src/config.ts`; the window check is `src/model-window.ts`. |
| Directives to every agent (D1) | Designed ([next-phase.md](docs/design/next-phase.md), R7), not built. The hook pack it needs is built (step 0). | Next: step 2 of the design's build order, the `directives` table and the context hooks. |
| Approvals up the chain to example (E1) | Designed (R8). Step 0 is built: the policy that classifies calls and the hook that asks the daemon. The approvals store, chain and page are not. | Next: step 1 of the design's build order, in `src/approvals/`. Today a parked request goes up one level only. |
| Azure access (E2, E3) | Designed (R9), not built. Needs step 0 (built) and the approvals store. | Next: step 4 of the design's build order, `src/azure-gate/`. |
| Moving a session to the cloud when the host goes off (F1) | Designed, not built. Needs a decision. | Design: [docs/design/host-handoff.md](docs/design/host-handoff.md), with its open questions in section 10. `/hub-restart` comes first. |
| Model windows for agy, Gemini and Cursor (C1) | UNKNOWN: these CLIs publish no context window the hub can read, so their agents are warned about, never refused. | `src/model-window.ts`. Missing: a source for each CLI's windows. |
| agy worker resumed by its vendor command (A1, example 2) | A stopped agy agent resumed with `agy --conversation <id>` loads the profile's agent-hub, because the top-level `agy` has no `--gemini-dir`. | `src/channels/antigravity.ts`. Missing: an agy flag or env var for its config folder outside `agy acp`. |
| Idle reaper and cleanup, what it does not do (example of 7 December 2026) | The reaper runs inside each hub, on the agents that hub holds; an agent of a hub that has exited is already without a process. With comms off the owner's notice is the `agent_reaped` event on the bus only, not a message, and a Claude agent that started background work then is kept until `agent_stop`, because the hub cannot see that work end. The hub's own transcript of a reaped agent starts again at the resume (the provider keeps the conversation). Files a repo ignores (`node_modules`, `.env`) do not count as changes in a worktree, as in git's own rule; a link among them is unlinked, never followed. The cleanup covers the daemon's state dir; a sub-orchestrator's worktrees live in its child hub's state dir and are left to `agent_stop`. A background job that detaches from its shell (`start`, `Start-Process`, `nohup … &`) is invisible to `agent_stop` and to the reaper's process check, so it can run on after its agent stops; the planned fix is a Windows Job Object per adapter (see Limits in the reference). agy and example are covered by the shared code and tests, not by the live run. | Code: `src/housekeeping.ts`, `src/safe-remove.ts`, `releaseWorktree` in `src/worktree.ts`, `reapIdle` in `src/registry.ts`, `sweepStale` in `src/adapter-owners.ts`. `scripts/migrate-runs.mjs` now only archives. |
| Background jobs on agy, and Codex's full list | agy gets the "tool call never finished" signal only (checked live: a background `ping` was reported); a process its command detached and reported finished is not seen. Codex's background terminals are seen, but its full background list (background subagents included) comes only over ACP v2, which the hub does not speak. | `src/agent-run.ts` (`backgroundJobsLeftBy`). Missing: reading codex-acp's `state_update.background` once the hub speaks ACP v2. |
| Rate limits on vendors without a structured error | agy's text-only limit is released only when `agy usage` shows the agent's model group at 0% with a reset ahead. A limit read only from the error text of any other vendor keeps its claim, so it still needs `agent_release_claim` before the same agent continues, and gets no automatic retry. A clock time is read in the zone the text names, else this machine's zone. The automatic retry does not survive a hub restart. | `rateLimitResetAt` in `src/provider-errors.ts`; the retry is in `src/agent-run.ts`. |
| Learning material (G2) | Built, not tried by a new user. | Follow the guides in [docs/learn](docs/learn) and open an issue where you got stuck. |

## Part 1. Simple mode: orchestrate other agents

Simple mode is the hub as installed, with nothing set up: eight tools. The other parts of this README each start with the setup step they need. `agent_status()` lists the steps and the command for each.

### Install

You need:

- **Node.js 22+** on Windows, Linux or macOS. CI runs the tests on all three with Node 22 and 24.
- git, and an account with at least one provider.

Install through an AI session. Open Claude Code, Codex or `agy` and paste the prompt in [docs/install/INSTALL-PROMPT.md](docs/install/INSTALL-PROMPT.md). The AI clones and builds the hub. It shows you every config change, asks you once, backs up each file, applies the changes and tells you how to undo them. The changes are listed per CLI in [docs/install/cli-settings.md](docs/install/cli-settings.md).

Without an AI, run the same script yourself:

```bash
git clone https://github.com/examplemcp-agent-hub.git
cd mcp-agent-hub
npm install
npm run build
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact            # dry run: every change, with its diff
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact --apply    # apply, with a backup of each file
node scripts/sync-cli-configs.mjs --undo --apply                              # undo the last applying run
```

To register one CLI by hand, point it at the absolute path of `dist/index.js`. For Claude Code: `claude mcp add agent-hub --scope user -- node /absolute/path/to/mcp-agent-hub/dist/index.js`. Antigravity and OpenCode are in the [reference](docs/reference.md#connecting-it-to-antigravity).

Log in to the provider you want the agents to use, the same way you use its own CLI. The default provider is Codex, so `codex login`. Then restart your CLI and call `agent_status()`. It lists the providers the hub knows.

### The four tools you need

| Tool | What it does |
|---|---|
| `agent_dispatch` | Starts an agent on a prompt and returns at once. Give it a `name` so you can refer to it later. |
| `agent_wait` | Waits until the agent finishes its turn and returns the reply. Pass `agent_ids` to wait on several. |
| `agent_status` | Lists agents and their state (`starting`, `idle`, `running`, `awaiting_permission`, `rate_limited`, `completed`, `failed`, `stopped`). A turn that ended with the agent's background work still running is marked `background_jobs_running`. |
| `agent_stop` | Stops an agent. Each agent holds a live process, so stop it when you are done. |

You do not call these tools by hand. You ask your CLI in plain words and it calls them. Copy one of these prompts into your CLI.

Claude Code:

```
Use agent-hub to dispatch a codex agent named "reviewer" with tools "read-only".
Ask it to read README.md and list three things a new user would find confusing.
Wait for its reply with agent_wait, show me the reply, then stop it with agent_stop.
```

Codex:

```
Use the agent-hub MCP tools. Call agent_dispatch with provider "claude", name "reviewer",
tools "read-only", and the prompt "Read README.md and list three things a new user would
find confusing." Then call agent_wait on "reviewer", show me the reply, and call agent_stop.
```

Antigravity (`agy`):

```
Use the agent-hub tools. Dispatch an agent with agent_dispatch: provider "codex",
name "reviewer", tools "read-only", prompt "Read README.md and list three things a new
user would find confusing." Wait for it with agent_wait, show me the reply, then call
agent_stop on "reviewer".
```

Use any provider you are logged in to: `codex`, `claude`, `antigravity`, `cursor`, `gemini`, or one you added to the config.

### A few more tools that help early

- `agent_ask` is one call per exchange, for a quick second opinion. Reuse the same `agent` name to continue the conversation. Tools are off by default, so paste what it needs into the message.
- `agent_send(agent_id, message)` follows up on an agent you started. `mode: "turn"` starts a new turn once it is idle. `steer` redirects a running turn.
- `agent_transcript` shows what an agent said.
- `isolation: "worktree"` on `agent_dispatch` gives the agent its own git worktree, so parallel builders do not edit the same files.
- `agent_models` lists a provider's models and reasoning levels.

The hub also gives its own short guide to your CLI when it connects (MCP server instructions), so your CLI already knows which tool fits which job.

## Part 2. Agents talking to each other

This part needs comms set up. From the hub's checkout run `node dist/setup.js comms`, then restart your CLI. It records `"comms": true` in `~/.agent-hub/config.json`, with a `setupStamp` that says `setup.js` wrote it, and the hub and the daemon both read it. Writing `"comms": true` into the file by hand does not turn comms on. A daemon that was already running keeps the setting it started with, so stop it once. [Guide 2](docs/learn/02-two-agents-talking.md) has the steps. (`AGENT_HUB_COMMS=1` still works, as an override of the file.)

Once it is set up:

- `agent_send(to: "name", message: "...")` sends to any registered agent by name, whatever provider it runs on. `to` can also be `name@provider`, `name@provider:account` or `session:<id>`. An idle agent is woken. A running one gets the message when its turn ends. A stopped one is resumed by its own vendor (`claude --bg --resume`, `codex exec resume`, `agy --conversation <id>`) and its final reply comes back to you. The resume keeps the permissions the agent was dispatched with: under `auto` it gets the vendor's approve-without-asking flag (`agy --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`, Claude's `--permission-mode auto`); under `deny`, or `auto` with a `tools` allowlist, it gets no such flag and is held to what it was allowed (agy runs in plan mode, Claude in `dontAsk`, Codex in the read-only sandbox), and if the vendor will not run that mode the agent is not resumed and you are told; an `ask` agent is not resumed headlessly, and the message waits for `agent_resume` while its hub runs. A session you started by hand keeps its vendor's default; an agent the hub started before it recorded permissions resumes in the most restrictive mode, and you are told. An agent the hub started also resumes without the profile's own agent-hub server, as it ran live; for agy that includes an entry in the project's `.agents/mcp_config.json`. A live agy worker is held to your own agy deny rules for MCP calls, file reads and writes (edits included) and commands, in every permission mode, because the hub makes agy ask it first (agy itself does not apply them over ACP); `read_url`, `execute_url` and `unsandboxed` rules, file rules against what a shell command does, and agy's project and shared rule scopes are not enforced. An agy the hub does not launch itself (a wrapper command under another provider name, or a provider that sets its own `--gemini-dir`) still gets these refusals, but its workspace reads are not asked about, so `read_file` rules do not hold for them. A broken agy `settings.json` or `mcp_config.json` refuses the launch with a message naming the file. When a refusal happens in a turn, the reply says what was refused: as the whole reply when the agent ended its turn without an answer, or after whatever it had written. Limits: the entry's process may still start (the hub's own entry exits at once; a wrapper or another program does not), and a Codex project's `.codex/config.toml` is not checked. A resumed Claude background session is stopped once its turn is over and it is idle. When a resumed turn answers nothing, something in it was denied, it ran in another mode than asked, a Claude turn was not seen to end within 30 minutes, or the daemon stopped before the turn ended, you get one notice saying so. See [Resume permissions](docs/reference.md#resume-permissions). An unknown name is an error that lists the nearest names.
- `reply_to` answers a message by its `msg_id`.
- Notices tell you what another agent did. `agent_notify(agent: "name", events: [...])` subscribes you to its `turn_end`, `done`, `failed` or `waiting_for_input`, without sending it anything. `agent_send` takes `notify_on` (`turn_end`, `done`, `failure`) and defaults to failures only, because every notice costs the receiver a turn.
- Agents the hub started message each other with `peer_send`, which their uplink provides.
- Waking. Your own CLI session can be woken when a message arrives once its hooks are installed (`node scripts/sync-cli-configs.mjs --claude-hooks --hooks --apply`). Claude uses its inbox socket. A Codex TUI started with `codex --remote ws://...` is woken at once. A plain `codex` TUI and an `agy` terminal get the message at their next turn end, through their Stop hook.
- Waiting for an answer. A subagent can ask its parent with `parent_message(kind: "question", wait_for_reply: true)`. The parent answers with `child_reply`.
- Permissions. Dispatch with `permission_mode: "ask"` to park an agent's tool requests. `agent_status` shows them and `agent_permission` answers them; `agent_permission` comes with the advanced step (`node dist/setup.js advanced`). A parked request also sends a `waiting_for_input` notice to whoever watches that agent.

Loops between agents are limited. After 8 hops or 24 messages on one chain, or more than 6 messages a minute between one pair of sessions, sends are refused with an error. Delivery is at least once. Every copy of a message has the same `msg_id`, so skip an id you already handled.

The full tool list, the delivery ladder and the limits are in [Agents talking to each other](docs/reference.md#agents-talking-to-each-other) and [Delivery daemon](docs/reference.md#delivery-daemon-communication-contract-off-by-default).

## Part 3. Cloud sessions

This part needs cloud set up: `node dist/setup.js cloud` records `remoteMcp.enabled` and comms in the config file, with its `setupStamp`, and the daemon and `summon` read it. Stop a running daemon once, as for Part 2. (`AGENT_HUB_REMOTE=1` still works, as an override.)

Start a cloud session with:

```
node dist/cloud/cli.js summon --provider claude|codex|antigravity --task "..." --callback none
node dist/cloud/cli.js doctor
```

`--callback none` tells the lane not to call the hub back, which is what you want without a tunnel. The summon registers the lane with the daemon only when `AGENT_HUB_DAEMON_URL` and `AGENT_HUB_DAEMON_TOKEN` are set in its environment, and the reply poller reads only registered lanes. [Guide 3](docs/learn/03-cloud-session.md) has the steps. `doctor` lists what is still missing. Each provider has one precondition, checked before anything starts:

- Claude: the account must trust the folder. If it does not, the summon prints the one command to run.
- Codex Cloud: an environment id, created at https://chatgpt.com/codex/settings/environments and set as `cloud.codex.environment_id` in the config file, `AGENT_HUB_CODEX_CLOUD_ENV`, or `--env`.
- Antigravity Remote Agents: `agy` must be signed in. The summon checks with `agy usage`.

Replies come back without a tunnel. The daemon has a cloud reply poller that reads each cloud lane every 15 seconds (every 60 seconds after an hour of quiet). A finished turn reaches you as a notice with the reply in it. `AGENT_HUB_CLOUD_POLL=0` turns the poller off.

- Claude lanes are read from Anthropic's sessions API, the one `claude --teleport` uses. This API is undocumented and may change without notice.
- Antigravity lanes are read from agy's remote agent API at `aicode.googleapis.com`, on Windows only. This API is undocumented, was worked out from the agy binary and its traffic, and may change or be blocked without notice.
- Codex lanes are read with the documented `codex cloud list --json` and `codex cloud status`.

Follow-ups: `agent_send` to a Claude lane runs `claude -p <message> --cloud <id>`. `agent_send` to an Antigravity lane posts the message through the same agy API. `agent_send` to a Codex Cloud lane is declined at once with one notice, because `codex cloud` has no command that sends a message to an existing task. Summon a new lane instead.

A lane can also call the hub back through a token guarded MCP endpoint, and GitHub pull request events can reach the lane's parent on a signed webhook. Both need a public URL. The Cloudflare Tunnel for that is written up in [docs/cloudflare-setup.md](docs/cloudflare-setup.md) and has not been run end to end yet.

### What works per provider

"Live" means it was run against the real service. "Built" means it is covered by tests with fakes or stand-ins and has not been run live.

| | Claude | Antigravity (agy) | Codex |
|---|---|---|---|
| Local agent (`agent_dispatch`, `agent_ask`) | Live | Live | Live |
| Wake an idle session | Live on the example account (inbox socket). The main account is covered by tests only. | Hub-started agents: live. A conversation open in agy's own terminal: Stop hook checked against a stub only, so it is UNVERIFIED. | Live for hub-started agents and a TUI started with `--remote`. A plain `codex` TUI waits for its next turn. |
| Messaging by name (`agent_send(to)`, `peer_send`) | Built. Resume of a stopped session (`claude --bg --resume`) run live by hand. | Built. Resume with the reply relay run live. | Built. Wake and `codex exec resume` run live in an audit. |
| Notices (`agent_notify`, `notify_on`) | Built. For hub-started agents the hub reports turn ends itself, the same for every provider. | Built, same path | Built, same path |
| Cloud start (`summon`) | Live (second account `example`, provider `example`) | Live | Built, not tested live. Needs an environment id. example has decided to skip the live test for now. |
| Cloud reply (no tunnel) | Live, through the undocumented sessions API | Live on Windows, through the undocumented agy API | Built, not tested live. Needs an environment id. |
| Cloud follow-up (`agent_send` to the lane) | Live (`claude -p --cloud`) | Live (agy API) | Not supported by the Codex CLI. The hub declines with one notice. Summon a new lane. |

## Part 4. Reference

- [docs/reference.md](docs/reference.md): every tool and parameter, provider setup, the full settings table, scripts, tests, troubleshooting and known limits.
- [docs/learn](docs/learn): step by step guides and [how it works](docs/learn/how-it-works.md).
- [docs/install/cli-settings.md](docs/install/cli-settings.md): every config change the installer makes, per CLI.
- [docs/design/comms-contract.md](docs/design/comms-contract.md): the communication contract each provider implements.
- [docs/cloudflare-setup.md](docs/cloudflare-setup.md): exposing the hub to cloud agents through a Cloudflare Tunnel.
- [AGENTS.md](AGENTS.md): instructions for AI agents working on this repository or using the hub.
- [docs/design](docs/design) and [docs/cross-platform.md](docs/cross-platform.md): design notes and platform status.

### Providers and accounts

The hub stores no credentials. Each provider signs in the way its own CLI does.

| Provider | Key | Setup |
|---|---|---|
| OpenAI Codex (default) | `codex` | `codex login`, ChatGPT subscription or API key. Bundled with the install. |
| Claude | `claude` | `claude /login`, or `ANTHROPIC_API_KEY`. Bundled with the install. |
| Antigravity (Gemini 4 Argon) | `antigravity` | Install the `agy` CLI, then sign in or set `GEMINI_API_KEY`. |
| Cursor (Grok, Composer) | `cursor` | Install the Cursor CLI (`agent`), then `agent login`. |
| Google Gemini | `gemini` | Fetched on demand. Sign in with `gemini` or set `GEMINI_API_KEY`. |
| Any ACP agent | your key | Add it under `providers` in `~/.agent-hub/config.json`. |

A second account for the same vendor is one more provider entry, whose `env` names that account's home: `CLAUDE_CONFIG_DIR` for Claude (`example`), `CODEX_HOME` for Codex (`codex-b`), and `USERPROFILE` (Windows) or `HOME` for agy (`agy-b`, whose `.gemini` holds the account). Pass `provider: "example"` and so on. The worker starts, filters its MCP servers and resumes in that home. A `claude` provider with no `CLAUDE_CONFIG_DIR` runs on the profile of the CLI that started the hub (a second-account Claude Code passes its own on), and the agent is labelled and resumed with that account. `agent_auth` runs a provider's login flow from inside your CLI (advanced step).

### More features

Several of these come with the advanced step (`node dist/setup.js advanced`): `agent_types`, `agent_resume`, `agent_wake`, `agent_events`, `agent_permission`, `agent_release_claim`, `agent_auth`, `agent_update`, `hub_version` and `hub_housekeeping`. The session tools come with comms.

- `context` seeds a new agent with a brief, files, or another agent's history. `agent_type` starts an agent from a Markdown preset in `.agent-hub/agents/` or `.claude/agents/`.
- `orchestration: true` gives an agent the hub's own tools, so it can run workers of its own, one level deep.
- `tools` limits an agent to some kinds of tool call, such as `read-only`.
- `output_schema` returns a reply as validated JSON.
- `run_id` groups agents. After a restart, `agent_status(run_id: ...)` lists them with their last results and `agent_resume` reattaches one.
- Every finished turn is written to `~/.agent-hub/runs/`. `agent_wake` pushes finished turns to an orchestrator outside the hub, such as OpenCode or a URL.
- `session_tree`, `session_list` and `session_inbox` read the session daemon's registry. The daemon listens on `127.0.0.1:8786`, and `AGENT_HUB_DAEMON_PORT=0` turns it off.
- Idle agents are stopped after `idleReapMs` (30 minutes) and resumed by the next message; `hub_housekeeping(action: "keep_alive")` or `node dist/cleanup.js --keep-alive <agent>` exempts one. Old worktrees, mirrors and files are cleaned by the daemon; `node dist/cleanup.js --dry-run` shows what would go and why. See [Idle agents and cleanup](docs/reference.md#idle-agents-and-cleanup).
- A short method for useful debates ships as a Claude Code skill in `skills/debate`.

### Configuration and updates

Settings live in `~/.agent-hub/config.json`, and most have an `AGENT_HUB_*` environment variable. When the hub runs from a git checkout of `main`, it updates itself at startup and keeps the existing build if anything fails. `agent_status` (its `build` field) and `hub_version` report which build is running. `agent_update` installs newer provider adapters. The full list is in the [reference](docs/reference.md#configuration).

### After upgrading from a config without a setup stamp

Since PR #6 the top hub turns comms, cloud or the advanced tools on only when `setup.js` recorded the step, in a `setupStamp` beside it in `~/.agent-hub/config.json`. A config that turns a step on by hand, through the installer, or with a `setup.js` from before PR #6 has no stamp, so after self-update the hub starts with the eight simple tools only. It says so in its log, in `agent_status` under `setup.warning`, and in the doctor (`WARN setup`). To fix it, run from the hub's checkout:

```
node dist/setup.js accept
```

`accept` takes the steps the file turns on now and prints which ones it accepted, so look at the file first: a worker may have edited it. Or run `node dist/setup.js comms`, `cloud` or `advanced` for each step you want. Then restart your CLI. A step set through an environment variable in your CLI's MCP entry (`AGENT_HUB_COMMS=1` and the like) is not affected. Details: [Setup steps](docs/reference.md#setup-steps) in the reference.

### Roadmap

Everything here is planned and does not exist yet.

- Long-memory agent templates kept in a database, split when they grow too large.
- Automatic routing: the hub picks an existing agent or a template for a task.
- A nightly review that adds to a template only what clearly belongs there.
- Shared owner preferences given to every agent.
- Cloud lanes through a real tunnel: run the Cloudflare steps in [docs/cloudflare-setup.md](docs/cloudflare-setup.md) end to end, so a lane calls the hub from outside. Replies already come back without a tunnel (Part 3).
- Required registration of the hub in every CLI and account on a machine.

## License

MIT.
