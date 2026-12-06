# mcp-agent-hub

[![CI](https://github.com/exampleGW/mcp-agent-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/exampleGW/mcp-agent-hub/actions/workflows/ci.yml)

mcp-agent-hub is an MCP server. It lets the AI coding CLI you already use (Claude Code, Codex or Antigravity `agy`) start other AI agents, give them work, and collect their answers. The agents can run on Codex, Claude, Antigravity (Gemini), Cursor, Gemini or any agent that speaks the Agent Client Protocol (ACP). Each agent keeps its own login and runs as its own process. The hub keeps the transcripts and state.

This README is in layers. Read the first part to orchestrate other agents. Stop there if that is all you need. The later parts add agents that message each other, then cloud sessions.

If you prefer to learn by doing, follow the guides in [docs/learn](docs/learn):

1. [Your first agent](docs/learn/01-first-agent.md), about 5 minutes.
2. [Two agents talking](docs/learn/02-two-agents-talking.md).
3. [A cloud session](docs/learn/03-cloud-session.md).
4. [Troubleshooting](docs/learn/04-troubleshooting.md).

[How it works](docs/learn/how-it-works.md) has one diagram of the pieces.

## Specifications

example's specifications for the hub, A1 to H3, are in [docs/SPECIFICATIONS.md](docs/SPECIFICATIONS.md). Each one is in his words, with its status and the evidence for it, followed by the places where the code does not yet follow them. In short:

- Built and audited: agents on Claude, Codex and agy that wake each other, message each other and send notices (A1, A2, A4), cloud sessions for Claude and agy (A3), new features behind switches that are off by default (A6), and the install through an AI session that sets compaction to 70% (B1, B2).
- Built, not tested live: Codex Cloud (A3) and the hub's own remote MCP tools (E3).
- Designed, not built: compaction that seeds a fresh session from memory (C4) and moving a session to the cloud when the host goes off (F1, [docs/design/host-handoff.md](docs/design/host-handoff.md)).
- Not started: 1M models only (C1), the memory switch and context budget (C2, C3), directives (D1), approvals up to example (E1), and Azure access (E2, and the Azure part of E3).

## Part 1. Simple mode: orchestrate other agents

Simple mode needs no switches. `AGENT_HUB_COMMS` and `AGENT_HUB_REMOTE` stay off.

### Install

You need:

- **Node.js 22+** on Windows, Linux or macOS. CI runs the tests on all three with Node 22 and 24.
- git, and an account with at least one provider.

Install through an AI session. Open Claude Code, Codex or `agy` and paste the prompt in [docs/install/INSTALL-PROMPT.md](docs/install/INSTALL-PROMPT.md). The AI clones and builds the hub. It shows you every config change, asks you once, backs up each file, applies the changes and tells you how to undo them. The changes are listed per CLI in [docs/install/cli-settings.md](docs/install/cli-settings.md).

Without an AI, run the same script yourself:

```bash
git clone https://github.com/exampleGW/mcp-agent-hub.git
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
| `agent_status` | Lists agents and their state (`starting`, `idle`, `running`, `awaiting_permission`, `completed`, `failed`, `stopped`). |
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

This part needs `AGENT_HUB_COMMS=1`. Set it in the environment of the hub's MCP entry in each CLI, and make sure the daemon runs with it too. The first hub to start launches the daemon with its own environment, so a daemon that was already running without the switch must be stopped first. [Guide 2](docs/learn/02-two-agents-talking.md) has the steps.

With it on:

- `agent_send(to: "name", message: "...")` sends to any registered agent by name, whatever provider it runs on. `to` can also be `name@provider`, `name@provider:account` or `session:<id>`. An idle agent is woken. A running one gets the message when its turn ends. A stopped one is resumed by its own vendor (`claude --bg --resume`, `codex exec resume`, `agy --conversation <id>`) and its final reply comes back to you. An unknown name is an error that lists the nearest names.
- `reply_to` answers a message by its `msg_id`.
- Notices tell you what another agent did. `agent_notify(agent: "name", events: [...])` subscribes you to its `turn_end`, `done`, `failed` or `waiting_for_input`, without sending it anything. `agent_send` takes `notify_on` (`turn_end`, `done`, `failure`) and defaults to failures only, because every notice costs the receiver a turn.
- Agents the hub started message each other with `peer_send`, which their uplink provides.
- Waking. Your own CLI session can be woken when a message arrives once its hooks are installed (`node scripts/sync-cli-configs.mjs --claude-hooks --hooks --apply`). Claude uses its inbox socket. A Codex TUI started with `codex --remote ws://...` is woken at once. A plain `codex` TUI and an `agy` terminal get the message at their next turn end, through their Stop hook.
- Waiting for an answer. A subagent can ask its parent with `parent_message(kind: "question", wait_for_reply: true)`. The parent answers with `child_reply`. These two use the session daemon, which is on by default, and do not need the switch.
- Permissions. Dispatch with `permission_mode: "ask"` to park an agent's tool requests. `agent_status` shows them and `agent_permission` answers them. With the switch on, a parked request also sends a `waiting_for_input` notice to whoever watches that agent.

Loops between agents are limited. After 8 hops or 24 messages on one chain, or more than 6 messages a minute between one pair of sessions, sends are refused with an error. Delivery is at least once. Every copy of a message has the same `msg_id`, so skip an id you already handled.

The full tool list, the delivery ladder and the limits are in [Agents talking to each other](docs/reference.md#agents-talking-to-each-other) and [Delivery daemon](docs/reference.md#delivery-daemon-communication-contract-off-by-default).

## Part 3. Cloud sessions

This part needs `AGENT_HUB_REMOTE=1` (or `remoteMcp.enabled` in the config file) on the daemon and in the shell that runs `summon`. The reply pollers also need `AGENT_HUB_COMMS=1` on the daemon.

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
| Cloud start (`summon`) | Live (second account `example`, provider `example`) | Live | Built, not tested live. Needs an environment id. |
| Cloud reply (no tunnel) | Live, through the undocumented sessions API | Live on Windows, through the undocumented agy API | Built, not tested live. Needs an environment id. |
| Cloud follow-up (`agent_send` to the lane) | Live (`claude -p --cloud`) | Live (agy API) | Declined by design. Summon a new lane. |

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

A second account for the same vendor is one more provider entry. For a second Claude account, add a provider whose `env` sets `CLAUDE_CONFIG_DIR` to the second profile, name it something like `example`, and pass `provider: "example"`. `agent_auth` runs a provider's login flow from inside your CLI.

### More features

- `context` seeds a new agent with a brief, files, or another agent's history. `agent_type` starts an agent from a Markdown preset in `.agent-hub/agents/` or `.claude/agents/`.
- `orchestration: true` gives an agent the hub's own tools, so it can run workers of its own, one level deep.
- `tools` limits an agent to some kinds of tool call, such as `read-only`.
- `output_schema` returns a reply as validated JSON.
- `run_id` groups agents. After a restart, `agent_status(run_id: ...)` lists them with their last results and `agent_resume` reattaches one.
- Every finished turn is written to `~/.agent-hub/runs/`. `agent_wake` pushes finished turns to an orchestrator outside the hub, such as OpenCode or a URL.
- `session_tree`, `session_list` and `session_inbox` read the session daemon's registry. The daemon listens on `127.0.0.1:8786`, and `AGENT_HUB_DAEMON_PORT=0` turns it off.
- A short method for useful debates ships as a Claude Code skill in `skills/debate`.

### Configuration and updates

Settings live in `~/.agent-hub/config.json`, and most have an `AGENT_HUB_*` environment variable. When the hub runs from a git checkout of `main`, it updates itself at startup and keeps the existing build if anything fails. `hub_version` reports which build is running. `agent_update` installs newer provider adapters. The full list is in the [reference](docs/reference.md#configuration).

### Roadmap

Everything here is planned and does not exist yet.

- Long-memory agent templates kept in a database, split when they grow too large.
- Automatic routing: the hub picks an existing agent or a template for a task.
- A nightly review that adds to a template only what clearly belongs there.
- Shared owner preferences given to every agent.
- Cloud lanes through a real tunnel: run the Cloudflare steps in [docs/cloudflare-setup.md](docs/cloudflare-setup.md) end to end, so a lane calls the hub from outside. Replies already come back without a tunnel (Part 3).
- Required registration of the hub in every CLI and account on a machine.
- A smaller tool surface. [PROPOSAL-tool-surface.md](PROPOSAL-tool-surface.md) suggests cutting the registered tools to about 9.

## License

MIT.
