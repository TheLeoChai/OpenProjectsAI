# mcp-agent-hub

An MCP server that turns Claude Code into an **orchestrator of other AI agents**.

Dispatch a GPT agent, argue with it, interrupt it mid-thought, read its transcript, run a panel of
models against each other, or hand one a long job and get woken when it finishes — all from inside
a Claude Code session.

```
agent_ask(agent: "gpt",
          persona: "a skeptical staff engineer. Disagree when you disagree. Be blunt.",
          model: "gpt-5.6-sol[high]",
          message: "I'm putting Redis in front of Postgres reads. Where is this wrong?")

→ "Not yet. First prove Postgres reads dominate p99 and exhaust indexing, query tuning, and
   connection-pool fixes; Redis adds invalidation bugs and operational overhead."
```

First round ~5s (session startup), every round after that **~2s**. That latency is the whole point:
it makes a real back-and-forth possible instead of a one-shot review.

---

## Table of contents

- [Why this exists](#why-this-exists)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Install](#install)
- [Connecting it to Claude Code](#connecting-it-to-claude-code)
- [Providers and authentication](#providers-and-authentication)
  - [OpenAI Codex](#openai-codex-chatgpt-subscription-or-api-key)
  - [Anthropic Claude](#anthropic-claude)
  - [Cursor (Grok, Composer)](#cursor-grok-composer)
  - [Google Gemini](#google-gemini)
  - [Any other ACP agent](#any-other-acp-agent)
- [Features](#features)
- [Tool reference](#tool-reference)
- [Using it: debating a decision](#using-it-debating-a-decision)
- [Using it: long jobs and being woken](#using-it-long-jobs-and-being-woken)
- [The /debate skill](#the-debate-skill)
- [Configuration](#configuration)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- [Limits and known gaps](#limits-and-known-gaps)

---

## Why this exists

Handing a plan to a reviewing agent gets you comments on a finished plan. What you usually want is
to have the plan *changed while you are still writing it*, because you had to defend each claim as
you made it. That needs frequent, cheap, short exchanges — not one big review.

The second reason is disagreement that isn't yours. A Claude Code session reasoning with itself
shares all of its own blind spots. A GPT or Grok agent brings a different training run and a
genuinely different prior.

### The design decision: build almost none of it

Every hard part of this problem is already solved by a maintained open-source project, so this
server implements none of them:

| Problem | Who solves it | What we do |
|---|---|---|
| OAuth, API keys, credential storage | the vendor CLIs (`codex`, `agent`, `gemini`) | call the protocol's `authenticate` method |
| A standard wire protocol for agent sessions | [**Agent Client Protocol** (ACP)](https://agentclientprotocol.com) — JSON-RPC 2.0 over stdio | speak it as a client |
| Protocol client, schema, types | [`@agentclientprotocol/sdk`](https://www.npmjs.com/package/@agentclientprotocol/sdk) | depend on it |
| Wrapping OpenAI Codex as an ACP agent | [`@agentclientprotocol/codex-acp`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) | spawn it |
| Wrapping Claude Code as an ACP agent | [`@zed-industries/claude-code-acp`](https://www.npmjs.com/package/@zed-industries/claude-code-acp) | spawn it |
| Wrapping Cursor (Grok, Composer) | Cursor CLI speaks ACP natively | spawn it |
| Wrapping Gemini | Gemini CLI `--experimental-acp` | spawn it |
| MCP server plumbing | [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) | depend on it |

What's left — and all this repo actually is — is the **orchestration layer**: an agent registry, a
turn state machine, transcript accumulation, blocking waiters, and a wake-up event bus.

ACP was designed so editors (Zed, Neovim, Emacs, JetBrains) could drive coding agents. It turns out
an orchestrating LLM wants the same primitives an editor wants. The handshake alone hands over
every feature this project needed:

```
authMethods:  [ api-key (openai), chat-gpt ]           → OAuth *and* API-key auth
sessionCapabilities: resume, list, close, delete        → agent lifecycle
loadSession: true                                       → transcript replay
_meta.steering.supported: true                          → mid-turn interrupt + inject
availableModels: gpt-5.6-sol[low|medium|high|xhigh|max] → provider / model / reasoning variant
```

---

## How it works

There is no model-to-model link. It is a star, and Claude Code is the centre — every round is the
orchestrator deciding what to say, calling one tool, and reading one reply.

```
You
 │
 ▼
Claude Code ──── MCP (stdio JSON-RPC) ────► mcp-agent-hub          (node process; holds all state)
                                                 │
                                                 │ ACP (stdio JSON-RPC)
                                                 ▼
                                          codex-acp / agent acp    (child process, one per agent)
                                                 │
                                                 │ HTTPS + that vendor's credentials
                                                 ▼
                                           OpenAI / Anthropic / Cursor
```

### What each party sees

| Who | Sees |
|---|---|
| **Claude Code** | Its own tool arguments and the JSON reply. Not the raw event stream unless it calls `agent_transcript` |
| **mcp-agent-hub** | Everything, both directions — every chunk, tool call and token count. Owns the transcript |
| **The spawned agent** | Only the message text it was sent, plus its own earlier turns in that session |
| **The vendor API** | That same text, wrapped in the adapter's system preamble |

The spawned agent **cannot see your Claude Code session** — not your messages, not your repo, not
the fact that Claude Code exists. When you say "I checked the code" and paste six lines, those six
lines are all it knows about that file. It cannot look unless you pass `allow_tools: true`.

It also cannot initiate anything. It has no channel to you, and none to another agent.

---

## Requirements

- **Node.js 20+**
- **Claude Code** (or any MCP client)
- A paid account with at least one provider — see [authentication](#providers-and-authentication)

You do **not** need to install the Codex, Claude or Gemini CLIs globally. `npm install` brings the
Codex adapter (and its `codex` binary) into `node_modules`, and the Claude and Gemini adapters are
fetched on demand. **Cursor is the exception** — its CLI is a separately distributed binary.

---

## Install

```bash
git clone https://github.com/exampleGW/mcp-agent-hub.git
cd mcp-agent-hub
npm install
npm run build
```

---

## Connecting it to Claude Code

```bash
claude mcp add agent-hub --scope user -- node /absolute/path/to/mcp-agent-hub/dist/index.js
```

`--scope user` makes it available in every project. Use `--scope project` to limit it to one repo.

**Restart Claude Code**, then confirm:

```
agent_status()
```

which lists live agents plus the configured providers and the event-bus address. If the tools do
not appear, `claude mcp list` shows whether the server is registered and connecting.

Install the optional `/debate` skill too — see [The /debate skill](#the-debate-skill).

---

## Providers and authentication

**This server has no credential store, no OAuth client, and no token handling.** Every provider
authenticates itself, exactly as it does when you use its CLI directly. That is why adding a
provider is a config entry rather than a code change, and why no credential ever passes through
this process.

Two routes into any provider:

```bash
# 1. Log in with the vendor CLI once. Credentials live wherever that CLI puts them.
codex login          # → ~/.codex/auth.json
agent login          # → ~/.cursor/sdk/auth.json
```

```
# 2. Or drive the same flow over ACP, from inside Claude Code:
agent_auth(provider: "codex")                        # list what this provider offers
agent_auth(provider: "codex", method_id: "chat-gpt") # run that method
```

`agent_auth` with no `method_id` returns the provider's own advertised `authMethods`, so you never
have to guess a method id.

### OpenAI Codex (ChatGPT subscription or API key)

The default provider. Two mutually exclusive modes:

```bash
codex login status                                     # which am I on?
codex logout && codex login                            # → ChatGPT subscription (browser OAuth)
printenv OPENAI_API_KEY | codex login --with-api-key   # → metered API key
```

|  | API key | ChatGPT subscription |
|---|---|---|
| `auth.json` holds | `OPENAI_API_KEY` | OAuth `tokens` |
| Billing | per token, OpenAI API account | included in your plan |
| Limit | your spend | your plan's rate limits |

Both write to `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`). The bundled adapter reads that
same file, so one login configures both your CLI and this server. `logout` first when switching —
the two modes cannot coexist.

Subscription auth needs a paid ChatGPT plan; Codex is not on the free tier.

Advertised methods: `chat-gpt`, `api-key`.

### Anthropic Claude

Wraps the Claude Agent SDK, so you can put a Claude agent in the room alongside GPT and argue the
other side. Auth follows the SDK's own resolution — existing Claude Code credentials, or
`ANTHROPIC_API_KEY`. The adapter advertises one method:

```
agent_auth(provider: "claude")
→ [{ id: "claude-login", name: "Log in with Claude Code",
     description: "Run `claude /login` in the terminal" }]
```

**Nesting:** the adapter refuses to start when it detects Claude Code's own session markers
("Claude Code cannot be launched inside another Claude Code session") — and since this server is
normally spawned *by* Claude Code, it inherits them. The `claude` provider therefore strips
`CLAUDECODE` and friends from the child environment via `unsetEnv`, so a Claude agent works from
inside a Claude Code session. Any provider entry can do the same:

```json
{ "providers": { "my-agent": { "command": "...", "args": [], "unsetEnv": ["SOME_MARKER"] } } }
```

### Cursor (Grok, Composer)

Cursor CLI speaks ACP natively, so a Cursor subscription needs no third-party adapter. It is the
one provider whose CLI you must install yourself.

**1. Install the CLI.** This is separate from the Cursor editor — an old editor install does not
matter, and having the editor does not give you the CLI.

```powershell
irm 'https://cursor.com/install?win32=true' | iex     # Windows
```
```bash
curl https://cursor.com/install -fsS | bash           # macOS / Linux / WSL
```

It installs to `~/.local/bin`. Restart your shell afterwards so PATH updates.

**2. Verify and log in.** Note the binary is called `agent` on current releases; older installs
call it `cursor-agent`. This server probes for both.

```bash
agent --version
agent login
```

**3. Use it.** Grok and Composer come through the subscription you already pay for, not an xAI API
key:

```
agent_models(provider: "cursor")     # what your subscription exposes
agent_ask(agent: "grok", provider: "cursor", model: "<id from that list>",
          persona: "argue against this", message: "...")
```

Advertised method: `cursor_login`.

### Google Gemini

Fetched on demand via `npx`. Authenticate with `gemini` directly (Google login or `GEMINI_API_KEY`).

### Any other ACP agent

If it speaks ACP, add it to `providers` in the config and it inherits everything — auth,
transcripts, steering, the event bus, `agent_ask`. No code change:

```json
{
  "providers": {
    "my-agent": { "command": "my-agent-binary", "args": ["acp"], "label": "My agent" }
  }
}
```

If it doesn't speak ACP, someone has usually written an adapter — point the config at that instead.

---

## Features

- **Conversation** — `agent_ask` is one call per exchange, keyed by a friendly name. No ids to
  thread, no dispatch/wait pairing.
- **Discussion mode** — partners default to arguing rather than acting: tool calls denied, provider
  switched into its plan posture. `allow_tools: true` when you want it reading the repo.
- **Personas** — pin a role for the life of a conversation, so you get objections instead of
  agreement.
- **Model and reasoning-variant selection** — `gpt-5.6-sol[low]` through `[max]`.
- **Mid-turn steering** — inject an instruction into a running turn without killing it. The agent
  picks it up at its next step and abandons what it was doing.
- **Full transcripts** — per-turn summaries, complete event streams, or incremental reads.
- **Panels** — several agents at once, each with its own name, persona, model and provider.
- **Wake-ups** — a websocket, an HTTP long-poll, and an inbound webhook, so a background agent can
  wake the session instead of being polled.
- **Permission control** — approve, deny, or park a spawned agent's tool calls for your decision.
- **Provider-agnostic** — everything above is protocol-level, not vendor-level.

---

## Tool reference

| Tool | Purpose |
|---|---|
| `agent_ask` | **One call = one exchange.** Message a named agent, block, return just the reply. Creates the agent on first use. The conversation primitive. |
| `agent_dispatch` | Start an agent with an initial prompt; returns an `agent_id`. Non-blocking unless `wait: true`. |
| `agent_send` | Continue a conversation. `mode: "steer"` injects into the in-flight turn; `"interrupt"` cancels then sends; `"turn"` starts a fresh turn. |
| `agent_wait` | Block until the agent finishes its turn, then return the reply. The orchestrator's pause. |
| `agent_transcript` | `mode`: `latest` \| `full` \| `turns` \| `since`. `turns` is the debate record. |
| `agent_status` | State of one agent, or all of them. |
| `agent_stop` | Cancel, close the session, kill the adapter process. |
| `agent_permission` | Answer a parked tool-call permission request. |
| `agent_models` | A provider's models, reasoning variants, auth methods and capabilities. |
| `agent_auth` | Run a provider's authenticate flow. |
| `agent_events` | Event-bus address plus the exact wake-up invocations. |

### `agent_ask`

| Param | Notes |
|---|---|
| `agent` | Handle for this partner, e.g. `"gpt"`. Reused across calls to continue the conversation |
| `message` | What to say this round |
| `persona` | Creation-time only. Role held for the whole conversation |
| `provider` / `model` / `cwd` | Creation-time only |
| `allow_tools` | Creation-time only. Lets it read/edit files. Much slower |
| `timeout_s` | Default 300 |
| `include_reasoning` | Also return the reasoning chunks |

Returns `{agent, agent_id, created, model, round, reply, timed_out, error}`.

A busy agent is an **error**, not a silent steer — that would conflate two conversations into one
turn record. Use `agent_send(mode: "steer")` for deliberate mid-turn injection, or `agent_wait` to
wait for the agent to be free.

### Agent states

```
starting → idle → running → awaiting_permission → completed | failed | stopped
```

### Permission modes

- `auto` (default for `agent_dispatch`) — approve tool calls. The agent can read and edit files in
  its `cwd`.
- `deny` (default for `agent_ask`) — refuse every tool call. Correct for debate.
- `ask` — park the request; `agent_status` surfaces it, `agent_permission` answers it.

---

## Using it: debating a decision

**Open with a position, not a question.** A question gets a survey of options; a position gets a
real objection.

```
agent_ask(agent: "gpt",
          persona: "a skeptical staff engineer who has shipped multi-agent systems.
                    Push back hard on complexity that buys little. Be blunt and brief.",
          model: "gpt-5.6-sol[high]",
          message: "I'm going to <decision>, because <reason>. Constraints: <constraints>.
                    Where is this wrong? At most 4 sentences.")
```

**Do your own work between calls.** Read the file it referenced; check whether the objection holds
in your codebase. This is the part that makes it worth doing.

**Push back with evidence:**

```
agent_ask(agent: "gpt",
          message: "That fails here: <specific fact>. Does your objection stand?")
```

**Converge deliberately**, after 3–6 rounds:

```
agent_ask(agent: "gpt",
          message: "We agree on <X> and still disagree on <Y>. Final position on Y in one
                    sentence, plus the one thing that would change your mind.")
```

**Report the disagreement, not just the conclusion.** A debate whose output is "we agreed" was
probably a bad debate.

### What makes it work

- **Cap every reply** — "at most 3 sentences". Uncapped replies turn a 2-second exchange into a
  40-second essay and kill the rhythm.
- **Give the persona a stake.** A neutral assistant agrees with you.
- **Keep tools off** (the default). Paste the relevant 20 lines rather than describing them — it
  cannot see your repo.
- **Raise the model for hard problems.** `[high]`/`[xhigh]` think harder; `[low]` is for fast
  back-and-forth.
- **You are not obliged to agree.** You have the codebase; it has an opinion.

### Panels

Two partners with opposed personas, each answering the other's argument:

```
agent_ask(agent: "pro", persona: "argue FOR the proposal",     message: ...)
agent_ask(agent: "con", persona: "argue AGAINST the proposal", message: ...)
agent_ask(agent: "con", message: "Pro's strongest point was: <quote>. Answer it.")
```

Mix providers for genuinely independent priors:

```
agent_ask(agent: "gpt",  provider: "codex",  ...)
agent_ask(agent: "grok", provider: "cursor", ...)
agent_ask(agent: "cl",   provider: "claude", ...)
```

`agent_transcript(agent_id: "pro", mode: "turns")` gives the full record.

Call `agent_stop` when done — each partner holds a live process.

---

## Using it: long jobs and being woken

For real work rather than conversation, don't sit blocked:

```
agent_dispatch(prompt: "...", provider: "codex", allow_tools: true, wait: false)
→ {agent_id: "..."}
```

**An MCP server cannot spontaneously wake its client**, and **Claude Code's `settings.json` hooks
cannot be triggered by an inbound webhook** — they fire on the session's own lifecycle
(SessionStart, PreToolUse, Stop…), not on external events.

What works is a transport Claude Code can listen on. The server runs a local event bus on
`127.0.0.1:8787`; `agent_events` returns the addresses and the exact invocations.

**Push, every agent, arm once** — each websocket frame becomes a notification that wakes the
session:

```
Monitor({ws: {url: "ws://127.0.0.1:8787/events"}, persistent: true,
         description: "agent turn completions"})
```

**Single wake, one agent** — a background long-poll that exits when that agent replies:

```
Bash({command: "curl -sS 'http://127.0.0.1:8787/wait?agent_id=<ID>&timeout_s=1800'",
      run_in_background: true})
```

**From an external system** — CI, a deploy, anything:

```bash
curl -X POST http://127.0.0.1:8787/notify -H 'content-type: application/json' \
     -d '{"type":"external","message":"deploy finished"}'
```

The body is republished to every listener above.

### Bus endpoints

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness |
| `GET /wait?agent_id=&timeout_s=&after_seq=` | Long-poll. `after_seq` replays so a reconnect cannot miss an event |
| `GET /events` | Websocket, or SSE over a plain GET |
| `GET /recent` | Last 200 events |
| `POST /notify` | Inbound webhook |

Bound to loopback. Set `eventsToken` to require a bearer token, `eventsPort: 0` to disable.

### Lower-tech channels

Every completed turn also:

- writes `~/.agent-hub/runs/<agent_id>/turn-<n>.json` and `latest.json`
- runs the `onTurnEnd` shell command with `AGENT_HUB_AGENT_ID`, `AGENT_HUB_STOP_REASON`,
  `AGENT_HUB_STATE`, `AGENT_HUB_TURN_INDEX`, `AGENT_HUB_MARKER_FILE` in the environment
- POSTs the same payload to `webhookUrl`

---

## The /debate skill

A Claude Code skill that encodes the method above, so debating is a reflex rather than something
you have to remember to orchestrate.

```bash
mkdir -p ~/.claude/skills/debate
cp skills/debate/SKILL.md ~/.claude/skills/debate/SKILL.md
```

Restart Claude Code. Then `/debate`, or just ask for a second opinion — the skill's description
triggers on "debate", "argue this out", "get a second opinion", "check this with GPT".

---

## Configuration

`~/.agent-hub/config.json`, all fields optional:

```json
{
  "defaultProvider": "codex",
  "permissionMode": "auto",
  "eventsPort": 8787,
  "eventsToken": null,
  "maxEvents": 5000,
  "onTurnEnd": "powershell -c \"New-BurntToastNotification -Text 'agent done'\"",
  "webhookUrl": "http://127.0.0.1:9999/agent-done",
  "providers": {
    "codex-fast": {
      "command": "node",
      "args": ["/path/to/codex-acp/dist/index.js"],
      "label": "Codex, low reasoning"
    }
  }
}
```

Providers you define are merged over the built-ins, so you can override one without redefining the
rest.

Environment overrides: `AGENT_HUB_CONFIG`, `AGENT_HUB_STATE_DIR`, `AGENT_HUB_DEFAULT_PROVIDER`,
`AGENT_HUB_PERMISSION_MODE`, `AGENT_HUB_ON_TURN_END`, `AGENT_HUB_WEBHOOK_URL`,
`AGENT_HUB_MAX_EVENTS`, `AGENT_HUB_EVENTS_PORT`, `AGENT_HUB_EVENTS_TOKEN`.

---

## Tests

The suites drive the built server over stdio exactly the way Claude Code does, and hit the **real**
Codex adapter — they cost tokens.

```bash
npm run build
node test/smoke.mjs    # dispatch → wait → status → follow-up turn → transcript → stop
node test/steer.mjs    # mid-turn injection (asserts outcome === "injected") + marker file
node test/busy.mjs     # agent_ask refuses a busy target; agent_send(steer) still works
node test/debate.mjs   # multi-round agent_ask + websocket push + long-poll + inbound webhook
node test/panel.mjs    # cross-provider: a Codex agent and a Claude agent argue opposite sides
```

Each prints `… OK` on success. `panel.mjs` additionally needs Anthropic credentials, since it
spawns the `claude` provider as well as `codex`.

**If you write your own harness:** `StdioClientTransport` passes only a small allowlist of
environment variables by default (`PATH`, `USERPROFILE`, `APPDATA`, …), which starves the spawned
adapters of their credentials and surfaces as a confusing `Internal error` at session start. Claude
Code hands its MCP servers the full user environment, so pass `env: process.env` to match it — as
every suite in `test/` does.

---

## Troubleshooting

**Tools don't appear in Claude Code.** Restart it — MCP servers are picked up at startup.
`claude mcp list` shows registration state.

**`spawn EINVAL` on Windows.** Node cannot spawn a `.cmd` without a shell. Providers resolve a real
executable rather than a shim; if you added a custom provider pointing at a `.cmd`, point it at the
underlying binary or its JS entry point instead.

**`failed to start provider "claude": Internal error`.** Almost always missing credentials rather
than a spawn problem. If you are driving the server from your own script, see the `env:
process.env` note under [Tests](#tests). Otherwise run `claude /login`.

**`failed to start provider "cursor"`.** The Cursor CLI isn't installed or isn't on PATH. It is
separate from the Cursor editor — see [Cursor](#cursor-grok-composer). Restart your shell after
installing.

**Event bus disabled / port in use.** The bus walks 10 ports from `eventsPort`. Claude Code's own
registered server usually holds 8787, so a second instance lands on 8788 — `agent_events` always
returns the live address, so read it rather than assuming. Set `eventsPort: 0` to disable.

**An agent hangs.** `agent_status()` shows its state. `awaiting_permission` with entries under
`pending_permissions` means it is blocked on your decision — answer with `agent_permission`.
`agent_stop` kills it.

**Replies are slow or long.** Cap them in the prompt, and drop to a lower reasoning variant.
`allow_tools: true` is much slower than discussion mode.

**Which credential am I actually using?** `codex login status`, or read
`~/.codex/auth.json` — `auth_mode: apikey` versus OAuth `tokens`.

---

## Limits and known gaps

- **Agents live in the server process.** Restarting Claude Code drops them. Transcripts survive in
  `~/.agent-hub/runs/`, and ACP exposes `session/resume`, but reattaching is not wired up.
- **Agents cannot talk to each other.** The topology is a star and the orchestrator relays every
  turn. Codex accepts MCP servers over HTTP only, and this server is stdio, so peer-to-peer would
  need an MCP-over-HTTP endpoint. Deliberately unbuilt: peer calls introduce cycles, reentrancy and
  unclear transcript ownership, and the relay cost has not been measured.
- **Agents cannot ask the orchestrator questions.** The only inbound channel is tool-permission
  requests, and most agents only raise those for escalated actions. ACP defines `elicitation/create`
  for this, but the adapters do not appear to use it.
- **`mode: "steer"`** needs an adapter advertising `_meta.steering.supported`. Codex does. Elsewhere
  the server falls back to cancel-then-prompt and reports `outcome: "startedNewTurn"`.
- **Text prompts only.** ACP also carries images and embedded context.
- **Reasoning can leak into replies** on a turn where a denied tool call gets narrated.
- **Agents do not survive a restart of the server**, and there is no persistence of the registry
  itself — only of the per-turn transcripts under `~/.agent-hub/runs/`.

---

## License

MIT.
