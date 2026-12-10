# Guide

The long form of the [README](../README.md): install, every layer, providers and settings.

The hub (`openprojects` on npm) is an MCP server. It lets the AI coding CLI you already use (Claude Code, Codex or Antigravity `agy`) start other AI agents, give them work, and collect their answers. The agents can run on Codex, Claude, Antigravity (Gemini), Cursor, Gemini or any agent that speaks the Agent Client Protocol (ACP). Each agent keeps its own login and runs as its own process. The hub keeps the transcripts and state.

This guide is in layers. Read the first part to orchestrate other agents. Stop there if that is all you need. The later parts add agents that message each other, then cloud sessions.

If you prefer to learn by doing, follow the guides in [learn](learn):

1. [Your first agent](learn/01-first-agent.md), about 5 minutes.
2. [Two agents talking](learn/02-two-agents-talking.md).
3. [A cloud session](learn/03-cloud-session.md).
4. [Troubleshooting](learn/04-troubleshooting.md).

[How it works](learn/how-it-works.md) has one diagram of the pieces.

## What is finished and what is not

The design goals, each with its status and evidence, are in [design/specifications.md](design/specifications.md). This section is the short version, for anyone who wants to help.

A full implementation means the code exists and an independent run against the real service passed it.

### Full implementation

- Local agents on Claude, Codex and Antigravity (agy): start, follow up, wait, stop (`agent_dispatch`, `agent_ask`, `agent_send`, `agent_wait`, `agent_stop`).
- Agents the hub started, on all three: waking an idle agent, messages by name between agents, notices of turn end, done, failed and waiting for input, delivery to a stopped agent.
- Cloud sessions for Claude and agy: start, reply without a tunnel, follow-up messages. The agy reply poller runs on Windows only. Its User-Agent refresh after a 403 has not been checked independently yet.
- Install through an AI session that shows every change and sets auto compaction to 70% for Claude and Codex. Checked in a sandbox home.

### Built, not yet checked independently

- Layers instead of switches. Core, with nine tools, is always on and needs no setup. `npx openprojects enable comms|guardrails|cloud|extras|labs` records a layer in the hub's config file and brings in the rest of the tools; `disable <layer>` takes it back out. A layer you turn on by editing the file works the same, and the hub warns at start about anything in the file that will not take effect. `agent_status` and the doctor say what is not enabled and how. The environment variables still work as overrides. Labs holds features with no support promise (agy cloud, Routines, the remote MCP endpoint with the tunnel and webhook relay, the Azure gate, the DB proxy, the dsh provider and plugin, `agent_wake` and `agent_events`). Covered by tests.
- Hub-started workers get the profile's own MCP servers, without a second OpenProjects, on Claude, Codex and agy. Checked live for Claude, Codex and agy; the worker path is covered by tests.
- Idle agents are stopped and old files removed (so stale agents do not hold memory and old worktrees and files do not pile up). The hub stops an agent's process after 30 minutes with no turn (`idleReapMs`); the agent keeps its history, `agent_status` shows it as `reaped` with the reason, its owner gets one notice, and `agent_send` or `agent_resume` brings it back. Never stopped: a turn running, a parked permission, a caller in `agent_wait`, a pending `wait_for_reply`, `keep_alive`, background work still running (a task it reported, a shell left under its adapter, or background work started with comms off, whose end the hub cannot see), or a sub-orchestrator whose child hub still runs agents. Every ten minutes the hub also ends adapters it started whose agent it no longer holds. The session daemon runs a file cleanup at start and every 6 hours (`cleanupIntervalMs`): worktrees of stopped agents with no uncommitted or untracked changes and no commit missing from a remote on any ref the agent had (its branch, HEAD, HEAD's reflog, branches it checked out), removed with every symlink and junction unlinked first so nothing outside is touched, unused Codex and agy profile mirrors, old turn logs, temp and resume files; anything else is listed and kept. By hand: `node dist/cleanup.js --dry-run` or the advanced tool `hub_housekeeping`. Shared code for every provider; run live on Claude and Codex in a sandbox (an idle agent of each reaped, then a message resumed it with its history; a dirty worktree kept and a clean one removed). Not checked independently.
- Background work left running at a turn end. When a worker ends its turn while a background job it started is still running, `agent_wait`, `agent_status` and the done notice carry `warning: "background_jobs_running"` with the jobs, so the orchestrator knows the reply is not the result. `backgroundJobsFollowUp` (off by default) makes the hub send one follow-up turn asking the agent to wait for the jobs in the foreground and report. Claude's and Codex's adapters report their background tasks to the hub; for every vendor, a tool call never reported finished is seen too. A follow-up counts toward the same cap as the background wake, so the two cannot loop. A message sent while the agent is in a turn nobody asked for (Claude's own turn after its job ends) is queued instead of refused as busy; queued messages go in order, one turn each, `agent_wait` returns the reply to the last one, and one that cannot be sent is listed under `undelivered_sends` and its sender is sent a failed notice. Checked live on Claude, Codex and agy; what each vendor can and cannot show is in the [reference](reference.md#background-work-left-running-at-a-turn-end).
- Resume after a rate limit. A usage cap or rate limit leaves the agent `rate_limited` on the same session, with the reset time when the vendor gives one. When the adapter's structured error says it was a limit (Claude and Codex do), no claim is left pending, so `agent_send` or `agent_resume` on the same name continues it after the reset, also after a hub restart; a limit read only from the error text keeps its claim, as before. Watchers get a notice with the reset time. `rateLimitRetry` (off by default) retries it by itself after the reset. Reset times are read from structured fields and from Claude's "resets 5pm (Zone)" style text. Checked live with real Claude, Codex and agy sessions behind a stub that returns each vendor's own limit error (agy: text only); a real limit was not forced.
- The tool-call policy (guardrails, not a sandbox: a safety net for agents that approve their own calls; when it is unsure it hands the call to the CLI's own permission prompt, never to allow). `npx openprojects enable guardrails` writes `~/.openprojects/policy.json` (ordered rules that classify a tool call as allow, needs supervisor, needs human or refuse), installs a PreToolUse policy hook in every Claude profile, Codex and agy that asks the daemon's new `POST /v1/hooks/decide`, and puts hub-started agents in `auto` into their asking mode so the policy sees their calls. The rules read the spellings agents produce (`git -C`, `git.exe`, env prefixes, `bash -lc`, `powershell -NoLogo -Command`, `cmd /d /c` and the like), and `setup.js disable guardrails` puts every profile file back byte for byte. Covered by tests, and run live on sandbox profiles (all three CLIs at first; Claude and Codex again after the review fixes). Reviewed twice; every finding of both reviews is fixed. Not built yet: the approvals store and page that will take the calls the policy parks (R8), directives and the enforcer (R7), the Azure gate (R9). Until then a call that needs approval is the CLI's own prompt in a hand-started Claude or agy session, refused in a hand-started Codex session (Codex hooks cannot ask), and parked for `agent_permission` in a hub-started one (checked live for a hub-started Codex). Deliberate evasions of the shell reader (`g\it push`, globs, a script piped to a shell) are known limits, listed in the reference.

### Not finished, and how to help

Each item says what is missing and where the code would go. Items marked "needs a decision" wait for a product choice from the project maintainers; please open an issue before writing code for them.

| Item | State | How to help |
|---|---|---|
| agy cloud reply on Linux and macOS | Windows only. agy's token is read from the Windows Credential Manager. | Code: `readAgyToken` in `src/cloud/agy-remote-api.ts`. Missing: where agy keeps its token on other systems. |
| Waking a CLI's own terminal session | Partly. Claude on the main account is tested with fakes only; agy's Stop hook is checked against a stub only. | Code: `src/channels/claude-socket.ts`, `hooks/antigravity/stop.mjs`, `src/channels/antigravity.ts`. Missing: a live run with the hooks installed (`node scripts/sync-cli-configs.mjs --claude-hooks --hooks --apply`), reported in an issue. |
| Cursor, Gemini and OpenCode in agent messaging | Work as hub-started agents only. They have no channel, so a session the hub did not start cannot be woken or resumed. | Add a file in `src/channels/` modelled on `codex.ts` and register it in `src/channels/index.ts`. The contract is [design/comms-contract.md](design/comms-contract.md). |
| Installer on real profiles | Checked in a sandbox only. | Run the dry run in [install/INSTALL-PROMPT.md](install/INSTALL-PROMPT.md) on your machine and report anything wrong. Code: `scripts/sync-cli-configs.mjs`. |
| agy worker resumed by its vendor command  | A stopped agy agent resumed with `agy --conversation <id>` loads the profile's OpenProjects, because the top-level `agy` has no `--gemini-dir`. | `src/channels/antigravity.ts`. Missing: an agy flag or env var for its config folder outside `agy acp`. |
| Idle reaper and cleanup, what it does not do | The reaper runs inside each hub, on the agents that hub holds; an agent of a hub that has exited is already without a process. With comms off the owner's notice is the `agent_reaped` event on the bus only, not a message, and a Claude agent that started background work then is kept until `agent_stop`, because the hub cannot see that work end. The hub's own transcript of a reaped agent starts again at the resume (the provider keeps the conversation). Files a repo ignores (`node_modules`, `.env`) do not count as changes in a worktree, as in git's own rule; a link among them is unlinked, never followed. The cleanup covers the daemon's state dir; a sub-orchestrator's worktrees live in its child hub's state dir and are left to `agent_stop`. A background job that detaches from its shell (`start`, `Start-Process`, `nohup … &`) is invisible to `agent_stop` and to the reaper's process check, so it can run on after its agent stops; the planned fix is a Windows Job Object per adapter (see Limits in the reference). agy and any extra Claude account are covered by the shared code and tests, not by the live run. | Code: `src/housekeeping.ts`, `src/safe-remove.ts`, `releaseWorktree` in `src/worktree.ts`, `reapIdle` in `src/registry.ts`, `sweepStale` in `src/adapter-owners.ts`. `scripts/migrate-runs.mjs` now only archives. |
| Background jobs on agy, and Codex's full list | agy gets the "tool call never finished" signal only (checked live: a background `ping` was reported); a process its command detached and reported finished is not seen. Codex's background terminals are seen, but its full background list (background subagents included) comes only over ACP v2, which the hub does not speak. | `src/agent-run.ts` (`backgroundJobsLeftBy`). Missing: reading codex-acp's `state_update.background` once the hub speaks ACP v2. |
| Rate limits on vendors without a structured error | agy's text-only limit is released only when `agy usage` shows the agent's model group at 0% with a reset ahead. A limit read only from the error text of any other vendor keeps its claim, so it still needs `agent_release_claim` before the same agent continues, and gets no automatic retry. A clock time is read in the zone the text names, else this machine's zone. The automatic retry does not survive a hub restart. | `rateLimitResetAt` in `src/provider-errors.ts`; the retry is in `src/agent-run.ts`. |

## Part 1. Simple mode: orchestrate other agents

Simple mode is the hub as installed, with nothing enabled: the core tools. The other parts of this guide each start with the layer they need. `agent_status()` lists the layers and the command for each.

### Install

You need:

- **Node.js 22+** on Windows, Linux or macOS. CI runs the tests on all three with Node 22 and 24.
- An account with at least one provider. Install from source also needs git.

From npm, no clone and no build. Register the hub with your CLI:

```bash
claude mcp add openprojects --scope user -- npx -y openprojects     # Claude Code
codex mcp add openprojects -- npx -y openprojects                   # Codex
```

Antigravity and OpenCode are in the [reference](reference.md#connecting-it-to-antigravity). Any MCP client that can start a command works the same way: the command is `npx`, the arguments are `-y openprojects`. The hub does not update itself. `hub_version` says which release is running and whether npm has a newer one; `npx -y openprojects@latest` in your MCP entry follows new releases.

From source, for hacking on the hub or for the installer that also sets hooks and auto compaction. Open Claude Code, Codex or `agy` and paste the prompt in [install/INSTALL-PROMPT.md](install/INSTALL-PROMPT.md). The AI clones and builds the hub. It shows you every config change, asks you once, backs up each file, applies the changes and tells you how to undo them. The changes are listed per CLI in [install/cli-settings.md](install/cli-settings.md).

Without an AI, run the same script yourself:

```bash
git clone https://github.com/TheLeoChai/openprojects.git
cd openprojects
npm install
npm run build
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact            # dry run: every change, with its diff
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact --apply    # apply, with a backup of each file
node scripts/sync-cli-configs.mjs --undo --apply                              # undo the last applying run
```

To register a source checkout by hand, point your CLI at the absolute path of `dist/index.js`. For Claude Code: `claude mcp add openprojects --scope user -- node /absolute/path/to/openprojects/dist/index.js`.

Log in to the provider you want the agents to use, the same way you use its own CLI. The default provider is Codex, so `codex login`. Then restart your CLI and call `agent_status()`. It lists the providers the hub knows and whether each CLI is signed in, with the command to run if not (for example `run: claude auth login`).

### Project context

Put an `AGENTS.md` (or `.agent-hub/project.md`) in your project folder, and optionally a `knowledge/` folder (or `.agent-hub/knowledge/`) next to it. Any agent the hub starts with a `cwd` inside the project, on any provider, begins with those instructions and the knowledge index; small knowledge folders are included whole. `agent_dispatch`, `agent_ask` and `agent_status` show what was applied under `project_context`. No setup. Details: [project-context.md](project-context.md).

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
Use OpenProjects to dispatch a codex agent named "reviewer" with tools "read-only".
Ask it to read README.md and list three things a new user would find confusing.
Wait for its reply with agent_wait, show me the reply, then stop it with agent_stop.
```

Codex:

```
Use the OpenProjects MCP tools. Call agent_dispatch with provider "claude", name "reviewer",
tools "read-only", and the prompt "Read README.md and list three things a new user would
find confusing." Then call agent_wait on "reviewer", show me the reply, and call agent_stop.
```

Antigravity (`agy`):

```
Use the OpenProjects tools. Dispatch an agent with agent_dispatch: provider "codex",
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

This part needs the comms layer. Run `npx openprojects enable comms`, then restart your CLI. It records `"comms": true` in `~/.openprojects/config.json`, and the hub and the daemon both read it (writing it by hand works the same). A daemon that was already running keeps the setting it started with, so stop it once. [Guide 2](learn/02-two-agents-talking.md) has the steps. (`OPENPROJECTS_COMMS=1` still works, as an override of the file.)

Once it is enabled:

- `agent_send(to: "name", message: "...")` sends to any registered agent by name, whatever provider it runs on. `to` can also be `name@provider`, `name@provider:account` or `session:<id>`. An idle agent is woken. A running one gets the message when its turn ends. A stopped one is resumed by its own vendor (`claude --bg --resume`, `codex exec resume`, `agy --conversation <id>`) and its final reply comes back to you. The resume keeps the permissions the agent was dispatched with: under `auto` it gets the vendor's approve-without-asking flag (`agy --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`, Claude's `--permission-mode auto`); under `deny`, or `auto` with a `tools` allowlist, it gets no such flag and is held to what it was allowed (agy runs in plan mode, Claude in `dontAsk`, Codex in the read-only sandbox), and if the vendor will not run that mode the agent is not resumed and you are told; an `ask` agent is not resumed headlessly, and the message waits for `agent_resume` while its hub runs. A session you started by hand keeps its vendor's default; an agent the hub started before it recorded permissions resumes in the most restrictive mode, and you are told. An agent the hub started also resumes without the profile's own OpenProjects server, as it ran live; for agy that includes an entry in the project's `.agents/mcp_config.json`. A live agy worker is held to your own agy deny rules for MCP calls, file reads and writes (edits included) and commands, in every permission mode, because the hub makes agy ask it first (agy itself does not apply them over ACP); `read_url`, `execute_url` and `unsandboxed` rules, file rules against what a shell command does, and agy's project and shared rule scopes are not enforced. An agy the hub does not launch itself (a wrapper command under another provider name, or a provider that sets its own `--gemini-dir`) still gets these refusals, but its workspace reads are not asked about, so `read_file` rules do not hold for them. A broken agy `settings.json` or `mcp_config.json` refuses the launch with a message naming the file. When a refusal happens in a turn, the reply says what was refused: as the whole reply when the agent ended its turn without an answer, or after whatever it had written. Limits: the entry's process may still start (the hub's own entry exits at once; a wrapper or another program does not), and a Codex project's `.codex/config.toml` is not checked. A resumed Claude background session is stopped once its turn is over and it is idle. When a resumed turn answers nothing, something in it was denied, it ran in another mode than asked, a Claude turn was not seen to end within 30 minutes, or the daemon stopped before the turn ended, you get one notice saying so. See [Resume permissions](reference.md#resume-permissions). An unknown name is an error that lists the nearest names.
- `reply_to` answers a message by its `msg_id`.
- Notices tell you what another agent did. `agent_notify(agent: "name", events: [...])` subscribes you to its `turn_end`, `done`, `failed` or `waiting_for_input`, without sending it anything. `agent_send` takes `notify_on` (`turn_end`, `done`, `failure`) and defaults to failures only, because every notice costs the receiver a turn.
- Agents the hub started message each other with `peer_send`, which their uplink provides.
- Waking. Your own CLI session can be woken when a message arrives once its hooks are installed (`node scripts/sync-cli-configs.mjs --claude-hooks --hooks --apply`). Claude uses its inbox socket. A Codex TUI started with `codex --remote ws://...` is woken at once. A plain `codex` TUI and an `agy` terminal get the message at their next turn end, through their Stop hook.
- Waiting for an answer. A subagent can ask its parent with `parent_message(kind: "question", wait_for_reply: true)`. The parent answers with `child_reply`.
- Permissions. Dispatch with `permission_mode: "ask"` to park an agent's tool requests. `agent_status` shows them and `agent_permission` answers them; `agent_permission` comes with the extras layer (`npx openprojects enable extras`). A parked request also sends a `waiting_for_input` notice to whoever watches that agent.

Loops between agents are limited. After 8 hops or 24 messages on one chain, or more than 6 messages a minute between one pair of sessions, sends are refused with an error. Delivery is at least once. Every copy of a message has the same `msg_id`, so skip an id you already handled.

The full tool list, the delivery ladder and the limits are in [Agents talking to each other](reference.md#agents-talking-to-each-other) and [Delivery daemon](reference.md#delivery-daemon-communication-contract-off-by-default).

## Part 3. Cloud sessions

This part needs the cloud layer: `npx openprojects enable cloud` records `remoteMcp.enabled` and comms in the config file, and the daemon and `cloud_summon` read it. It covers Claude cloud lanes. Antigravity lanes, the remote MCP endpoint and the webhook relay are labs (`npx openprojects enable labs`). Stop a running daemon once, as for Part 2. (`OPENPROJECTS_REMOTE=1` still works, as an override.)

Start a cloud session with the `cloud_summon` tool (provider `claude`, or `antigravity` with labs; arguments `task`, `cwd`, `account`, `environment`, `branch`, `callback`, `project`, `dry_run`), for example `cloud_summon(task: "...", callback: "none")`. To see what a provider still needs, run:

```
node dist/cloud/cli.js doctor
```

`callback: "none"` tells the lane not to call the hub back, which is what you want without a tunnel. The tool registers the lane with the hub's daemon (cloud turns comms on), and the reply poller reads only registered lanes. [Guide 3](learn/03-cloud-session.md) has the steps. `doctor` lists what is still missing. Each provider has one precondition, checked before anything starts:

- Claude: the account must trust the folder. If it does not, `cloud_summon` prints the one command to run.
- Antigravity Remote Agents (labs): `agy` must be signed in. The tool checks with `agy usage`.

Replies come back without a tunnel. The daemon has a cloud reply poller that reads each cloud lane every 15 seconds (every 60 seconds after an hour of quiet). A finished turn reaches you as a notice with the reply in it. `OPENPROJECTS_CLOUD_POLL=0` turns the poller off.

- Claude lanes are read from Anthropic's sessions API, the one `claude --teleport` uses. This API is undocumented and may change without notice.
- Antigravity lanes are read from agy's remote agent API at `aicode.googleapis.com`, on Windows only. This API is undocumented, was worked out from the agy binary and its traffic, and may change or be blocked without notice.

Follow-ups: `agent_send` to a Claude lane runs `claude -p <message> --cloud <id>`. `agent_send` to an Antigravity lane posts the message through the same agy API.

A lane can also call the hub back through a token guarded MCP endpoint, and GitHub pull request events can reach the lane's parent on a signed webhook. Both need a public URL. The Cloudflare Tunnel for that is written up in [cloudflare-setup.md](cloudflare-setup.md) and has not been run end to end yet.

### What works per provider

"Live" means it was run against the real service. "Built" means it is covered by tests with fakes or stand-ins and has not been run live.

| | Claude | Antigravity (agy) | Codex |
|---|---|---|---|
| Local agent (`agent_dispatch`, `agent_ask`) | Live | Live | Live |
| Wake an idle session | Live (inbox socket) on a second Claude account. The main account is covered by tests only. | Hub-started agents: live. A conversation open in agy's own terminal: Stop hook checked against a stub only, so it is UNVERIFIED. | Live for hub-started agents and a TUI started with `--remote`. A plain `codex` TUI waits for its next turn. |
| Messaging by name (`agent_send(to)`, `peer_send`) | Built. Resume of a stopped session (`claude --bg --resume`) run live by hand. | Built. Resume with the reply relay run live. | Built. Wake and `codex exec resume` run live. |
| Notices (`agent_notify`, `notify_on`) | Built. For hub-started agents the hub reports turn ends itself, the same for every provider. | Built, same path | Built, same path |
| Cloud start (`cloud_summon`) | Live | Live (labs) | Not offered |
| Cloud reply (no tunnel) | Live, through the undocumented sessions API | Live on Windows (labs), through the undocumented agy API | Not offered |
| Cloud follow-up (`agent_send` to the lane) | Live (`claude -p --cloud`) | Live (agy API, labs) | Not offered |

## Part 4. Reference

- [reference.md](reference.md): every tool and parameter, provider setup, the full settings table, scripts, tests, troubleshooting and known limits.
- [learn](learn): step by step guides and [how it works](learn/how-it-works.md).
- [install/cli-settings.md](install/cli-settings.md): every config change the installer makes, per CLI.
- [design/comms-contract.md](design/comms-contract.md): the communication contract each provider implements.
- [cloudflare-setup.md](cloudflare-setup.md): exposing the hub to cloud agents through a Cloudflare Tunnel.
- [AGENTS.md](../AGENTS.md): instructions for AI agents working on this repository or using the hub.
- [design](design) and [cross-platform.md](cross-platform.md): design notes and platform status.

### Providers and accounts

The hub stores no credentials. Each provider signs in the way its own CLI does.

| Provider | Key | Setup |
|---|---|---|
| OpenAI Codex (default) | `codex` | `codex login`, ChatGPT subscription or API key. Bundled with the install. |
| Claude | `claude` | `claude /login`, or `ANTHROPIC_API_KEY`. Bundled with the install. |
| Antigravity (Gemini 4 Argon) | `antigravity` | Install the `agy` CLI, then sign in or set `GEMINI_API_KEY`. |
| Cursor (Grok, Composer) | `cursor` | Install the Cursor CLI (`agent`), then `agent login`. |
| DeepSeek Harness | `dsh` | Install `dsh` and give its `acp` profile a model and key. `node dist/setup.js dsh` adds the hub's plugin and MCP entry. See [reference](reference.md#deepseek-harness-dsh). |
| Google Gemini | `gemini` | Fetched on demand. Sign in with `gemini` or set `GEMINI_API_KEY`. |
| Any ACP agent | your key | Add it under `providers` in `~/.openprojects/config.json`. |

A second account for the same vendor is one more provider entry, whose `env` names that account's home: `CLAUDE_CONFIG_DIR` for Claude (`claude-2`), `CODEX_HOME` for Codex (`codex-b`), and `USERPROFILE` (Windows) or `HOME` for agy (`agy-b`, whose `.gemini` holds the account). Pass `provider: "claude-2"` and so on. The worker starts, filters its MCP servers and resumes in that home. A `claude` provider with no `CLAUDE_CONFIG_DIR` runs on the profile of the CLI that started the hub (a second-account Claude Code passes its own on), and the agent is labelled and resumed with that account. Sign in to a provider with its own CLI (`codex login`, `claude /login`, `agy`).

### More features

Several of these come with the extras layer (`npx openprojects enable extras`): `agent_types`, `agent_resume`, `agent_permission`, `agent_release_claim` and `hub_housekeeping`. `agent_wake` and `agent_events` are labs. The session tools come with comms.

- `context` seeds a new agent with a brief, files, or another agent's history. `agent_type` starts an agent from a Markdown preset in `.agent-hub/agents/` or `.claude/agents/`.
- `orchestration: true` gives an agent the hub's own tools, so it can run workers of its own, one level deep.
- `tools` limits an agent to some kinds of tool call, such as `read-only`.
- `output_schema` returns a reply as validated JSON.
- `run_id` groups agents. After a restart, `agent_status(run_id: ...)` lists them with their last results and `agent_resume` reattaches one.
- Every finished turn is written to `~/.openprojects/runs/`. `agent_wake` pushes finished turns to an orchestrator outside the hub, such as OpenCode or a URL.
- `session_tree`, `session_list` and `session_inbox` read the session daemon's registry. The daemon listens on `127.0.0.1:8786`, and `OPENPROJECTS_DAEMON_PORT=0` turns it off.
- Idle agents are stopped after `idleReapMs` (30 minutes) and resumed by the next message; `hub_housekeeping(action: "keep_alive")` or `node dist/cleanup.js --keep-alive <agent>` exempts one. Old worktrees, mirrors and files are cleaned by the daemon; `node dist/cleanup.js --dry-run` shows what would go and why. See [Idle agents and cleanup](reference.md#idle-agents-and-cleanup).
- A short method for useful debates ships as a Claude Code skill in `skills/debate`.

### Configuration and updates

Settings live in `~/.openprojects/config.json`, and most have an `AGENT_HUB_*` environment variable. The hub does not update itself: `hub_version` reports the running release and whether npm has a newer one. The full list is in the [reference](reference.md#configuration).

### Roadmap

Release 2 (memory, templates, routing) is planned and does not exist yet. See [roadmap/release-2.md](roadmap/release-2.md).

## License

MIT.
