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

To drive a **ChatGPT subscription** rather than a metered API key:

```bash
codex logout && codex login      # browser OAuth, credentials land in ~/.codex/auth.json
```

Or from inside Claude Code:

```
agent_auth(provider="codex")                      # list available methods
agent_auth(provider="codex", method_id="chat-gpt")  # start the OAuth flow
```

Credentials are stored by the vendor CLI. This server never sees, stores, or proxies them.

## Tools

| Tool | Purpose |
|---|---|
| `agent_dispatch` | Start an agent with an initial prompt. Optional `provider`, `model` (incl. reasoning variant), `cwd`, `permission_mode`, `mcp_servers`. Returns an `agent_id`. Non-blocking unless `wait=true`. |
| `agent_transcript` | Read the conversation: `mode=latest` (last reply), `full` (every event), `turns` (per-turn summaries), `since` (incremental, with `since_seq`). |
| `agent_send` | Continue the conversation. `mode=steer` injects into the **in-flight** turn; `mode=interrupt` cancels then sends; `mode=turn` starts a fresh turn. |
| `agent_status` | State of one agent, or all of them. `starting → idle → running → awaiting_permission → completed \| failed \| stopped`. |
| `agent_wait` | **Block** until the agent finishes its turn, then return the reply. This is the orchestrator's pause. |
| `agent_stop` | Cancel, close the session, kill the adapter process. |
| `agent_permission` | Answer a parked tool-call permission request (`permission_mode="ask"`). |
| `agent_models` | List a provider's models, reasoning variants, auth methods and capabilities. |
| `agent_auth` | Run a provider's authenticate flow. |

## How completion notification works (read this)

**An MCP server cannot spontaneously wake its client.** MCP has no push channel that causes Claude
Code to start thinking. Anything claiming otherwise is polling. So completion is published four
ways and you pick the one that fits:

1. **`agent_wait` (primary).** The orchestrator blocks *inside the tool call* and the call returns
   the instant the agent replies. Functionally this is "pause, then wake on response" — it just
   happens to be in-band. Long waits stay alive because the server emits MCP progress
   notifications every 10s, which resets the client's request timeout.
2. **Turn marker files.** Every completed turn writes
   `~/.agent-hub/runs/<agent_id>/turn-<n>.json` and `latest.json`. Pollable from a
   `/loop`, a cron, or a Claude Code hook.
3. **`onTurnEnd` shell command.** Runs on turn completion with `AGENT_HUB_AGENT_ID`,
   `AGENT_HUB_STOP_REASON`, `AGENT_HUB_STATE`, `AGENT_HUB_TURN_INDEX`, `AGENT_HUB_MARKER_FILE` in
   the environment. The closest thing to a real callback.
4. **`webhookUrl`.** The same payload POSTed as JSON.

For a debate, use #1. For fire-and-forget background work, use #2 or #3.

## Debate recipe

```
a = agent_dispatch(prompt="Argue FOR X. One paragraph.", provider="codex",
                   model="gpt-5.6-sol[high]", name="pro", wait=true)

# Claude reads a.reply, forms its own counter-argument, then:
r = agent_send(agent_id=a.agent_id, message="<Claude's rebuttal>", mode="turn", wait=true)

# ...repeat. agent_transcript(mode="turns") gives the full debate record.
```

Run several `agent_dispatch` calls to hold a panel: each returns its own `agent_id` and they run
concurrently.

## Configuration

`~/.agent-hub/config.json` (all fields optional):

```json
{
  "defaultProvider": "codex",
  "permissionMode": "auto",
  "onTurnEnd": "powershell -c \"New-BurntToastNotification -Text 'agent done'\"",
  "webhookUrl": "http://127.0.0.1:9999/agent-done",
  "maxEvents": 5000,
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
`AGENT_HUB_PERMISSION_MODE`, `AGENT_HUB_ON_TURN_END`, `AGENT_HUB_WEBHOOK_URL`, `AGENT_HUB_MAX_EVENTS`.

`permissionMode` governs what happens when a spawned agent asks to run a tool:

- `auto` (default) — approve. The agent can read and edit files in its `cwd`.
- `deny` — refuse every tool call. Use for pure conversation / debate.
- `ask` — park the request; `agent_status` surfaces it and `agent_permission` answers it.

## Tests

Both tests hit the real Codex adapter and cost tokens.

```bash
npm run build
node test/smoke.mjs   # dispatch → wait → status → follow-up turn → transcript → stop
node test/steer.mjs   # mid-turn injection (asserts outcome === "injected") + marker file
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
