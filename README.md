# mcp-agent-hub

[![CI](https://github.com/exampleGW/mcp-agent-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/exampleGW/mcp-agent-hub/actions/workflows/ci.yml)

mcp-agent-hub is an MCP server that lets an AI coding CLI start, talk to and manage sessions of other AI agents: Codex, Claude, Antigravity (Gemini), Cursor (Grok, Composer), Gemini and any other agent that speaks the Agent Client Protocol (ACP). Every agent keeps its own login and runs as its own process, and the hub keeps the transcripts and state.

You would use it to get a second opinion from a different model while you are still writing a plan, to hand a long job to a worker and carry on, or to run several agents at once, each in its own git worktree.

```
agent_ask(agent: "gpt",
          persona: "a skeptical staff engineer. Be blunt and brief.",
          message: "I'm putting Redis in front of Postgres reads. Where is this wrong?")

→ "Not yet. First prove Postgres reads dominate p99 and exhaust indexing, query tuning,
   and connection-pool fixes; Redis adds invalidation bugs and operational overhead."
```

The first round takes about 5 seconds while the session starts. Later rounds take about 2.

## Quick start

You need:

- **Node.js 22+** on Windows, Linux or macOS. CI runs the tests on all three with Node 22 and 24.
- An account with at least one provider.

1. Install through an AI session. Open Claude Code, Codex or Antigravity (`agy`) and paste the prompt in [docs/install/INSTALL-PROMPT.md](docs/install/INSTALL-PROMPT.md). The AI clones and builds the hub, shows you every config change it will make, asks you once to agree, backs up each file, applies the changes, runs the checks and tells you how to undo them. The changes are listed per CLI, with the vendor source for each, in [docs/install/cli-settings.md](docs/install/cli-settings.md): the hub's MCP server entry, the hub's hooks, and the automatic compaction trigger at 70% of the context window.

2. Without an AI, run the same script yourself. It is the fallback, and it changes exactly what the AI would.

```bash
git clone https://github.com/exampleGW/mcp-agent-hub.git
cd mcp-agent-hub
npm install
npm run build
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact            # dry run: every change, with its diff
node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact --apply    # apply, with a backup of each file
node scripts/sync-cli-configs.mjs --undo --apply                              # undo the last applying run
```

To register a single CLI by hand instead, point it at the absolute path of `dist/index.js`, for example `claude mcp add agent-hub --scope user -- node /absolute/path/to/mcp-agent-hub/dist/index.js`. Examples for Antigravity and OpenCode are in the [reference](docs/reference.md#connecting-it-to-antigravity).

3. Log in to a provider once, the same way you would use its own CLI. For the default provider, `codex login`. Other providers are covered under [Providers and accounts](#providers-and-accounts).

4. Restart the CLI, then check the hub is connected:

```
agent_status()
```

5. Send a first request.

```
agent_ask(agent: "gpt", message: "In two sentences, what does a mutex protect?")
```

For longer work, dispatch an agent and collect the answer later:

```
agent_dispatch(name: "reviewer", prompt: "Review the diff on this branch.", tools: "read-only")
agent_wait(agent_id: "reviewer")
```

When you are done with an agent, call `agent_stop`. Each one holds a live process.

## What you can do

### Talk to another model

`agent_ask` is one call per exchange. Using the same `agent` name continues the conversation. A persona pins a role for the whole conversation, so you get objections instead of agreement. By default the partner cannot use tools and cannot see your repository, so paste the relevant lines into the message, or pass `allow_tools: true` to let it read files (slower). `agent_models` lists a provider's models and reasoning levels. Codex puts the level in the model id (`gpt-6-astra[high]`), Claude takes a separate `effort` setting, and Antigravity accepts either. A short method for useful debates ships as a Claude Code skill in `skills/debate`.

### Hand off work

`agent_dispatch` starts an agent on a prompt and returns at once. `agent_wait` blocks until it finishes, and takes several ids to wait for a group. `agent_send` follows up: `turn` starts a new turn, `steer` redirects a running turn, and `interrupt` cancels and re-asks. A provider without steering (Antigravity) gets a cancel instead: the running turn stops and the steer text starts the next one, ahead of anything queued. `prompt_file` and `message_file` send a prepared file without it passing through your own output, and `output_schema` returns the reply as validated JSON.

### Give an agent a head start

`context` seeds a new agent with a short brief, files, or the turn history of another agent, so you do not have to restate it. `agent_type` starts an agent from a preset written as a Markdown file in `.agent-hub/agents/` or `.claude/agents/`, and `agent_types` lists the presets available.

### Run several agents

Dispatch as many agents as you like, each with its own name, persona, provider and model, and wait on them together. An agent started with `orchestration: true` gets the hub's own tools and can run workers of its own, one level deep. A `tools` list limits an agent to some kinds of tool call, such as `read-only` for a reviewer.

### Keep track of them

`agent_status` lists agents and their state. `agent_transcript` returns the latest reply, the full event stream, per-turn summaries, or only what is new. Every finished turn is also written to `~/.agent-hub/runs/` and can run a shell command or call a webhook. For jobs you do not want to wait on, the hub has a local event bus: a websocket, a long-poll and an inbound webhook that wake the orchestrator when an agent replies. OpenCode can be pushed into directly with `agent_wake`. Claude Code today listens to the bus with its `Monitor` tool. Steps for both are in the [reference](docs/reference.md#using-it-long-jobs-and-being-woken).

In progress: a provider-neutral communication contract replaces the bus with one delivery path for every CLI, so an idle Claude Code, Codex or Antigravity session is woken directly (Claude's inbox socket, `codex queue`, provider hooks) and agents can message each other by name across providers and accounts. The contract, the capability matrix per CLI and the build plan are in [docs/design/comms-contract.md](docs/design/comms-contract.md).

### Resume later

Give related agents the same `run_id`. After a crash or restart, `agent_status(run_id: ...)` lists them with their last results, and `agent_resume` reattaches an agent to its provider session. The hub saves its registry to disk, so a restarted hub can pick agents up again. It does not re-run steps for you.

### Isolate work in worktrees

`isolation: "worktree"` gives a dispatched agent its own git worktree and branch, so parallel builders do not overwrite each other. `agent_stop` removes the worktree if the agent changed nothing, and keeps it and reports it otherwise.

### Sessions across CLIs

A small local daemon keeps a registry of sessions from every CLI that connects a hub, with a parent and child tree and an inbox for each session. A subagent can send its parent progress, questions, blockers and results with `parent_message`, and the parent answers with `child_reply`. `session_tree`, `session_list` and `session_inbox` read the registry. The daemon listens on `127.0.0.1:8786`, and `AGENT_HUB_DAEMON_PORT=0` turns it off.

The daemon can also deliver messages between sessions of different CLIs, and agents can message each other directly. This is off unless the daemon and the hub run with `AGENT_HUB_COMMS=1`. It uses a delivery ladder: an idle session is woken, a running one gets the message at its turn end, a stopped one is resumed by its own vendor, and a duplicate session is never started. Delivery is at least once with dedupe, in order per sender, and the sender is told only when something fails. The Claude, Codex and Antigravity channels and their hooks are built. Install the hooks with `node scripts/sync-cli-configs.mjs --claude-hooks --apply` for Claude and `--hooks --apply` for Codex and Antigravity. A Codex TUI you start by hand has two options. Started plain (`codex`), it cannot be woken while idle, and a message waits for its next turn, when its Stop hook hands it over. Started attached to an app-server (`codex --remote ws://...`), it is woken at once like an agent the hub started. The hub finds `agy` on PATH and, on Windows, falls back to `%LOCALAPPDATA%\agy\bin\agy.exe` when PATH does not list it; `AGENT_HUB_AGY_BIN` names a specific one for delivery and resume. `agy` 1.5.23 is signed in on the machine this was built on, and hub-started Antigravity agents, their permission requests, waking and resuming after the hub exits all run live. The agy Stop hook for a conversation open in agy's own terminal is checked only against a stub, because installing it needs the real `~/.gemini` profile. With the switch on, the hub also wakes an agent whose own background task finished after its turn ended; with it unset, that gap remains. See [Claude channel and hooks](docs/reference.md#claude-channel-and-hooks-both-accounts), [Agents talking to each other](#agents-talking-to-each-other) and [Delivery daemon](docs/reference.md#delivery-daemon-communication-contract-off-by-default).

In progress: cloud sessions. The daemon can summon a cloud session for Claude (either account), Codex Cloud and Antigravity Remote Agents with `node dist/cloud/cli.js summon --provider claude|codex|antigravity --task "..."`. Cloud lanes can call back into the hub through a narrow, token guarded MCP endpoint (`/mcp`), and GitHub pull request events reach the lane's parent on a signed webhook path. All of it is off unless `remoteMcp.enabled` is set in the config file or the daemon runs with `AGENT_HUB_REMOTE=1`; with it off, a summon stops at once and says how to turn it on. It is built and tested on loopback, and the Cloudflare Tunnel in front of it is not set up or tested yet. Each provider has its own precondition, checked before anything starts. Claude needs the account to trust the folder: the summon checks that first and, in under a second, prints the exact command to run once if it does not. Codex needs an environment id, created at chatgpt.com/codex and set as `cloud.codex.environment_id` in the config file, as `AGENT_HUB_CODEX_CLOUD_ENV`, or with `--env`; without one the summon says so and starts nothing. Antigravity needs `agy` to be signed in: the summon first runs `agy usage`, which lists quotas when signed in, starts no session and answers in about 5 seconds, and stops with "agy is not signed in" when it asks for a sign in. It starts a remote agent with `agy --remote-agent -i`, because agy rejects `--print` with `--remote-agent`. `node dist/cloud/cli.js doctor` reports what is missing. Setup, step by step: [docs/cloudflare-setup.md](docs/cloudflare-setup.md).

### Agents talking to each other

In progress, and off unless you start the daemon and the hub with `AGENT_HUB_COMMS=1`. With it on, any agent can message any other by name, whatever provider either one runs on, and nobody polls.

- `agent_send(to: "name", message: "...")` sends to any registered agent. `to` is a name, `name@provider`, `name@provider:account` or `session:<id>`. An idle agent is woken, and a running one gets the message when its turn ends. A stopped one (for example, its hub was closed) is resumed by its own vendor (`claude --bg --resume`, `codex exec resume` or `agy --conversation <id> -p`), and the final reply of that turn is sent back to you automatically as a reply. One whose vendor cannot resume it is reported unreachable. An unknown name is an error that lists the nearest names; nothing is queued for it. `reply_to` answers a message by its `msg_id`, and `notify_on` (`turn_end`, `done`, `failure`) picks which of the recipient's events come back to you as messages (default `failure` only: the reply arrives as a message anyway; watch a worker you dispatched with `agent_notify`, which defaults to `turn_end` and `done`).
- `agent_notify(agent: "name", events: [...])` tells you when another agent finishes a turn, finishes, fails or waits for input, without sending it anything.
- `agent_wake` is the older, different tool: it points finished turns at an orchestrator outside the hub, such as an OpenCode session or a URL.

A notice is information, not a request. Two things limit loops between agents, and neither makes a loop impossible. A turn that was started only by notices sends no notice back. And every message or notice caused by a reply or a notice carries a chain id and a hop count: after 8 hops (`AGENT_HUB_MAX_CHAIN_HOPS`) or 24 messages and notices in all (`AGENT_HUB_MAX_CHAIN_MESSAGES`) the send is refused with an error, nothing more is delivered on that chain, and the session that started it is told once. A pair of sessions is also held to 6 messages a minute and 60 an hour. A normal exchange of a handful of messages is not blocked. A lead and a worker that go send, notice, send, notice with no person's turn in between get about four rounds before they are asked to stop. A session that never reports its turns (the hub's own orchestrator) can run into this over several person-driven rounds; its next send 2 minutes after the stop and after the last delivery on that chain starts a new chain, while an immediate retry is still refused. Delivery receipts do not count, so an orchestrator can fan out as many sends as it likes.

`failure`, `done` and `waiting_for_input` come from the hub's own agents. `failure` is a turn that errored or an adapter that died. `done` is a turn that ended normally with the agent idle, or an `agent_stop`. `waiting_for_input` is a permission request waiting for a person, or an agent parked on `parent_message(wait_for_reply)`. By default a sender hears only about failures, because every notice costs the receiving agent a turn; `turn_end` and `done` are opt in. A notice never resumes or wakes a stopped session: it waits until that session runs again. An answered `parent_message(wait_for_reply)` costs no extra turn, because the reply goes to the waiting call and is not delivered a second time.

Each session has its own secret, issued at registration. The daemon token is for the hub itself and is not given to an agent's uplink or printed by a tool: an agent's uplink and its inbox websocket use only that agent's secret, which lets it send as itself, read its own inbox and nothing else. The exception is an orchestrator's nested hub (`orchestration: true`), which needs the daemon token to start agents of its own. "Not given" is a convention between processes of one user, not a security boundary. A name stays with the session that held it until an admin releases it, and an agent cannot point a channel at a URL of its choosing.

What works today: agents the hub started (`agent_dispatch`, `agent_ask`) are fully addressable, by name, across providers, and they message each other with `peer_send`. Their messages are delivered through a small loopback inbox the hub serves, which starts a turn in an idle agent. Sessions the hub did not start (your own Claude Code, Codex or Antigravity session) send through the hub's tools or the uplink's `peer_send`, and receive through the channel their hooks register: Claude's inbox socket, a Codex app-server, or Antigravity's Stop hook. When the hub that started an agent exits, the agent reads as stopped, and the next message to it resumes it through its vendor, as above. A name lookup that cannot reach the daemon is tried again twice before it fails. A send returns once the message is stored; if the daemon does not answer in time the result is "unknown, msg_id X", and sending again with that `msg_id` stores it once. Several permission requests in one turn are one notice and then one summary with the count.

**Claude Code.** Start the hub with `AGENT_HUB_COMMS=1`, then:

```
agent_dispatch(provider: "codex", name: "reviewer", prompt: "Review the plan in PLAN.md.")
agent_send(to: "reviewer", message: "Also check the migration order.", notify_on: ["done"])
```

The reviewer is woken with your message. When it finishes you get a notice as a message to your session. The hub's own session has no channel that can start a turn in it, so listen for those with the `session_inbox` websocket that `agent_events` returns: `Monitor({ws: {url}, persistent: true})`.

**Codex.** A Codex agent the hub started has the uplink, so it can reach a Claude agent by name:

```
peer_send(to: "lead", message: "Tests pass. Ready for review.", reply_to: "<msg_id of the task>")
```

`lead` is woken if idle, or reads it at the end of its turn. Its answer comes back to the Codex agent as a new turn. A Codex session you opened yourself uses `agent_send(to: ...)` the same way once the hub's MCP entry is in its `config.toml`.

**Antigravity.** The same calls from an `agy` session that has the hub connected (see [Connecting it to Antigravity](docs/reference.md#connecting-it-to-antigravity)):

```
agent_notify(agent: "builder", events: ["done", "failed"])
agent_send(to: "builder@example", message: "Use the second account for this one.")
```

The full list of tools, what each one needs, and the limits are in [Agents talking to each other](docs/reference.md#agents-talking-to-each-other) in the reference.

### Duplicates: delivery is at-least-once

In progress, with the delivery daemon (`AGENT_HUB_COMMS=1`): a message is delivered at least once, so a session can occasionally see the same message twice. The case to know is a slow Stop hook. The daemon hands the hook its queued messages under a lease (60 seconds); if the hook has not acknowledged them by then, or dies, the daemon queues them again and hands them out again. If the first hook's acknowledgement then arrives late, it is accepted and the message is settled, but the second copy has already gone out. The daemon cannot know whether the first hook showed the message to the model, so it prefers a repeat to a loss.

Every copy carries the same `msg_id`, and the text the model sees ends with "If you have already handled this msg_id, ignore this copy." A hook, relay or script that acts on messages should keep the ids it has handled and skip a repeat; an action keyed on the id (a reply, a file write) is naturally safe to run twice. The same applies to a message pushed to a cloud task: it is confirmed only when the task acknowledges it, and a task that ends without confirming is reported to the sender as possibly unread. See [docs/design/comms-contract.md](docs/design/comms-contract.md) section 1.5.

### Providers and accounts

The hub stores no credentials. Each provider authenticates itself, exactly as it does when you use its CLI directly.

| Provider | Key | Setup |
|---|---|---|
| OpenAI Codex (default) | `codex` | `codex login`, ChatGPT subscription or API key. Bundled with the install. |
| Claude | `claude` | `claude /login`, or `ANTHROPIC_API_KEY`. The adapter is fetched on demand. |
| Antigravity (Gemini 4 Argon) | `antigravity` | Install the `agy` CLI, then sign in or set `GEMINI_API_KEY`. |
| Cursor (Grok, Composer) | `cursor` | Install the Cursor CLI (`agent`), then `agent login`. |
| Google Gemini | `gemini` | Fetched on demand. Sign in with `gemini` or set `GEMINI_API_KEY`. |
| Any ACP agent | your key | Add it under `providers` in `~/.agent-hub/config.json`. |

A second account for the same vendor is one more provider entry. For a second Claude account, add a provider whose `env` sets `CLAUDE_CONFIG_DIR` to the second profile, name it something like `example`, and pass `provider: "example"`. The hub can then spread load across accounts. `agent_auth` runs a provider's login flow from inside the CLI.

### Configuration and updates

Settings live in `~/.agent-hub/config.json`, and most have an `AGENT_HUB_*` environment variable. When the hub runs from a git checkout of `main`, it updates itself at startup and falls back to the existing build if anything fails. `hub_version` reports which build is running and whether it is stale. At startup it also checks whether the provider adapters hide newer models, and `agent_update` installs them. The full list of settings is in the [reference](docs/reference.md#configuration).

## How it is designed to work

The hub follows a few rules.

Any CLI can start a session of any other CLI. Once the hub is registered in Claude Code, Codex or Antigravity, each can start agents on the others, and each agent runs under its own provider login.

Agents are meant to be off until something wakes them. An agent is a saved provider session, and the hub starts or reattaches it when a session sends it a message. Today a started agent holds a live process until you call `agent_stop`, and one lost to a restart is reattached by `agent_resume` or by addressing it again.

Orchestrators pick the agents. The session you are talking to decides which agent gets which job, and may start orchestrators of its own for larger tasks.

Your CLI session is the centre and each agent is a child process of the hub. With `AGENT_HUB_COMMS=1`, agents also message each other directly by name (`peer_send`, `agent_send`), across providers, and a subagent reports up to whoever started it with `parent_message`. Without it, the shape is a star and the orchestrator relays between agents.

## Roadmap

Everything in this section is planned. None of it exists yet.

- Long-memory agent templates. Agents with separate knowledge bases would be kept as templates, and both templates and the context of running agents would live in a database. When an agent's knowledge grows too large, the hub would split its template in two.
- Automatic routing. When a session asks for an agent, the hub would search for an existing agent suited to the task, or choose a template to start a new one. If the best agent is busy, the hub would copy its transcript and run the copy on the harness and model the caller chose.
- A nightly review. Once a day the hub would read each agent's transcripts and add to a template only what clearly belongs there, so that contexts do not fill with noise.
- Shared owner preferences. One short context, built from how the owner reacts in different situations, would be given to every agent, for example to look for the root cause of a bug rather than patch the symptom.
- Cloud lanes through a real tunnel. Summoning a cloud session for Claude, Codex and Antigravity, and the endpoint a cloud lane calls back into, are built and tested on loopback (see [Sessions across CLIs](#sessions-across-clis)). Not done yet: running the Cloudflare Tunnel steps in [docs/cloudflare-setup.md](docs/cloudflare-setup.md) end to end, so a cloud lane has actually reached the hub from outside. (Waking sessions without timers, once listed here, is built: see the same section.)
- Required registration. The hub would expect every CLI on a machine (Claude Code, Codex, Antigravity and others) and every account of a vendor to have the hub registered, with scripts or direct CLI calls to enforce it.
- A smaller tool surface. [PROPOSAL-tool-surface.md](PROPOSAL-tool-surface.md) suggests cutting the 22 registered tools to about 9 by merging rarely used ones.

## More

- [docs/reference.md](docs/reference.md): every tool and parameter, provider setup in full, the complete settings table, scripts, tests, troubleshooting and known limits.
- [docs/design/comms-contract.md](docs/design/comms-contract.md): the communication contract every provider adapter implements, the capability matrix for Claude, Codex, Antigravity and Gemini, and the build plan (in progress).
- [docs/cloudflare-setup.md](docs/cloudflare-setup.md): exposing the hub to cloud agents through a Cloudflare tunnel, step by step (in progress).
- [AGENTS.md](AGENTS.md): instructions for AI agents, both for working on this repository and for using the hub in your own project.
- [docs/design](docs/design) and [docs/cross-platform.md](docs/cross-platform.md): design notes and platform status.

## License

MIT.
