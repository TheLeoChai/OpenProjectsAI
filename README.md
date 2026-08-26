# mcp-agent-hub

An MCP server that lets Claude Code act as an **orchestrator** of other AI agents — dispatch them,
read their transcripts, interrupt them mid-thought, check their status, and hold a genuine
back-and-forth debate with them.

The first-class target is an **OpenAI Codex / ChatGPT-subscription agent**, but the design is
provider-agnostic.

## The key design decision: don't build any of it

Every hard part of this problem is already solved by a maintained open-source project, so this
server implements none of it:

| Problem | Who solves it | What we do |
|---|---|---|
| OAuth with ChatGPT, API-key auth, credential storage | the vendor CLIs (`codex`, `claude`, `gemini`) | call the protocol's `authenticate` method |
| A standard wire protocol for agent sessions | [**Agent Client Protocol** (ACP)](https://agentclientprotocol.com) — JSON-RPC 2.0 over stdio | speak it as a client |
| Protocol client, schema, types | [`@agentclientprotocol/sdk`](https://www.npmjs.com/package/@agentclientprotocol/sdk) | depend on it |
| Wrapping OpenAI Codex as an ACP agent | [`@agentclientprotocol/codex-acp`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) | spawn it |
| Wrapping Claude Code as an ACP agent | [`@zed-industries/claude-code-acp`](https://www.npmjs.com/package/@zed-industries/claude-code-acp) | spawn it |
| Wrapping Gemini as an ACP agent | Gemini CLI `--experimental-acp` | spawn it |
| Wrapping Cursor (Grok, Composer) as an ACP agent | Cursor CLI speaks ACP natively (`cursor-agent acp`) | spawn it |
| MCP server plumbing | [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk) | depend on it |

What's left — and all this repo actually is — is the **orchestration layer**: an agent registry, a
turn state machine, transcript accumulation, blocking waiters, and completion hooks.

ACP was designed so editors (Zed, Neovim, Emacs, JetBrains) can drive coding agents. It turns out an
orchestrating LLM wants exactly the same primitives an editor wants. The handshake alone hands us
every requested feature:

```
authMethods:  [ api-key (openai), chat-gpt ]           → OAuth *and* API-key auth
sessionCapabilities: resume, list, close, delete        → agent lifecycle
loadSession: true                                       → transcript replay
_meta.steering.supported: true                          → mid-turn interrupt + inject
availableModels: gpt-5.6-sol[low|medium|high|xhigh|max] → provider / model / variant
mcpCapabilities.http: true                              → nest MCP servers into the agent
```

## Install

```bash
cd mcp-agent-hub
npm install
npm run build
```

Register with Claude Code:

```bash
claude mcp add agent-hub --scope user -- node example/mcp-agent-hub/dist/index.js
```

## Authentication

**This server has no credential store, no OAuth client, and no token handling.** Every provider
authenticates itself, exactly as it does when you use its CLI directly. That is the whole reason
adding a provider is a config entry rather than a code change.

Two ways in, for any provider:

```bash
# 1. Log in with the vendor CLI once. Credentials live wherever that CLI puts them.
codex login          # ~/.codex/auth.json
cursor-agent login   # ~/.cursor/sdk/auth.json
```

```
# 2. Or drive the same flow through ACP, from inside Claude Code:
agent_auth(provider="codex")                        # list what this provider offers
agent_auth(provider="codex", method_id="chat-gpt")  # run that method
```

`agent_auth` with no `method_id` returns the provider's own `authMethods` — you never have to
guess the method id.

### OpenAI Codex

```bash
codex login status               # what am I using right now?
codex logout && codex login      # browser OAuth against your ChatGPT account
printenv OPENAI_API_KEY | codex login --with-api-key   # or a metered API key
```

`codex login` with no flags is the ChatGPT-subscription flow: it opens a browser, and
`~/.codex/auth.json` ends up holding OAuth `tokens`. The API-key path stores `OPENAI_API_KEY` in
the same file instead. The two are mutually exclusive — `logout` first when switching.

Which one you are on matters for billing, not for this server: subscription auth draws on your
ChatGPT plan's rate limits, API-key auth is metered per token.

Advertised methods: `chat-gpt`, `api-key`.

### Cursor (Grok, Composer, …)

Cursor CLI speaks ACP natively, so a Cursor subscription needs no adapter — the `cursor` provider
ships preconfigured as `cursor-agent acp`. Install the CLI, then:

```bash
cursor-agent login               # browser login, or:
export CURSOR_API_KEY=...
```

Advertised method: `cursor_login`, so `agent_auth(provider="cursor", method_id="cursor_login")`
works too.

Then pick the model the same way as any other provider:

```
agent_models(provider: "cursor")                       # what does the subscription expose?
agent_ask(agent: "grok", provider: "cursor", model: "<id from that list>", message: "...")
```

Grok is one of the models in the Cursor pool, so it arrives through the subscription you already
pay for rather than an xAI API key. Nothing in this repo changes to support it.

### Adding any other provider

If it speaks ACP, add it to `providers` in the config and it inherits everything — auth,
transcripts, steering, the event bus, `agent_ask`. If it doesn't, someone has usually written an
adapter; point the config at that instead.

## Tools

| Tool | Purpose |
|---|---|
| `agent_ask` | **One call = one exchange.** Send a message to a named agent, block, return just the reply. Creates the agent on first use. This is the debate/conversation primitive. |
| `agent_dispatch` | Start an agent with an initial prompt. Optional `provider` (`codex` \| `claude` \| `gemini` \| `cursor` \| any configured), `model` (incl. reasoning variant), `cwd`, `permission_mode`, `mcp_servers`. Returns an `agent_id`. Non-blocking unless `wait=true`. |
| `agent_transcript` | Read the conversation: `mode=latest` (last reply), `full` (every event), `turns` (per-turn summaries), `since` (incremental, with `since_seq`). |
| `agent_send` | Continue the conversation. `mode=steer` injects into the **in-flight** turn; `mode=interrupt` cancels then sends; `mode=turn` starts a fresh turn. |
| `agent_status` | State of one agent, or all of them. `starting → idle → running → awaiting_permission → completed \| failed \| stopped`. |
| `agent_wait` | **Block** until the agent finishes its turn, then return the reply. This is the orchestrator's pause. |
| `agent_stop` | Cancel, close the session, kill the adapter process. |
| `agent_permission` | Answer a parked tool-call permission request (`permission_mode="ask"`). |
| `agent_models` | List a provider's models, reasoning variants, auth methods and capabilities. |
| `agent_auth` | Run a provider's authenticate flow. |
| `agent_events` | Event-bus address plus the exact `Monitor` / background-`Bash` invocations that wake this session when an agent finishes. |

## Waking the orchestrator (read this)

**An MCP server cannot spontaneously wake its client**, and **Claude Code's `settings.json` hooks
cannot be triggered by an inbound webhook** — they fire on the session's own lifecycle
(SessionStart, PreToolUse, Stop…), not on external events.

What *does* work is a transport Claude Code can listen on. The server runs a small local event bus
on `127.0.0.1:8787` for exactly this; `agent_events` returns the addresses and the invocations.

**Push, every agent, arm once** — the `Monitor` tool turns each websocket frame into a
notification that wakes the session:

```
Monitor({ws: {url: "ws://127.0.0.1:8787/events"}, persistent: true,
         description: "agent turn completions"})
```

**Single wake, one agent** — a background Bash long-poll that exits when that agent replies; its
completion notification wakes the session:

```
Bash({command: "curl -sS 'http://127.0.0.1:8787/wait?agent_id=<ID>&timeout_s=1800'",
      run_in_background: true})
```

**External systems** POST to `http://127.0.0.1:8787/notify` and the body is republished to every
listener above — so a CI job or a deploy can wake the session through the same path.

Bus endpoints: `GET /health`, `GET /wait?agent_id=&timeout_s=&after_seq=` (long-poll; `after_seq`
replays so a reconnect cannot miss an event), `GET /events` (websocket, or SSE over plain GET),
`GET /recent` (last 200 events), `POST /notify`. Bound to loopback; set `eventsToken` to require a
bearer token, `eventsPort: 0` to disable.

Three lower-tech channels also fire on every completed turn:

- **`agent_wait`** — blocks *inside the tool call* and returns the instant the agent replies.
  In-band, needs no bus. Survives long waits via MCP progress notifications every 10s.
- **Turn marker files** — `~/.agent-hub/runs/<agent_id>/turn-<n>.json` and `latest.json`.
- **`onTurnEnd` shell command / `webhookUrl`** — run or POSTed on completion, with
  `AGENT_HUB_AGENT_ID`, `AGENT_HUB_STOP_REASON`, `AGENT_HUB_STATE`, `AGENT_HUB_TURN_INDEX`,
  `AGENT_HUB_MARKER_FILE` in the environment.

For a debate use `agent_ask` (it blocks and returns the reply). For background work use the
websocket.

## Debating a plan with GPT

The point is **frequent short exchanges**, not a one-shot review. `agent_ask` is the whole
interface — the same `agent` name continues the conversation, so there are no ids to thread:

```
agent_ask(agent: "gpt",
          persona: "a skeptical staff engineer. Disagree when you disagree. Be blunt.",
          model: "gpt-5.6-sol[high]",
          message: "I'm going to put Redis in front of Postgres reads. Where is this wrong?
                    At most 3 sentences.")

# ...Claude thinks, checks the repo, then:
agent_ask(agent: "gpt",
          message: "Our read:write ratio is 50:1 and the hot set is small. Does that change it?")
```

Round 1 pays session startup (~5s). Rounds 2+ land in **~2s**, which is what makes a real
back-and-forth possible.

By default `agent_ask` runs the partner in **discussion mode** — tool calls denied, provider
switched to its plan posture — so it argues instead of wandering off to read your repo. Pass
`allow_tools: true` when you want it to actually inspect code.

A **`/debate` skill** ships in `skills/debate/` (installed to `~/.claude/skills/debate/`) with the
full method: open with a position rather than a question, cap reply length, do your own work
between rounds, converge deliberately, and report the disagreement rather than only the
conclusion.

For a **panel**, use two names with opposed personas and put each one's argument to the other:

```
agent_ask(agent: "pro", persona: "argue FOR the proposal",     message: ...)
agent_ask(agent: "con", persona: "argue AGAINST the proposal", message: ...)
agent_ask(agent: "con", message: "Pro's strongest point was: <quote>. Answer it.")
```

`agent_transcript(agent_id: "pro", mode: "turns")` is the debate record.

## Configuration

`~/.agent-hub/config.json` (all fields optional):

```json
{
  "defaultProvider": "codex",
  "permissionMode": "auto",
  "onTurnEnd": "powershell -c \"New-BurntToastNotification -Text 'agent done'\"",
  "webhookUrl": "http://127.0.0.1:9999/agent-done",
  "maxEvents": 5000,
  "eventsPort": 8787,
  "eventsToken": null,
  "providers": {
    "codex-fast": {
      "command": "node",
      "args": ["C:/path/to/codex-acp/dist/index.js"],
      "label": "Codex, low reasoning"
    }
  }
}
```

Environment overrides: `AGENT_HUB_CONFIG`, `AGENT_HUB_STATE_DIR`, `AGENT_HUB_DEFAULT_PROVIDER`,
`AGENT_HUB_PERMISSION_MODE`, `AGENT_HUB_ON_TURN_END`, `AGENT_HUB_WEBHOOK_URL`, `AGENT_HUB_MAX_EVENTS`,
`AGENT_HUB_EVENTS_PORT`, `AGENT_HUB_EVENTS_TOKEN`.

`permissionMode` governs what happens when a spawned agent asks to run a tool:

- `auto` (default) — approve. The agent can read and edit files in its `cwd`.
- `deny` — refuse every tool call. Use for pure conversation / debate.
- `ask` — park the request; `agent_status` surfaces it and `agent_permission` answers it.

## Tests

Both tests hit the real Codex adapter and cost tokens.

```bash
npm run build
node test/smoke.mjs    # dispatch → wait → status → follow-up turn → transcript → stop
node test/steer.mjs    # mid-turn injection (asserts outcome === "injected") + marker file
node test/debate.mjs   # 3-round agent_ask debate + websocket push + long-poll + inbound webhook
```

## Adding a provider

Any ACP-speaking agent works with no code change — add it to `providers` in the config. The tools,
transcripts, steering and hooks are protocol-level, not provider-level.

## Limits

- Agents live in the server process; restarting Claude Code drops them. Transcripts survive in
  `~/.agent-hub/runs/`, and ACP exposes `session/resume` — reattaching to a previous session is
  not wired up yet.
- `mode="steer"` requires an adapter advertising `_meta.steering.supported`. Codex does. Where it
  doesn't, the server falls back to cancel-then-prompt and reports `outcome: "startedNewTurn"`.
- Only text prompts are supported. ACP also carries images and embedded context.
