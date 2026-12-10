# Reference

Technical reference for mcp-agent-hub: install and update details, provider setup, every tool and parameter, configuration, scripts, tests, troubleshooting and known limits. For an overview and a quick start, read the [README](../README.md) first.

Contents: [Why this exists](#why-this-exists), [How it works](#how-it-works), [Requirements](#requirements), [Install](#install), [Connecting it to a CLI](#connecting-it-to-claude-code), [Providers and authentication](#providers-and-authentication), [Features](#features), [Models and reasoning level](#models-and-reasoning-level), [Tool reference](#tool-reference), [Cross-CLI sessions](#cross-cli-sessions-and-subagent-messaging), [Debating a decision](#using-it-debating-a-decision), [Long jobs and wake-ups](#using-it-long-jobs-and-being-woken), [The debate method](#the-debate-method), [Configuration](#configuration), [Maintenance scripts](#maintenance-scripts), [Tests](#tests), [Troubleshooting](#troubleshooting), [Limits and known gaps](#limits-and-known-gaps).

## Why this exists

Handing a plan to a reviewing agent gets you comments on a finished plan. What you usually want is
to have the plan *changed while you are still writing it*, because you had to defend each claim as
you made it. That needs frequent, cheap, short exchanges — not one big review.

The second reason is disagreement that isn't yours. A Claude Code session reasoning with itself
shares all of its own blind spots. A GPT, Gemini 4 Argon or Grok agent brings a different training
run and a genuinely different prior.

### The design decision: build almost none of it

Every hard part of this problem is already solved by a maintained open-source project, so this
server implements none of them:

| Problem | Who solves it | What we do |
|---|---|---|
| OAuth, API keys, credential storage | the vendor CLIs (`codex`, `agy`, `agent`, `gemini`) | call the protocol's `authenticate` method |
| A standard wire protocol for agent sessions | [**Agent Client Protocol** (ACP)](https://agentclientprotocol.com) — JSON-RPC 2.0 over stdio | speak it as a client |
| Protocol client, schema, types | [`@agentclientprotocol/sdk`](https://www.npmjs.com/package/@agentclientprotocol/sdk) | depend on it |
| Wrapping OpenAI Codex as an ACP agent | [`@agentclientprotocol/codex-acp`](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) | spawn it |
| Wrapping Claude as an ACP agent | [`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp) | spawn it |
| Wrapping Google Antigravity (Gemini 4 Argon) | Antigravity CLI (`agy acp`) speaks ACP natively | spawn it |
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

For a debate or a dispatch, the shape is a star with Claude Code at the centre: every round is the
orchestrator deciding what to say, calling one tool, and reading one reply. With `AGENT_HUB_COMMS=1`,
agents can also message each other directly by name, across providers; see
[Agents talking to each other](#agents-talking-to-each-other).

```
You
 │
 ▼
Claude Code ──── MCP (stdio JSON-RPC) ────► mcp-agent-hub          (node process; holds all state)
                                                 │
                                                 │ ACP (stdio JSON-RPC)
                                                 ▼
                                          codex-acp / agy acp      (child process, one per agent)
                                                 │
                                                 │ HTTPS + that vendor's credentials
                                                 ▼
                                           OpenAI / Anthropic / Google / Cursor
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

- **Node.js 22+** on Windows, Linux or macOS. CI runs the token-free suite on all three with
  Node 22 and 24 (see [Tests](#tests)). The floor is 22 because the bundled Claude adapter
  requires it, and because Node 20 went out of support in April 2026 — `test/bundled-adapters.test.mjs`
  starts each bundled adapter for real and keeps this claim, package.json and CI in step.
- **Claude Code** (or any MCP client)
- A paid account with at least one provider — see [authentication](#providers-and-authentication)

You do **not** need to install the Codex, Claude or Gemini CLIs globally. `npm install` brings the
Codex adapter (and its `codex` binary) into `node_modules`, and the Claude and Gemini adapters are
fetched on demand. **Antigravity (`agy`) and Cursor (`agent`) are the exceptions** — their CLIs are
separately distributed native binaries that speak ACP directly.

---

## Install

```bash
git clone https://github.com/TheLeoChai/OpenProjectsAI.git mcp-agent-hub
cd mcp-agent-hub
npm install
npm run build
```

### Running the newest build

Run the hub from a git checkout of `main` and it keeps itself current. Each time a client starts it
(every new Claude Code session spawns its own hub), the hub, before it starts serving:

1. runs `git fetch origin main` and, if the checkout is behind, `git merge --ff-only origin/main`;
2. if `dist/` was not built from the commit now checked out, runs `npm install` (only when
   `package.json` or `package-lock.json` differ from what the current build was installed with),
   compiles into a staging directory, starts the staged build as an MCP server and lists its tools;
3. swaps the staged build into `dist/` with two renames, then loads it.

So after a PR merges, the next session runs it with no manual steps.

**Fail-safe.** If the fetch, merge, install, build or check fails, `dist/` is left exactly as it was
and that build serves; the reason goes to stderr and into `hub_version`'s `startup_update`. A build
or check that failed is not retried for the same commit on every start — the next commit, or a
manual `npm run build`, clears it.

**Local changes are never discarded.** The only command that touches the working tree is
`git merge --ff-only`. It carries uncommitted edits along (an uncommitted adapter bump in
`package.json`, say), and refuses outright, changing nothing, when the update would overwrite one —
that is reported as `failed` at step `merge`, and stays that way until you commit, upstream or
revert the edit. Nothing is stashed, reset or checked out. A checkout on another branch, on a
detached HEAD, or with local commits that diverge from `origin/main` is left alone.

**Bounded.** The hub waits at most `selfUpdateTimeoutMs` (default 20s) before it starts serving. If
the update is still going — usually a slow `npm install` — it finishes in the background for the
next session, and this session reports itself stale.

**One hub builds at a time.** Hubs share the checkout, so the update runs under a lock file
(`.self-update/lock`; a lock whose process has died, or that is over 30 minutes old, is taken over).
A hub that finds the lock held waits within its time budget, then re-checks — usually finding the
other hub has already built what it needed — or starts on the current build and reports `busy`.
Hubs that are already running are unaffected by the swap: their code is loaded in memory.

**Running sessions are not hot-reloaded.** A hub's agents are child processes of the hub, so
replacing the process would kill them mid-turn. Instead `hub_version` (and the `build` field of
`agent_status`) says whether the session is stale — a newer build is in `dist/`, or the build is
behind `origin/main` — and a reconnect loads the new build (in Claude Code, `/mcp` → reconnect).
Agents survive that through the saved registry: see [Resuming a run](#resuming-a-run).

```
hub_version()              # version, commit, built_at, stale, stale_reasons, startup_update
hub_version(fetch: true)   # compare against a fresh fetch of origin/main instead of the last one
```

Use it to check that a feature is deployed before relying on it: `commit` is the build this
process is running, not whatever is on disk.

The check runs the staged build in a scratch folder (`%TEMP%\agent-hub-check-*` on Windows), which is removed once that process has exited. If Windows still refuses (EPERM), the folder is left for the OS temp cleaner; a cleanup failure never fails the update or stops the hub.

Turn it off with `AGENT_HUB_SELF_UPDATE=0` or `"selfUpdate": false` in the config. It is also off
when the hub is not a git checkout, under `npm run dev`, and in nested hubs. `npm run build`
writes `dist/build-info.json`, which is how a hub knows what it was built from; a build without it
reports its commit as unknown and is rebuilt on the next start.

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

Install the optional `/debate` skill too — see [The debate method](#the-debate-method).

### Connecting it to Antigravity

Add `agent-hub` to `~/.gemini/config/mcp_config.json` (user-wide) or `.agents/mcp_config.json`
(project-scoped). Either file is fine for your own agy sessions: an agy worker the hub starts never calls an agent-hub
entry of either one (the home file's entry is left out of its profile copy, and the hub refuses its calls to the
workspace file's entry; see "Which MCP servers a dispatched agent has" under [Nested orchestration](#nested-orchestration)):

```json
{
  "mcpServers": {
    "agent-hub": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-agent-hub/dist/index.js"],
      "timeoutSeconds": 600
    }
  }
}
```

### Connecting it to OpenCode

`opencode.json` in your project (or `~/.config/opencode/opencode.json` for all projects):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "agent-hub": {
      "type": "local",
      "command": ["node", "/absolute/path/to/mcp-agent-hub/dist/index.js"],
      "enabled": true
    }
  }
}
```

If the spawned adapters report an opaque `Internal error` at session start, OpenCode is
withholding the credentials they need — pass them through with the `environment` field.

OpenCode has no skills, so put the debate method in your project's `AGENTS.md` instead —
see [What to put in AGENTS.md](#what-to-put-in-agentsmd).

OpenCode is the better host for background work: unlike Claude Code it accepts inbound
messages, so finished turns can be pushed straight into a live session. See
[long jobs and being woken](#using-it-long-jobs-and-being-woken).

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
agy                  # → Google OAuth / API key login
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

### Google Antigravity (Gemini 4 Argon)

Antigravity CLI (`agy`) speaks ACP natively via `agy acp` and exposes **Gemini 4 Argon**
(`gemini-4-argon` and per-tier `gemini-4-argon-low`, `gemini-4-argon-medium`,
`gemini-4-argon-high`) alongside `gemini-3.8-flash`.

**1. Install the CLI.**

```powershell
irm https://antigravity.google/install.ps1 | iex      # Windows
```
```bash
curl -fsSL https://antigravity.google/install.sh | sh # macOS / Linux
```

**2. Verify and log in.** Launch `agy` once to sign in with Google (`oauth-personal` /
`oauth-business`), or set `GEMINI_API_KEY` (`gemini-api-key`).

```bash
agy --version
```

**3. Use it.** You can either pick the base family (`gemini-4-argon`) with `effort: "low" | "medium" | "high"` (which sets Antigravity's `thought_level` config option), or pick a tiered model id directly (`gemini-4-argon-high`):

```
agent_models(provider: "antigravity")
agent_ask(agent: "argon", provider: "antigravity",
          model: "gemini-4-argon", effort: "high",
          persona: "a skeptical staff engineer. Be blunt and brief.",
          message: "...")
```

Advertised methods: `oauth-personal`, `oauth-business`, `gemini-api-key`, `agent-platform`.

### Cursor (Grok, Composer)

Cursor CLI speaks ACP natively, so a Cursor subscription needs no third-party adapter. It is a
provider whose CLI you must install yourself.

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

### DeepSeek Harness (dsh)

DeepSeek Harness speaks ACP natively (`dsh acp`), so it is a provider with the key `dsh`. Install `dsh` yourself and give its `acp` profile a model and key (they live in the dsh home, `$DSH_HOME` or `~/.dsh`; the hub never reads or writes the home's `.credentials.yaml`, and the tool-call policy refuses an agent that tries to).

What the hub does for it, read live against dsh 0.2.2-rc.5:

- **Resume.** dsh offers `session/resume` and `session/list` and no `session/load`, so `agent_resume`, a reap followed by `agent_send`, and a hub restart reattach with `session/resume`. dsh records the cwd string a session was created with, and `dsh headless --session-id` refuses a different spelling (`C:/x` against `C:\x`). The hub therefore creates the session with one spelling (absolute, platform separators, capital drive letter, no trailing separator) and, on resume, reads the recorded string from `session/list` and passes that one back when it names the same folder.
- **Permission requests.** dsh asks with only a `toolCallId`. The hub keeps what the `tool_call` updates said about each id (title, kind, input) and judges the request by that, so the policy sees the real command. With a policy set up, a request for an id no update described is parked for a person, never approved unread.
- **Late hub tools.** dsh connects its MCP servers after `session/new` returns; the hub's tools were missing for the first 5 to 7 s. A dsh worker given MCP servers waits 8 s before its first prompt (`AGENT_HUB_DSH_MCP_SETTLE_MS`, 0 turns it off).
- **Sandbox.** dsh's default `workspace-write` sandbox grants itself the workspace through the Windows ACL, and that grant fails under some folders (`SetNamedSecurityInfoW failed (Win32 5)`): every tool call fails, and a hook run through the same sandbox silently does not run. So on Windows the built-in `dsh` provider sets `DSH_PERMISSION_MODE=danger-full-access` unless the environment or your provider entry already sets a mode (`read-only`, `workspace-write`, `danger-full-access`). Elsewhere dsh keeps its own default. The sandbox is not what stops a dsh agent: the hub's tool-call policy is, through the plugin below. Under `danger-full-access` dsh turns a policy `ask` into a rejection itself, without asking its ACP client (read live, dsh 0.2.2-rc.5), so a call the policy parks is refused there instead of waiting for `agent_permission`; where dsh's ACL grant works, set `DSH_PERMISSION_MODE=workspace-write` and the call is parked.
- **No plugin, no gated worker.** dsh asks its ACP client about a tool call only when the call escalates its sandbox: a plain `pwsh` call runs with no request in every sandbox mode (read live, dsh 0.2.2-rc.5), so the hub's permission parking sees nothing of an ordinary call. The plugin is what makes dsh ask. A dsh worker that the hub is meant to gate (a policy set up, or permission mode `ask` or `deny`) therefore starts only when the plugin is installed in the profile `dsh acp` boots, and is refused with a message pointing at `node dist/setup.js dsh` otherwise; a worker in `auto` with no policy starts as before.
- **Models.** `agent_models(provider: "dsh")` lists the `model` select dsh returns from `session/new`, which is the models of the profile's `llm-pi-ai` providers. A profile with no model gives an empty list; dsh has no catalogue the hub can read without one. `model` goes through `session/set_config_option`.
- **Tool calls in the policy.** `POST /v1/hooks/decide` takes `cli: "dsh"`. dsh's tool names map to kinds: `pwsh` and `bash` are shell (the command runs in the call's `workdir`), `edit` and `write` are edit, `read`, `read_image`, `glob` and `grep` are read, `mcp__<server>__<tool>` is an MCP call, `subagent` and `subagent_fork` are `other` (their own tool calls are checked as they run). The capitalised hub names (`PowerShell`, `Edit`, `Task`) are read the same. The default `secrets` rule also refuses `.credentials.yaml` wherever the dsh home is, and the bare `~/.dsh` folder; it fails closed.
- **Messaging sessions the hub did not start.** A dsh session whose plugin registers with `POST /v1/sessions/register` (`cli_type: "dsh"`, `provider: "dsh"`, `channel_type: "ws_monitor"` or `"dsh_ws"`, and a `secret`) is reached by name: the daemon sends the message as a `session_message` frame on `/v1/events?session_id=...` and the plugin hands it to the session. `dsh_ws` behaves as `ws_monitor`; it only names the kind. With no websocket connected the message is not delivered and waits in the inbox.

Install the hub's plugin and MCP entry into a dsh profile:

```bash
node dist/setup.js dsh --dry-run        # shows what would change, runs and writes nothing
node dist/setup.js dsh                  # installs plugins/dsh into the acp profile, overrides its hub MCP entry
node dist/setup.js off dsh              # removes both
```

Options: `--dsh-home <dir>` (default `$DSH_HOME`, else `~/.dsh`), `--profile <name>` (repeatable, default `acp`), `--plugin <dir>` (default `plugins/dsh` of this checkout), `--tool-timeout-ms <n>` (never below 600000, because dsh's default of 60 s ends an `agent_wait`). The step runs dsh's own `dsh plugin --profile <p> add file:<dir>` (dsh copies the package, so a plugin whose version changed is removed and added again), then writes one block between two marker comments in the profile's `cordis.patch.yml`: an override by id of the plugin's `agent-hub-mcp` entry with this node and this checkout's `dist/index.js`. It is idempotent, reads every profile before changing any (a patch that is not a list stops the step), and touches nothing else in the dsh home. It is not a setup step of its own: it turns no tool tier on. Restart dsh sessions afterwards.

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
- **Context seeding** — start an agent with a brief, attached files, or another agent's turn
  history, instead of restating it in the prompt.
- **Personas** — pin a role for the life of a conversation, so you get objections instead of
  agreement.
- **Agent definitions** — reusable presets ("reviewer", "builder") in Markdown files, picked by
  `agent_type`, in the same format as Claude Code's `.claude/agents/*.md`.
- **Model and reasoning-level selection** — Codex carries the level in the model id
  (`gpt-6-astra[low]` … `[ultra]`); Claude exposes it as a separate `effort` setting
  (`low` … `max`); Antigravity supports both (`gemini-4-argon-high` or `model: "gemini-4-argon"`
  with `effort: "high"`). `agent_models` reports both.
- **Mid-turn steering** — inject an instruction into a running turn without killing it. The agent
  picks it up at its next step and abandons what it was doing. A provider whose adapter has no
  steering (Antigravity: `agy acp` advertises none) gets a fallback instead: the running turn is
  cancelled and a new turn starts with the steer text, and `agent_send` reports `startedNewTurn`.
  The turn the cancel frees goes to the steer text first; a message queued for the turn end is
  delivered after it. While a permission request is open nothing can be steered in: answer it
  with `agent_permission`, or use `interrupt`.
- **Structured output** — `output_schema` on a turn returns the reply's JSON parsed and validated
  as `structured`, with one automatic correction turn when it does not match.
- **Full transcripts** — per-turn summaries, complete event streams, or incremental reads.
- **Runs** — tag agents with a `run_id`; after a crash, `agent_status(run_id)` lists them with
  their last results without resuming any of them.
- **Panels** — several agents at once, each with its own name, persona, model and provider.
- **Sub-orchestrators** — `orchestration: true` hands a dispatched agent this server's own tools,
  so it can run builders and reviewers of its own. Off by default, one level deep.
- **Worktree isolation** — `isolation: "worktree"` gives a dispatched agent a git worktree and
  branch of its own, so parallel builders cannot overwrite each other's edits.
- **Idle agents and cleanup** — an agent idle past `idleReapMs` has its process stopped to free
  memory and is resumed with its history by the next message; old worktrees, profile mirrors and
  files the hub made are removed by the daemon. See [Idle agents and cleanup](#idle-agents-and-cleanup).
- **Wake-ups** — pushed directly into an OpenCode session, or delivered over a websocket, HTTP
  long-poll or inbound webhook, so a background agent wakes the orchestrator instead of being
  polled.
- **Permission control** — approve, deny, or park a spawned agent's tool calls for your decision,
  or allow only some tool kinds (`tools: "read-only"` for a reviewer that cannot edit).
- **Self-updating catalogue** — checks npm at startup and tells you when an adapter is hiding
  newer models; `agent_update` installs them without a restart.
- **Provider-agnostic** — everything above is protocol-level, not vendor-level.

---

## Models and reasoning level

`agent_models(provider: "…")` is the source of truth — it asks the live adapter, so it never goes
stale in this README.

Providers express reasoning level two different ways:

```
# Codex: the level is part of the model id
agent_ask(agent: "gpt", model: "gpt-6-astra[high]", message: "…")

# Claude: the level is a separate `effort` setting
agent_ask(agent: "cl", provider: "claude",
          model: "claude-fable-5-1[1m]", effort: "max", message: "…")

# Antigravity (Gemini 4 Argon): supports both `effort` (`thought_level`) and tiered model ids
agent_ask(agent: "argon", provider: "antigravity",
          model: "gemini-4-argon", effort: "high", message: "…")
agent_ask(agent: "argon", provider: "antigravity",
          model: "gemini-4-argon-high", message: "…")
```

`effort` is ignored by providers that don't offer it (it's dropped at session start with a
`config_skipped` note rather than failing). An unknown **model** id is rejected outright, so a typo
can't silently downgrade you to the default.

### Staying current

**The catalogue is already live** — it is read from the adapter on every `session/new`, so there is
no cache to clear and nothing to refresh. What goes stale is the *adapter package*: it embeds a
vendor SDK, and an old SDK does not know a new model exists.

So that is the only thing automated. At startup the server checks npm in the background and, if an
adapter is behind, says so on stderr and in `agent_status`:

```
[agent-hub] newer provider adapters available: @agentclientprotocol/codex-acp —
newer models may exist that this server cannot see. run agent_update(action: "apply").
```

```
agent_update(action: "check")   # compare installed against the registry
agent_update(action: "apply")   # install the newest adapters
```

**No restart is needed.** Only runtime dependencies change and the resolved entry path is stable, so
the next agent spawned uses the new adapter. Call `agent_models` afterwards to see what appeared.

The check runs *after* the transport is up, so a slow or offline registry can never delay startup,
and a failed check reports "unknown" rather than claiming you are current.

To have it install without asking, set `"autoUpdate": true` in the config. It is off by default:
updating on boot means the version you run is whatever npm published most recently, which is
convenient right up until an adapter regresses. The startup warning plus a one-call fix is the safer
default. `"updateCheck": false` disables the network call entirely.

`test/update.mjs` proves the whole loop by deliberately downgrading an adapter to a version that
predates GPT-6, confirming the models vanish, letting the server repair itself, and checking they
come back — then restoring what was there.

Watch the package names — both adapters moved from `@zed-industries/*` to `@agentclientprotocol/*`,
and the old ones still publish. `@zed-industries/claude-code-acp` in particular has not moved since
March and pins an Agent SDK several minor versions back, so it advertises a stale model list.

## Tool reference

The server also sends short `instructions` to the client on connect. Which tool for which job:

- To talk to a model or get a second opinion, use `agent_ask`.
- To hand off real work, use `agent_dispatch` (returns at once), then `agent_wait` for the reply.
- To follow up, use `agent_send`. To list agents, use `agent_status`. When done, `agent_stop`.
- Everything else (`agent_resume`, `agent_events`, `agent_wake`, `agent_permission`, `agent_release_claim`, `agent_models`, `agent_auth`, `agent_update`, `hub_version`, `agent_types`, `session_*`) is situational.

For a second Claude account, define an extra provider (for example `claude-2` with `CLAUDE_CONFIG_DIR` pointing at the second profile) in `~/.agent-hub/config.json`, see [Any other ACP agent](#any-other-acp-agent), and pass `provider: "claude-2"`.

| Tool | Purpose |
|---|---|
| `agent_ask` | **One call = one exchange.** Message a named agent, block, return just the reply. Creates the agent on first use. The conversation primitive. |
| `agent_dispatch` | Start an agent with an initial prompt; returns an `agent_id`. Non-blocking unless `wait: true`. `orchestration: true` makes it a sub-orchestrator; `isolation: "worktree"` gives it its own git worktree; `tools` limits it to some tool kinds; `agent_type` starts it from a named preset; `context` seeds it with a brief, files or another agent's history; `run_id` tags it as part of one run. `prompt_file` sends a file's contents as the prompt — see [Sending a file](#sending-a-file). |
| `agent_send` | Continue a conversation with an agent this hub started (`agent_id`), or, with `AGENT_HUB_COMMS=1`, message any registered agent by name (`to`, `reply_to`, `notify_on`; see [Agents talking to each other](#agents-talking-to-each-other)). `mode: "steer"` injects into the in-flight turn; `"interrupt"` cancels then sends; `"turn"` starts a fresh turn. `output_schema` asks for structured output from the new turn. `expected_session_id` / `expected_completed_turns` pin a `"turn"` send — see [Pinned sends](#pinned-sends). `message_file` sends a file's contents byte-exact — see [Sending a file](#sending-a-file). |
| `agent_wait` | Block until the agent finishes its turn, then return the reply. The orchestrator's pause. `agent_ids` waits on several at once — see below. |
| `agent_transcript` | `mode`: `latest` \| `full` \| `turns` \| `since`. `turns` is the debate record. |
| `agent_status` | State of one agent, or all of them. Reports `worktree: {path, branch}` for an isolated agent, and `tools` / `tools_enforcement` for one with an allowlist. `run_id` lists one run's agents with their last results instead — see [Resuming a run](#resuming-a-run). |
| `agent_stop` | Cancel, close the session, kill the adapter process. The agent is retired: it is not auto-resumed later. An isolated agent's worktree is removed if it is untouched, otherwise kept and reported. |
| `agent_resume` | Reattach to an agent's provider session after a hub restart or `agent_stop` — by `agent` name/id, or by raw `session_id` + `provider`. An agent that failed (its adapter died) is torn down and resumed under the same id, with no `agent_stop` first. |
| `agent_permission` | Answer a parked tool-call permission request. |
| `agent_release_claim` | Free a session whose last turn ended with an unknown outcome, once you have checked it. Sends nothing. |
| `agent_types` | List the agent definitions `agent_type` can name, where each came from, and any files that failed to parse. |
| `agent_models` | A provider's models, reasoning variants, auth methods and capabilities. |
| `agent_auth` | Run a provider's authenticate flow. |
| `agent_events` | Event-bus address plus the exact wake-up invocations (Claude Code). |
| `agent_wake` | Register an orchestrator outside the hub that accepts inbound messages, so finished turns are pushed to it (OpenCode). Not agent to agent. |
| `agent_notify` | With `AGENT_HUB_COMMS=1`: subscribe this session to another agent's turn ends, input waits, completion or failure, delivered as messages. |
| `agent_update` | Check for, or install, newer provider adapters — which is what makes new models visible. |
| `session_tree` | The cross-CLI parent/child session hierarchy for this session or a given `session_id`. See [Cross-CLI sessions](#cross-cli-sessions-and-subagent-messaging). |
| `session_list` | Query the cross-CLI session registry by `status`, `cli_type`, `root_only`, `parent_session_id` or `run_id`. |
| `session_inbox` | Read messages routed to this session (progress, questions, blockers, results). `ack: true` marks them read. |
| `child_reply` | Answer a subagent that sent `parent_message` (waking it), or send an instruction to a child session. |
| `parent_message` | From inside a spawned subagent: send progress, a question, a blocker or a result to the parent session; `wait_for_reply` blocks for the answer. |
| `peer_send` | From inside a spawned subagent, with `AGENT_HUB_COMMS=1`: message any registered agent by name. |
| `hub_version` | The build this hub is running (version, commit, build time), whether it is stale, and what the startup self-update did — see [Running the newest build](#running-the-newest-build). |

### `agent_ask`

| Param | Notes |
|---|---|
| `agent` | Handle for this partner, e.g. `"gpt"`. Reused across calls to continue the conversation |
| `message` | What to say this round |
| `message_file` | Instead of `message`: absolute path of a file sent byte-exact — see [Sending a file](#sending-a-file). `strip_trailing_newline` drops one final newline |
| `persona` | Creation-time only. Role held for the whole conversation |
| `provider` / `model` / `cwd` | Creation-time only |
| `effort` | Creation-time only. Reasoning level where the provider exposes one separately (Claude). Ignored by Codex, which puts it in the model id |
| `allow_tools` | Creation-time only. Lets it read/edit files. Much slower |
| `orchestration` | Creation-time only. Gives it agent-hub's own tools, so it can run agents of its own. Implies `allow_tools` |
| `isolation` | Creation-time only. `"worktree"` runs it in a git worktree of its own — see [Isolation](#isolation) |
| `tools` | Creation-time only. Tool kinds it may use — see [Tool allowlists](#tool-allowlists). A non-empty list implies `allow_tools` |
| `agent_type` | Creation-time only. Start from a named preset — see [Agent definitions](#agent-definitions). Explicit parameters override it |
| `context` | Creation-time only. `{text, files, from_agent}` placed before the first message — see [Seeding context](#seeding-context) |
| `run_id` | Creation-time only. Tags the agent as part of one run, and scopes the `agent` name to that run — see [Resuming a run](#resuming-a-run) |
| `output_schema` | This turn only. JSON Schema for a structured result — see [Structured output](#structured-output) |
| `timeout_s` | Default 300 |
| `include_reasoning` | Also return the reasoning chunks |

Returns `{agent, agent_id, created, model, round, reply, timed_out, error}`, plus
`worktree: {path, branch}` for an isolated agent and, on creation, `tools` / `tools_enforcement` and
`agent_type: {name, source}`.

A busy agent is an **error**, not a silent steer — that would conflate two conversations into one
turn record. Use `agent_send(mode: "steer")` for deliberate mid-turn injection, or `agent_wait` to
wait for the agent to be free.

### Seeding context

A new agent starts empty apart from its persona and prompt. `context` (on `agent_dispatch` or
`agent_ask`, creation-time only) gives it a head start:

```
agent_dispatch(name: "fixer", cwd: "/repo",
               context: {text: "We ship Friday; keep the public API unchanged.",
                         files: ["src/retry.ts", "docs/retry.md"],
                         from_agent: "investigator"},
               prompt: "Fix the bug the investigator found.")
```

| Field | What the agent gets, before the first prompt |
|---|---|
| `text` | A brief, under a `## Context` heading |
| `files` | Each file's contents. Paths are relative to `cwd`. Sent as ACP embedded resources where the adapter supports them (Codex and Claude do), inlined as fenced text otherwise. Binary files are refused |
| `from_agent` | Another live agent's turn history: what it was asked and what it replied, turn by turn |

Caps: 64 KiB of `text`, 64 KiB per file and 256 KiB of files in all, and 64 KiB of transcript. The
transcript drops the *oldest* turns to fit, since the latest state is what a successor needs. The
result reports what was sent under `context` (`bytes` vs `sent` for each part, and
`files_attached_as: "resource" | "inline_text"`), with `context_truncated: true` when anything was
cut. A file that can't be read fails the call before any agent is spawned.

`from_agent` needs the source agent to be live in this hub, because its transcript is held in
memory. An agent lost to a restart can be brought back with `agent_resume`, but its turns from
before the restart are not in memory (see [Limits and known gaps](#limits-and-known-gaps)). This isn't a fork of the other agent's session:
the new agent gets a copy of the conversation as text, and the provider session isn't shared.

### Structured output

`output_schema` (a JSON Schema object) on `agent_ask`, `agent_dispatch` or `agent_send` asks for a
machine-readable result from that one turn, so an orchestrator running reviewers in a loop does
not have to parse prose:

```
agent_ask(agent: "rev", message: "Review the diff.",
          output_schema: {type: "object", required: ["verdict", "issues"],
                          properties: {verdict: {enum: ["ship", "block"]},
                                       issues: {type: "array", items: {type: "string"}}}})
→ {reply: "Two problems… ```json {…} ```", structured: {verdict: "block", issues: […]},
   structured_error: null, …}
```

It works the same with every provider. The prompt gets an instruction to end the reply with one
JSON object matching the schema in a fenced ```` ```json ```` block. When the turn ends, the last
such block (or a reply that is nothing but a JSON object) is parsed and validated with ajv, the
validator the MCP SDK already ships.

- **Valid** — `structured` is the parsed object, `structured_error` is `null`.
- **Invalid** — the hub sends one correction turn with the validation errors, asking for the
  corrected object only. That is the same exchange: the call, the waiters and the turn-end
  notification all wait for it. The result then also carries `correction_reply` and `corrections`.
  If it still fails, `structured` is `null` and `structured_error` lists the errors. The number of
  correction turns is `structuredRetries` in the config (default 1; `0` disables them).
- **`reply` is the full text** of the agent's answer to what you asked, JSON block included.
- A schema that is not valid JSON Schema fails the call before anything is sent. `agent_send`
  refuses `output_schema` with `mode: "steer"` into a running turn, since steering adds to a turn
  that was not asked for JSON; use `"interrupt"` or `"turn"`.
- With `agent_dispatch(wait: false)`, `agent_wait` and `agent_transcript` report `structured` once
  the turn ends.

### `agent_wait` on several agents

After dispatching three reviewers, wait on them together instead of one after another:

```
agent_wait(agent_ids: ["r1", "r2", "r3"])               # mode "all" (default)
agent_wait(agent_ids: ["r1", "r2", "r3"], mode: "any")  # whichever finishes first
```

Give exactly one of `agent_id` or `agent_ids`; a single `agent_id` behaves and answers exactly as
before.

- **`all`** blocks until every agent has finished or `timeout_s` runs out, and returns
  `{mode, done, timed_out, results}`. `results` has one entry per agent, in the order asked, each in
  the single-agent shape with its own `timed_out` — so a timeout hands back what finished and flags
  what didn't.
- **`any`** returns as soon as one agent finishes: `{mode, timed_out, result, still_running}`. An
  agent that was already idle counts as finished at once. Call it again with the `still_running`
  ids to take the next one.
- An unknown id fails the call, naming it. Progress notifications read `2/3 done`.

### Resuming a run

An orchestrator that crashes halfway through a plan leaves its agents behind: live ones keep going,
and the rest are still on disk with their last results. To find them again, give every agent the
plan starts the same `run_id`, an id you choose and record in your own plan:

```
agent_dispatch(name: "reviewer-1", run_id: "rel-42", prompt: "Review the auth changes.")
agent_ask(agent: "critic", run_id: "rel-42", message: "...")
```

After the crash, a new session asks the hub what belonged to the run:

```
agent_status(run_id: "rel-42")
→ {run_id: "rel-42", agents: [
     {name: "reviewer-1", state: "resumable", live: false, turns: 1,
      last_turn: {turn_index: 0, stop_reason: "end_turn", reply: "…", error: null}},
     {name: "critic", state: "running", live: true, last_turn: null}, …]}
```

Every agent tagged with the id is listed, in dispatch order: live, `resumable` (lost in a restart)
and `stopped`. `last_turn` is the last *finished* turn, read from
`<stateDir>/<agent_id>/latest.json`, with `structured` / `structured_error` when that turn had an
`output_schema`. Nothing is resumed to answer, so no adapter process is spawned. A turn the
previous hub was running when it exited shows up as `stop_reason: "failed"`, or as no turn at all
if the process was killed outright.

Then, per agent:

- **Still running** (`live: true`): `agent_wait(agent_ids: [...])` on them.
- **Finished and good enough**: use `last_turn.reply` as it is.
- **Should continue**: `agent_resume`, or just address it again; the run's history is in the
  provider session.
- **Never started**: dispatch it, with the same `run_id`.

Deciding which steps to re-run stays with you: the hub doesn't cache steps, since it can't tell
whether a step's inputs (the repository, say) have changed.

`run_id` is creation-time only and is kept across resumes. With `agent_ask`, it also scopes the
`agent` name: only that run's agents are matched, so `agent_ask(agent: "critic", run_id: "rel-43")`
starts a fresh critic instead of continuing the one from `rel-42`. Without `run_id`, names resolve
as before. Agent definitions don't carry a `run_id`, since a run id belongs to one run, not to a
role. A sub-orchestrator's agents live in its own state dir, so they are listed by its
`agent_status`, not yours.

### Pinned sends

`agent_status` followed by `agent_send` is not atomic: another client can take a turn in between.
When a message must land as one exact turn of one exact session — a reviewer's turn 1, say — pin it:

```
agent_send(agent_id: "reviewer", mode: "turn", message: "...",
           expected_session_id: "<session_id from agent_status>",
           expected_completed_turns: 1)
```

The hub checks both and reserves the session in one step, before anything reaches the provider.
Every turn, from any tool and any hub sharing the state dir, takes the same reservation, so two
callers pinning the same count send one prompt between them. A refusal sends nothing, and its
message starts with a code:

| Code | Meaning |
|---|---|
| `session_mismatch` | The agent is on another provider session. |
| `turn_mismatch` | The session has a different number of turns than expected. |
| `busy` | A turn is running or parked on a permission request, here or in another hub. |
| `claim_pending` | An earlier turn's outcome is unknown (below). |
| `claim_failed` | The reservation could not be written to disk. |

A turn that ends in a provider error, a dead adapter, or a hub exiting mid-turn may or may not
have reached the model, so the hub never retries it and leaves the session claimed: every new turn
on it is refused with `claim_pending`, across restarts, until you check what happened and call
`agent_release_claim` with the `pending_claim.claim_id` that `agent_status` shows. The unknown turn
still counts toward `expected_completed_turns`. Reservations and per-session turn counts live in
`<stateDir>/claims/`.

These are custody records written by the same OS user as everything else in the state dir. They
stop accidents between honest clients; they do not prove to a third party which turn a provider
actually answered — see [docs/design/provider-origin-proof.md](design/provider-origin-proof.md).

### Sending a file

A large prepared packet — a reviewer's evaluation packet, an auditor's fixtures — does not have to
pass through the orchestrator's own output. `agent_send` and `agent_ask` take `message_file`, and
`agent_dispatch` takes `prompt_file`, in place of the inline text:

```
agent_send(agent_id: "auditor", mode: "turn", message_file: "/runs/p4/packet-2.md",
           expected_session_id: "...", expected_completed_turns: 1)
```

The file must be an absolute path to valid UTF-8, no larger than `messageFileMaxBytes` (default
256 KiB). Its bytes are sent unchanged — no trimming, line-ending or BOM changes — unless
`strip_trailing_newline: true` drops one final `\n` or `\r\n`. A missing, oversized, empty or
non-UTF-8 file, or both an inline message and a file, is refused before anything is spawned or sent.

The turn records `prompt_source: {path, sha256, bytes}` (of the file as read) beside the exact
`prompt`, in `turn-<n>.json`, `latest.json`, `agent_transcript` and the call's result, so delivery
can be checked against the file. `persona` and `context` on a new agent, and `output_schema`, still
add their own text around the file's contents, as they would around an inline message. A file
steered into a running turn is reported in the call's result but not recorded on that turn.

### Agent states

```
starting → idle → running → awaiting_permission → completed | failed | stopped
                     ↓  ↑
                 rate_limited
```

An agent the idle reaper stopped is not live, so it is not among these: `agent_status` lists it under `resumable` with
`reaped_at` and `reap_reason`, and `agent_status(agent_id)` reports `state: "reaped"` without starting it again.
`rate_limited` means the provider's usage or rate limit stopped the last turn. The adapter and the session are intact,
so the agent takes a new turn like an idle one (see [Usage and rate limits](#usage-and-rate-limits)).

### Background work left running at a turn end

A worker can end its turn while a background job it started is still running (a `run_in_background` shell, a
background subagent, a dev server), so its reply is not the real result. When the hub can see such work at the end
of a turn that ended normally, it marks the turn:

- `agent_wait`, and `agent_dispatch`, `agent_send` and `agent_ask` with `wait`, return `warning:
  "background_jobs_running"`, a `background_jobs` list (`id`, `label`, `type`, `source`, `outputFilePath` when known)
  and a one-line `warning_detail`. `agent_status` shows the same under `last_turn`.
- The turn-end event on the event bus and in `turn-<n>.json` carries `warning` and `background_jobs`; a wake pushed by
  `agent_wake` says it in its text.
- With comms on, the daemon's turn-end and done notices begin with "Warning (background_jobs_running)" and name the
  jobs, so the orchestrator knows to send the agent back.

The agent's state does not change: it is a warning, not a failure. To have the hub send the agent back itself, set
`backgroundJobsFollowUp: true` in the config file (or `AGENT_HUB_BACKGROUND_FOLLOW_UP=1`). Off by default. Then a turn
that ends with work still running is followed by one hub turn asking the agent to wait for that work in the foreground
and report; waiters, notices and turn-end hooks hear only the end of that follow-up turn, which carries `follow_up_of`
(the index of the turn that left the work running) and, in `agent_wait`, `earlier_reply`. The hub sends one follow-up
only: if the follow-up also ends with work running, it is reported with the warning. A structured (`output_schema`)
exchange is not followed up. A follow-up is a turn the hub sends without an orchestrator, so it counts toward the
same cap as the background wake and the adapter's own turns (`backgroundWake.maxChain`, default 3 in a row with no
turn from an orchestrator) and does not reset it; at the cap it is skipped with a `background_follow_up_capped` event
and the turn end is reported with the warning. Without this an agent that starts new background work on every wake or
follow-up would loop.

A send that arrives while the agent is in a turn no orchestrator asked for (the Claude adapter's own turn after a
background job ends, a wake, a follow-up, a rate-limit retry), or while other sends are queued or a queued send's turn
is running, is not refused as `busy`: `agent_send` with mode `turn` joins a queue. Queued sends are started first
in, first out, one turn each, each once the turn before it has ended, and before any wake, follow-up or retry the hub
would send on its own.

- Without `wait` the call returns at once with `outcome: "queued"`, `send_id`, `queue_position` and
  `queued_behind_turn`. `agent_status` and `agent_wait` list the sends still waiting under `queued_sends`.
- `agent_wait` waits through the agent's own turn and every queued send, so the turn it returns is the reply to the
  last queued message.
- With `wait` the call returns `outcome: "startedAfterAgentTurn"` and `waited_for_turns`. The whole call, queue and
  reply together, blocks for at most `timeout_s`. A caller that stops waiting (its MCP request is cancelled) takes the
  message out of the queue, and nothing is sent later.
- A queued send that cannot be delivered is never dropped silently. That is a send still queued `timeout_s` after it
  was queued (code `timeout`), one whose own turn it waited for failed (`own_turn_failed`, every send queued behind
  it), one whose agent failed or was stopped (`agent_unavailable`), and a pinned send that no longer matches when its
  time comes (`refused`; the next queued send still goes). It is listed under `undelivered_sends` in `agent_status`
  and `agent_wait` (the last 20, with the code, reason and the first 200 characters), published as
  `queued_send_failed` on the event bus, and, with comms on, sent to the sending hub's session as a `blocker` message
  from the agent ("Your message to agent ... was not delivered: ..."). A `wait` caller learns it from the call's error
  instead.

A turn an orchestrator started directly, with nothing queued, still refuses a new turn as `busy`.

What each vendor lets the hub see. The hub tracks two signals for every agent, in shared code, so a new provider gets
both without code:

1. Background tasks the adapter reports through the `asyncTasks` capability (`async_task_*` updates). The hub now
   advertises the capability to every adapter, with or without comms; an adapter that does not know it ignores it.
2. A tool call of the turn that the adapter reported started and never reported finished (`pending` or `in_progress`
   at the turn end).

| Vendor | What the hub can see | What it cannot see |
|---|---|---|
| Claude (`claude`, `claude-2`, any `claude-agent-acp` provider) | Signal 1: a Bash `run_in_background` shell, a background subagent, a `Monitor` (type `monitor`), each until the adapter reports it stopped. Checked live. | Work started outside Claude Code's task system, such as a process a foreground command detached (`nohup`, `Start-Process`) and then returned. |
| Codex (`codex-acp` 2.13.0) | Both signals: codex-acp also implements the `asyncTasks` extension and reports a command still running in a background terminal as a `shell` task, and the exec tool call stays `in_progress` at the turn end. The two are listed once, by the call's id. Checked live (a `Start-Sleep -Seconds 60` left running). | Its full background list (`state_update.background`, including background subagents) comes only over ACP v2, which the hub does not speak. A process a finished command detached is not seen. |
| Antigravity (`agy acp`, 1.5.25) | Signal 2 only: a command agy started and reports `in_progress` when its turn ends. Checked live: `ping -n 40` asked to run in the background was an `execute` call still `in_progress` at the turn end and was reported. In the review's run of the same request agy kept its turn open until the command ended, so nothing was left running and no warning was right. | agy publishes no background task list over ACP that the hub knows of, so a process its command detached and reported finished is not seen. |
| Cursor, Gemini, OpenCode, any other ACP provider | Signal 2 only, and signal 1 if the adapter implements the `asyncTasks` extension. | Anything the adapter does not report. |

### Usage and rate limits

When a provider's usage cap or rate limit stops a turn, the agent goes to `rate_limited`, not `failed`:

- The reset time is read from the adapter's structured error data first: Claude's adapter sends `errorKind:
  "rate_limit"` with `rateLimit.resetsAt` (from the turn's last `rate_limit_event`), Codex's sends `codexErrorInfo:
  "usageLimitExceeded"` (or `rateLimitExceeded`, or an HTTP 429). Then from the text: an ISO time, Claude's
  `usage limit reached|<epoch>`, or a relative "try again in 2 hours 5 minutes" / "resets in 3h 20m" (for Codex this
  text is in the error's `data.message`), or a clock time the way Claude Code writes it: "resets 5pm", "resets
  5:30pm", "resets Dec 9, 5pm", "resets Dec 9", each with an optional zone in brackets ("(America/New_York)"), and
  Codex's "try again at 5:05 PM". The zone in brackets is used when the runtime knows it; otherwise the time is read in
  this machine's zone, where the CLI that wrote it formatted it. A time with no date is the next one to come. Other
  vendors: the error text is classified as before, and any `resetsAt`, `resets_at`, `retry_after` or similar field
  in the data is read. Claude Code itself tags its usage-limit message with `error: "rate_limit"` (in the bundled
  `claude.exe`, the 429 path returns `error:"rate_limit"` with the rate limit info), so claude-agent-acp sends
  `errorKind: "rate_limit"` for a real subscription limit, which makes it `structured`.
- `agent_status`, `agent_wait` and the `wait` results show `state: "rate_limited"` and `rate_limited: {since,
  resets_at, retry_at, automatic_retries, source, how_to_continue}`; the turn carries `rate_limit`. `source` is `structured` when the
  adapter's data said so, `text` when only the message reads that way.
- When the adapter's structured data says it was a limit (`source: "structured"`, Claude and Codex), the session's
  claim is released. Whether or not the turn ran, the hub never sends its prompt again by itself, and what follows is a
  new message, so there is no `claim_pending` and no `agent_release_claim` to run. When only the error text reads as a
  limit (`source: "text"`), the claim is kept as before, because that text can echo the prompt: the agent is still
  `rate_limited` under the same name and id, `how_to_continue` and the notice say so, and the refusal of the next send
  carries the exact `agent_release_claim` call. No automatic retry is scheduled for it. (A claim left by a hub from
  before this change is also released by hand.)
- agy reports a limit only as text. For an agy provider the hub then runs `agy usage` in the provider's own home (read
  only; it starts no session, and its output cannot be shaped by the prompt). Only when the agent's model group (its
  model id's first word: `gemini-4-argon-high` is "Gemini Models") shows 0% remaining in a window with a reset still
  ahead does the limit count as confirmed: `source: "provider_check"`, `resets_at` from that row, the claim released
  and a retry scheduled like a structured limit. Anything else keeps the claim: no row for the group, a model the hub
  does not know, quota above 0%, a reset already past, or a check that fails or takes over 15 s. The turn ends once the
  check has answered, so the turn end and its notice already say which it was. A `rate_limit_check` event records
  what `agy usage` said.
- The agent row in `<stateDir>/agents.json` keeps `rate_limited: {at, resets_at, message}` until a turn succeeds, so
  after a hub restart `agent_status` lists it under `resumable` with that field, and `agent_send` or `agent_resume` by
  the same name or id resumes the same provider session.
- `agent_send`, `agent_ask` and a message delivered by name continue the same session at once; send after the reset,
  or the turn is limited again. `agent_resume` on a live `rate_limited` agent says so and changes nothing.
- With comms on, the daemon sends the agent's watchers (subscribed to `failed`, the default for `agent_send(to)`) a
  notice: "Agent ... was stopped by a usage or rate limit that resets at ...", that it is kept on the same session with
  no pending claim, and when the hub will retry it if a retry is scheduled. The event bus `turn_end` event carries
  `rate_limited: {resets_at, retry_at}`.

Automatic retry: `rateLimitRetry: true` in the config file (or `AGENT_HUB_RATE_LIMIT_RETRY=1`), off by default. The hub
then sends one continuation turn on the same session after the reset ("your previous turn was stopped by a usage or
rate limit ... check what you had already done in that turn, then continue the task and report"), at `resets_at` plus
a minute, or after 15 minutes when the provider gave no reset time. A retry that is limited again schedules another,
up to 3 in a row; then a `rate_limit_retry_capped` event is recorded and the agent waits for an orchestrator. Any turn
sent to the agent cancels a scheduled retry. A message sent before the reset time (a peer's message, say) is most
likely limited again; it reschedules the retry but keeps `automatic_retries`, so it cannot buy a fresh set of
retries. A send after the reset, or when no reset time is known, starts the count over. The object form `rateLimitRetry: {graceMs, fallbackMs, maxAttempts}`
changes the minute, the 15 minutes and the 3. The retry timer lives in the hub that holds the agent: after a hub
restart the agent is `resumable` with its reset time, and nothing retries it until it is sent a message.

### Permission modes

- `auto` (default for `agent_dispatch`) — approve tool calls. The agent can read and edit files in
  its `cwd`.
- `deny` (default for `agent_ask`) — refuse every tool call. Correct for debate.
- `ask` — park the request; `agent_status` surfaces it, `agent_permission` answers it.
  The hub can only park a request the adapter sends, and some adapters approve by themselves: Claude's adapter
  starts in `auto` mode (or the profile's `defaultMode`), and Codex's starts in `agent`, whose reviewer answers
  for you. So under `ask` the hub switches that session, and only that session, to a mode that asks the client:
  `default` for Claude (asks before edits and commands) and `workspace-write` for Codex (asks before writing
  outside the workspace or using the network). The user profile is not changed. Antigravity asks by default
  and is left alone. Allow rules in a Claude profile's `permissions.allow` still apply, so a command they allow
  is not asked about.
- With the `policy` step set up, `auto` agents are put in that same asking mode and each call is checked against
  `policy.json` first: allowed calls are approved, refused ones cancelled, and calls that need approval are parked
  as under `ask`. See [Tool-call policy](#tool-call-policy-setup-step-policy).

### Nested orchestration

A dispatched agent gets **no** agent-hub tools by default — it is a worker, and handing every
worker the power to spawn more workers turns one dispatch into an unbounded process tree. When you
do want a sub-orchestrator — one agent running its own builders and reviewers — ask for it:

```
agent_dispatch(provider: "claude", name: "lead", orchestration: true,
               prompt: "Build X. Dispatch your own workers for the pieces and review their diffs.")
```

The child session then sees the full tool set (`agent_dispatch`, `agent_ask`, `agent_wait`, …)
under an MCP server named `agent-hub`, and `agent_dispatch` reports back what it handed over in
`orchestration_tools`. The limits that make it safe:

| | |
|---|---|
| **Opt-in** | Never implicit. Also available on `agent_ask(orchestration: true)`, which implies `allow_tools` |
| **One level** | A sub-orchestrator cannot create another one. Raise `maxNestingDepth` to allow deeper |
| **Private agents** | The child hub gets its own state dir (`<stateDir>/nested/<agent_id>`), so it can neither see nor resume, steer or stop your agents, nor they its. They do not appear in your `agent_status`, and they stop when the child stops |
| **No event bus** | The wake-up channel stays with the top-level hub; the child blocks on `agent_wait` instead |
| **Needs tool permission** | `permission_mode` must be `auto` or `ask`. Under `deny` — which `chat_mode` implies — the child would see the tools and have every call refused, so the dispatch fails with that reason instead |

**Which MCP servers a dispatched agent has.** design rule 2: no gatekeeping of tools for
workers. A worker gets the MCP servers of the profile it runs in, like a session the person starts by hand, minus
any server that is another agent-hub, plus its uplink (`agent-hub-uplink`, when the daemon is on) and, for an
orchestrator, the `agent-hub` server above. A server counts as an agent-hub when any one of these holds
(`isAgentHubServer` in `src/profile-mcp.ts`):

- its name is `agent-hub` (also `mcp-agent-hub`, `agent_hub`, `agent-hub-<anything>`), or has the word `agenthub` or the
  words `agent` `hub` in a row once split at spaces, `-`, `_` and `.` (`agenthub`, `my-agent-hub`, `Agent Hub`; not
  `agent-hubspot` or `reagent-hub`). The name comes first: an entry with one of these names is left out whatever it
  launches, another product registered under it too. Keeping such an entry when its launch does not read as the hub
  would keep the person's own hub entry whenever its launch is one this reader cannot see (a binary wrapper, a command
  found only on `PATH`), which is the escape this check exists to stop;
- its `env` sets an `AGENT_HUB_*` variable (the installer writes `AGENT_HUB_CLIENT_CLI` into the hub's entry). Only the
  names count, never the values;
- it launches the hub. A server is a hub only by what it launches, never by the data it is handed, so a folder given
  to a filesystem or git server (`server-filesystem C:\src\mcp-agent-hub`), `--exclude agent-hub`, a file of a
  checkout given to a linter, a `cwd` inside a checkout and an env value (other than `NODE_OPTIONS`, below) are all
  kept. The hub is matched only by this package's own name, `mcp-agent-hub`, and by its real scripts: `agent-hub`,
  `@acme/agent-hub` and a folder such as `agent-hub-bridge` with a `package.json` of its own are other products, kept
  when the entry's own name is not one of the names above. Claude Code's `${NAME}` and `${NAME:-default}` in an
  entry's command and args are expanded first (the variable when set, else the default). What counts as launching:
  - the command itself is the package's bin shim (`mcp-agent-hub`, `mcp-agent-hub.cmd`), a script of a checkout
    (below), or a `.cmd`, `.bat`, `.ps1` or `.sh` wrapper of at most 64 KB one of whose lines launches the hub. A
    wrapper's lines share one cwd (except that in a `.sh` wrapper or an `sh -c` line, a `cd` inside a `( ... )`
    subshell ends at its `)`), so `cd /d C:\tools\hub2`, `pushd`, `Set-Location` or `cd` on one line moves the
    `node dist\index.js` on the next; `%~dp0`, `$PSScriptRoot` and `$(dirname "$0")` are read as the script's folder,
    pwsh's `(Join-Path A B)` is read as the joined path, and cmd's `^` escapes are undone in `.cmd`/`.bat` lines. A
    wrapper's `npm start` or `npm run dev` line is read like any other (`cd /d C:\tools\hub2` then `npm run dev`). An
    extensionless command path runs its `.cmd`, `.bat` or `.ps1` sibling when no such file is there, as Windows does.
    Only one level of wrapper is read;
  - the script that `node`, `tsx`, `ts-node`, `bun`, `deno` or a dev runner (`nodemon`, `ts-node-dev`, `node-dev`,
    `babel-node`, `vite-node`, `jiti`, `esno`, `swc-node`, `pm2-runtime [start]`) runs (its first argument that is not
    an option or an option's value; nodemon's own options `--watch`/`-w`, `--ext`/`-e`, `--ignore`/`-i`, `--delay`,
    `--signal`, `--config` and their values are skipped, `--exec <cmd>` runs the script with that command, and `--cwd`
    moves), and what `-e`/`-p` (also combined, `-pe`), `--import`, `--require` and `--loader`
    load: a hub script, the package by its bare name (`--import mcp-agent-hub`, which node finds in `node_modules`), or
    a `data:` URL whose code imports one. `node --run <script>` and `deno task <task>` are read as `npm run` is (below),
    and `yarn node <script>` as node. Code given
    to `-e` counts only by what it imports or requires (`import('file:///…/dist/index.js')`, `require("…")`), not by a
    path it merely names (`fs.statSync('<checkout>\dist\index.js')`). Node's options that take a value
    (`--disable-warning X`, `--unhandled-rejections strict`) are listed; after an option that is not on the list, a word
    that neither reads as a script (a `\` or `/`, or a script extension) nor names a file is read as its value, so
    `node --no-warnings build/server.js C:\src\mcp-agent-hub` runs `build/server.js` and is kept. A path after such an
    option that node could not run (a folder with no `main` or index, or a path that is not here and has no script
    extension) is read as the option's value when the next word is the hub (`node --unknown-dir C:\x <hub>`). The
    script is a `.js`/`.mjs`/`.cjs`/`.ts` file under the `dist/` or `src/` folder of the nearest package whose
    `package.json` is `mcp-agent-hub`, reached as node reaches it: relative to the entry's `cwd`, a `file:` URL, a Git
    Bash or Cygwin path (`/c/tools/hub2/...`, `/cygdrive/c/...`), through a junction (also a junction to a
    checkout's `dist` in a folder with no `package.json` above it), a folder through its
    `package.json` `main` or `index.js` (`node C:\tools\hub2`, `node C:\tools\hub2\dist`, `node .` with a `cwd`), and a
    path without an extension as `.js`, `.mjs` or `.cjs` when such a file is there (`node C:\tools\hub2\dist\index`).
    On Windows `dist` and `src` match in any case (`Dist\index.js`, `DIST/index.js`), as Windows finds them.
    A path that names an `agent-hub` or `mcp-agent-hub` folder's `dist` or `src` entry (`…/agent-hub-dev/dist/hub.js`)
    counts by its name only when no `package.json` on this machine holds it (the path is not here); a path that is here
    answers from its `package.json`. A dependency inside the checkout has its own `package.json` and is not counted,
    nor is any other file of the checkout (`scripts/tool.js`). `deno run npm:mcp-agent-hub` counts by the package;
  - the package that `npx`, `bunx`, `pnpx`, `pnpm dlx`, `npm exec` (also with `--package` before `exec`), `yarn dlx` or
    `bun x` runs (the first word that is not a flag, or `--package`) is the hub: `mcp-agent-hub` with any scope or
    version, an alias whose target it is (`hub@npm:mcp-agent-hub`), a git ref (`github:<owner>/mcp-agent-hub#<ref>`,
    `<owner>/mcp-agent-hub`), a git or tarball URL with an `mcp-agent-hub` path part (`git+https://…/mcp-agent-hub.git`,
    `https://codeload.github.com/<owner>/mcp-agent-hub/tar.gz/<ref>`, `…/mcp-agent-hub-<version>.tgz`), or a local
    checkout. The command it then runs is read the same way (`npx tsx src/index.ts`);
  - `npm start`, `npm test`, `npm run <script>`, and `pnpm`, `yarn` or `bun` with `<script>` or `run <script>`: the
    script's text in the `package.json` of the folder from `--prefix` (`-C`, `--dir`, `--cwd`) or the entry's `cwd` is
    read as a command line from that package's folder (one level, like a wrapper), so the hub's `dev` (`tsx
    src/index.ts`) and a launcher package whose `start` runs the hub count, while the hub's `build` or `test`, and any
    other program run with a `cwd` in a checkout (`bun other.ts`, `pnpm mcp-server-git --repository .`), do not.
    `pnpm`, `yarn` or `bun` given the bin name `mcp-agent-hub` count, with or without a `cwd`; `npm start` with no
    `start` script runs `node server.js`, read the same way. Workspaces are followed: npm's `-w`/`--workspace` (a path
    or a package name) and `--workspaces`, pnpm's `--filter`/`-F` (a name, a path, a glob, `name...`, and `!name` to
    leave one out; a filter narrows `-r`, and only exclusions select every other workspace) and `-r`, and
    `yarn workspace <name> <script>` read that workspace's script; workspace folders are found up to three levels under
    the root package, never in `node_modules`. Before the script name, only the package manager's options that take a
    value (`--registry`, `--loglevel`, `--reporter`, `--cache` and the rest of the list in `PM_VALUE_OPTIONS`) skip the
    next word; any other option is read as a switch (`npm --prefer-online run dev` runs `dev`). A package manager named
    as the value of another program's option is that program's data (`github-mcp --allow pnpm --repo mcp-agent-hub`);
  - a command line handed to `cmd /c` (with `^` escapes undone, `start ["title"] [/b] [/min] [/d dir]`, `if exist`,
    `if defined`, `if errorlevel`, `if a==b`, parenthesised blocks `if exist x (node …) else (…)`, and `for … do`), `sh -c` / `bash -lc`, `pwsh` or `powershell` with `-Command`, `-File`,
    `-EncodedCommand` (base64 of UTF-16LE, decoded) or `-WorkingDirectory`, or `env` / `cross-env` (with `env -u NAME`,
    `-C DIR` and `-S "..."`), read the same way, `cd` included (`cmd /c "cd /d C:\tools\hub2 && node dist\index.js"`).
    Commands split at `&&`, `||`, `;`, `|`, a newline (also inside `-Command` and `-EncodedCommand`) and `&` with or
    without spaces (`cd /d X&node …`), but not at a redirection (`2>&1`); pwsh's `& { … }` script block is read as its
    commands. In an `sh -c` line `~`, `$HOME` and `\ ` (an escaped space) are expanded as sh does, and `bash -o errexit
    script.sh` reads `script.sh`. A pwsh parameter pwsh does not have (`--root`, `-allowed-dir`) makes pwsh refuse to
    start, so such a line is another program's data (`mcp-shell-server --shell pwsh --root <checkout>` is kept);
    pwsh's parameters are read as pwsh reads them, with the value after a space or a colon (`-File:start.ps1`): `-` or
    `/`, the documented aliases (`-ex`/`-ep`, `-w`, `-o`/`-of`,
    `-inp`/`-if`, `-wd`, `-c`, `-f`, `-e`/`-ec`) and any prefix that names one parameter (`-exec bypass`, `-Fi`);
  - `NODE_OPTIONS` with `--import`, `--require`/`-r` or `--loader` of a hub script (`--import=file:///
    <checkout>/dist/index.js`), set in the entry's env or on its command line (`env NODE_OPTIONS=… node x`, `sh -c
    "NODE_OPTIONS=… node x"`, cmd's `set NODE_OPTIONS=…`, pwsh's `$env:NODE_OPTIONS = '…'`): node loads it into every
    node process the server starts. On Windows the name is matched in any case (`node_options`), and every spelling
    the entry sets is read, as Windows has one variable for them. `NODE_REPL_EXTERNAL_MODULE` naming a hub script (what
    a bare `node` runs instead of its REPL) counts too. No other env value is read;
  - what another program runs after `--`: the hub's bin by its exact name (`mcp-agent-hub`, `.cmd`, `.ps1`, `.exe`, or
    an extensionless shim file that exists) or a file that is a checkout's `dist/` entry. A folder after `--` is data (a
    proxy cannot run a folder), and so are other words (`grep -- agent-hub`, a linter given
    `-- <checkout>\src\index.ts`); a bare program name after `--` (`dotenv -- uvx …`) is found on `PATH`, never in the
    cwd. A search or lint tool's `--` (a program named `grep`, `rg`, `ripgrep`, `ag`, `ack`, `fd`, `find`, `search`,
    `lint` or `eslint`, alone or as a part of its name) ends its options, so what follows is its pattern
    (`uvx mcp-ripgrep -- mcp-agent-hub` is kept). `uvx`, `uv run`, `uv tool run` and `pipx run` run their first word
    that is neither an option nor an option's value (`--from`, `--with`, `--python`/`-p`, `--index-url`, `--spec` and
    the like) as the program, read as such (`uvx --from git+https://…/agent-hub-tools agent-tools` runs `agent-tools`);
  - a launcher that runs its remaining words, with or without `--` (`dotenv node <hub>`, `uvx mcp-proxy node <hub>`,
    `supergateway --stdio "node <hub>"`): from the first word that is one of the programs above (by its bare name, or a
    path to that program file), the rest is read as that program's command line, and only that word: what follows it
    is that program's arguments, so `tool --allow node npm start` is node running `npm`, not npm running a start script. A command line given as one argument counts when it is
    positional (`launcher "node <hub>"`) or the value of an option that takes a command (`--stdio`, `--cmd`,
    `--command`, `--exec`, `--run`, `--server`, `--spawn`, `-c`); the value of any other option is text
    (`--desc "node dist/index.js"`); `--stdio="node <hub>"` with `=` is the same as with a space. The words of a
    container or remote runner (`docker`, `podman`, `nerdctl`, `finch`, `kubectl`, `ssh`) run inside the image or on the
    other machine and are not read, the words after its `--` included (`kubectl exec -i pod -- mcp-agent-hub` is kept).
    `wsl` runs its command in the WSL distribution, from the entry's cwd: a `/mnt/<drive>/…` path is this machine's file
    and is read (`wsl node /mnt/c/tools/hub2/dist/index.js`), any other Linux path is inside the distribution and is not
    (`wsl node /home/u/agent-hub-bridge/dist/index.js` is kept). A server whose words name no such program
    keeps them all as data (a filesystem or git server on a checkout, `--exclude agent-hub`, a linter given a checkout
    file), and a folder whose name is a program (`--repository C:\repos\node`) is not one.

The command itself is read as a file only when it reads as a path (it has a `\` or `/`, or a script extension). A
bare program name such as `uvx`, `python` or `npx` is found on `PATH`, so a server whose `cwd` is inside a hub
checkout's `src` or `dist` is not counted for that. A command with spaces is one path when that file exists (with
`.exe`, `.cmd`, `.bat` or `.com` added) or when its arguments are given separately (`C:\Program Files\nodejs\node`).

What this cannot see, and why: a wrapper that is a binary (`.exe`: not readable as text); a program in another
language that starts the hub (`python start_hub.py`, `node start-hub.mjs` that spawns it: reading what arbitrary code
spawns is not bounded, and only shell wrappers are read); a wrapper inside a wrapper, or an npm script that runs
another script or wrapper (one level is read, to keep the check bounded); a command found only on `PATH` by a name
that says nothing (`start-hub` with no path: nothing names the hub); a path assembled at run time (`%HUB%`, `$HUB`, a
`$(...)` other than pwsh's `Join-Path`, a `NODE_OPTIONS` set in the environment the CLI itself runs in rather than in
the entry or its command line: the value is not in the profile); a workspace selector that names neither a package, a
path nor a glob (pnpm's `--filter "[origin/main]"` since a git ref), or a workspace more than three levels below its
root; a package manager named as the value of another program's option and followed by the hub's bin (`launcher
--via pnpm mcp-agent-hub`: read as that program's data, so `github-mcp --allow pnpm --repo mcp-agent-hub` is kept); a
relative path when
the entry has no `cwd` (Codex resolves it against the worker's folder, which is not known when the profile is read); a
copy of the hub whose `package.json` was renamed, a git URL or registry alias under another name (a fork renamed on
GitHub, `npm:other-name`), and a tarball whose file name does not say `mcp-agent-hub` (`npx -y C:\x\hub-renamed.tgz`):
only the archive's contents would say, and it is not unpacked; a container that runs the hub at a path inside the
image (`docker run … node /app/dist/index.js`: that path is not on this machine and says nothing); a launcher whose
remaining words start with a program this reader does not follow (`launcher my-runtime <hub>`); after a launcher's
`--`, an extensionless bin shim path that is not on this machine, or a hub script outside `dist/`
(`proxy -- <checkout>\src\index.ts`, read as data, as a linter's argument would be); an unlisted node option whose
value reads as a script (a path with a script extension, or a folder node can run: it is taken as the script, as
`node --no-warnings build/server.js` needs); cmd's delayed expansion and `call :label` jumps (only the text of each
line is read, not cmd's control flow); a Linux path inside a WSL distribution (it is not on this machine); and a hub
reached over HTTP. No entry is ever started to find out what it is. The Codex TOML reader compares quoted keys after
unescaping them, as TOML does (`x.command` and `"\u0078".args` are one server).

Read as a hub although it may not be one (the price of the rules above, each judged rarer than the launch it
catches): a server whose data holds a bare program name followed by a hub script (`tool --lang node <checkout>\dist\index.js`);
and `node --<unlisted boolean option> <folder with nothing to run, or an extensionless path that is not here>
<hub checkout>`, where node would fail on that folder anyway; and a value option of npm, pnpm, yarn or bun that the
reader does not list, before a hub checkout's script name (its value is read as the subcommand, so the entry is read as
running that word's script or bin: at worst a server is dropped, never a hub kept).

| Vendor | How the profile's servers reach the worker, without agent-hub |
|---|---|
| Claude (every account, `claude`, `claude-2`, ...) | The hub keeps `_meta.claudeCode.options.strictMcpConfig: true` on `session/new`, `session/resume` and `session/load`, so Claude Code adds nothing on its own, and passes the profile's servers itself as `_meta.claudeCode.options.mcpServers`: the user scope `mcpServers` of the profile's `.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`) and the local scope of the worker's folder (`projects["<cwd>"].mcpServers`, which wins on a shared name), without the ones `/mcp` disabled for that folder. A resumed session (`claude --bg --resume`) gets the same servers in its `--mcp-config` file beside the uplink. Not read: a project's `.mcp.json`, plugin servers, and claude.ai connectors, which need the account's own sign-in |
| Codex | Codex loads `config.toml` (`$CODEX_HOME` or `~/.codex`) itself. When it names an agent-hub, the hub starts `codex-acp` with `CODEX_HOME` set to a mirror, `<stateDir>/profiles/codex/<id>`, whose `config.toml` is the real one without the agent-hub tables, sub-tables, inline tables and dotted keys (every other line kept as it was). Every other entry of the real home is linked: folders as junctions or symlinks, files as hard links and never copies, so a refreshed sign-in in `auth.json` reaches both (Codex rewrites `auth.json` in place: `login/src/auth/storage.rs`, `save`). What the hub linked is listed in the mirror's `.agent-hub-mirror.json`; at each launch a linked entry whose real one is gone (a deleted `AGENTS.md`, an `auth.json` removed by `codex logout`) is unlinked, anything Codex wrote inside the mirror itself is kept, and a folder of its own that the real home later also has is renamed aside (`<name>.mirror-only-<time>`), never deleted. Should the mirror's `auth.json` ever be its own file and newer than the real one, the launch stops there and falls back rather than replace it. The hub logs which entries it left out. `sessions`, `archived_sessions`, `skills`, `plugins`, `history.jsonl` and `session_index.jsonl` are created in the real home first if missing, so they are linked too: a skill or plugin a worker installs reaches the person's own Codex. Per-install state Codex makes on its first run (`.sandbox`, `.sandbox_migration`, `installation_id`, `cache`, `tmp`, `thread-writer-locks`) is not created in the real home, so on a home that lacks it (a fresh Codex user whose first run is a hub worker) it stays in the mirror: a second `installation_id`, and with `sandbox = "elevated"` a Windows sandbox set up per mirror (audit round 16, R16-5). A home Codex has already run in has them and the mirror links them. The mirror's `auth.json` link lasts only while a Codex worker runs on it: each worker holds a lease in the mirror's `.agent-hub-leases` folder (named by the hub's pid, so every hub on the same state dir sees it), the last worker to exit removes the link, a hub that exits removes the links its workers held, and each hub start removes the link of every mirror no live hub has a worker on (left by a hub that was killed). A mirror `auth.json` that may hold a sign-in Codex refreshed in the mirror alone is never removed: one that is its own file and newer than the real one, and, for a mirror made before this change (no `.agent-hub-home` naming its real home), one that is not still a hard link (link count 1) (audit round 16, R16-6). Upgrade note: hubs older than this change take no lease, so while one still runs a Codex worker, a new hub's start can remove that mirror's link under it (see the PR's promotion steps). The SQLite databases are not linked (SQLite keeps its WAL beside the file, so two folders would split it): the launch sets `CODEX_SQLITE_HOME` to the real home unless you set one or `config.toml` names its own `sqlite_home`. The reader also takes a top-level `mcp_servers = { ... }` table, which the mirror rewrites without the hub members. Why not `CODEX_CONFIG` with `enabled = false`: codex-acp gives `CODEX_CONFIG` only to the threads it opens for the session (`thread/start` `config`), and opens a thread of its own to write the session title (`SessionTitleGenerator`, an ephemeral `thread/start` with no `config`). That thread reads the plain `config.toml`, so Codex started the agent-hub entry about 1.5 s into every first turn (audit round 15, F1). With no agent-hub left in the mirror, an orchestrator's own `agent-hub` server is added by codex-acp as passed. Hubs that share a state dir build a mirror one at a time (audit round 17, R17-1: before this, about one build in four failed when hubs started Codex workers at the same moment). The build holds `<mirror>.lock`, a folder made under a temp name with an `owner` file (`<pid> <nonce> <time>`) and renamed into place, so it never exists without its owner. A lock is stale when its pid is gone, when it is older than 20 s (no build takes that long, so a live pid that kept it is a reused pid), or when it has no owner file and is older than 5 s; a hub that finds it stale renames it aside to a name of its own and only then removes it, so of several hubs that find it stale only the one whose rename succeeds goes on, and a hub removes the lock at the end only while it still holds its own nonce. After its rename it checks that the folder it moved holds the owner it judged stale; if another hub made a fresh lock in between, the folder is put back and this hub waits. A hub that shuts down while a worker waits for the lock starts no adapter for it: the registry stops runs that are still starting, and a start that sees the stop gives its lease back and spawns nothing. The hub's own launches wait for a busy lock without blocking its event loop (one try, then a timer) for up to `AGENT_HUB_MIRROR_LOCK_MS` (15 s); a direct synchronous caller blocks for at most 2 s. Renames are retried for about 0.2 s while Windows reports `EPERM` or `EBUSY`, each writer uses its own temp name, and a file error is retried three times. What is still failing then refuses that worker's launch with the cause in words: another hub building the same copy (try again in a moment), a file held open by another process, or permission denied on a named path (check that folder's permissions or ACL, or point `AGENT_HUB_STATE_DIR` at a folder this user owns). It never starts Codex on the plain profile, whose agent-hub the title thread would start. The same holds for agy. Fallback, only for a lasting cause: when no mirror can be made because the sign-in is in the keyring (`cli_auth_credentials_store = "keyring"` or `"auto"`, which Codex files under a hash of the `CODEX_HOME` path) or `auth.json` cannot be hard linked (the state dir is on another volume), the hub logs why and uses the per-session `CODEX_CONFIG` override as before, which hides the tools but does not stop the title thread from starting the process. Side effects of the mirror: an edit Codex makes to `config.toml` during a worker stays in the mirror, a file Codex replaces by renaming (`session_index.jsonl` when a thread is deleted) is not written back to the real home, and codex-acp's watch for session-list changes falls back to its 30 s check. Project `.codex/config.toml` files are not read |
| Antigravity | `agy acp` loads `<home>/.gemini/config/mcp_config.json` and has no per-session switch for it. `<home>` is the provider's own home: its `env.USERPROFILE` on Windows (`HOME` elsewhere), the same env its resume runs with, else the hub's own home, so a second account (`agy-b` with `env.USERPROFILE`) gets a mirror of its own `.gemini`, never the hub user's (audit round 18, R18-1). The hub starts `agy acp --gemini-dir <mirror>` (since the review of PR #14 always, not only when that file names an agent-hub), where the mirror (`<stateDir>/profiles/agy/<id>`, the hub's own state dir, so a sandboxed hub never writes under the real `~/.agent-hub`) links every entry of `~/.gemini` to the real one (folders as junctions or symlinks, files as hard links, else copies) except `config/mcp_config.json`, which is written without the agent-hub entries. Entries the real folder dropped are unlinked from the mirror, and one agy made inside the mirror is renamed aside rather than deleted, as for Codex. Conversations stay in the real `~/.gemini/antigravity-cli` (a top-level folder agy creates later, one that `~/.gemini` did not have when the mirror was built, stays in the mirror). An entry already right is left alone at the next launch, and one a running agy holds open is skipped, so parallel agy workers keep the filtered config. Checked live with the installed agy: `--gemini-dir` loads the mirror's MCP servers, sign-in is unaffected (agy keeps it in the Windows Credential Manager), and the session opens. A `--gemini-dir` you put in the provider's `args` is kept. A file agy replaces by renaming inside the mirror is not written back to `~/.gemini`. The build takes the same lock and the same three tries as Codex's, and a passing failure refuses the launch the same way. For a lasting cause (any error other than those, a full disk for one) the hub logs `could not leave the profile's agent-hub out for <provider>: <cause>` and starts agy on its plain profile, agent-hub included, because agy has no per-session switch to fall back to. agy also loads `<workspace>/.agents/mcp_config.json`, which the copy cannot filter, and over ACP it does not apply the person's own `permissions.deny` itself (checked live on 1.5.25 in a sandbox home: with `read_file(private)`, `write_file(secret)` and `mcp(agy-userdeny/*)` denied in `settings.json`, `agy acp` read the file without asking anyone, and asked its client about the edit and the MCP call and ran both once allowed), and `agy acp` takes no `--settings`. So every hub-started `agy acp` runs on the copy, agent-hub or not, with `--cli_dir_name ../agent-hub-cli` ("Subdirectory under app_data_dir for CLI settings and logs", `agy acp --help`): agy joins it to `<copy>/antigravity-cli` lexically, so it reads its settings from `<copy>/agent-hub-cli/settings.json`, in the hub's state dir, while its conversations stay in the real `antigravity-cli` (checked live; an absolute path there is ignored by agy). That file is the person's whole `settings.json` with `toolPermission` set to `strict` ("prompts before every tool action, including file reads"), which agy over ACP does honour: it then asks the hub before workspace reads too. The person's own file is never changed. The hub answers every request itself, in every permission mode, before `auto` approves or `ask` parks anything (audit round 20, R20-1 and R20-2; review of PR #14): it refuses a call to an agent-hub entry of the home or workspace file, and a call one of the person's deny rules matches ([agy permissions](https://antigravity.google/docs/permissions): "Deny rules in your permissions block an action in every mode"). Enforced live: `mcp(server/tool)`, `mcp(server/*)` (agy's `call_mcp_tool` and MCP resource tools); `read_file(path)` (agy's `read_file`, workspace reads included); `write_file(path)` (agy's `write_file` and `edit_file`, one edit or several, and any other tool with a `Path` whose kind is not `read`; a `read_file` rule also refuses writes there); paths relative to the workspace, with `.` and `..` resolved and `/` and `\` alike on both sides; `command(prefix)` and `command(regex:…)` (agy's `run_command`, which is also how agy deletes or moves a file: it has no tool of its own for either); and `*` for a whole kind. Commands are matched both ways agy documents, so the hub refuses at least what agy would on any OS: each `&&`, `||`, `;` or `|` part of the line from its start, a prefix word by word and a regex token by token (each token an anchored `^(?:token)$`), as on POSIX shells; and the whole line, a prefix rule as the whole line and a regex across it, as on Windows. A workspace `read_file` that agy asks about only because of `strict` is answered as agy's default answered it: allowed, in every mode, once no rule denies it and no `refuse` rule of the hub's policy (the `policy` setup step) matches it; the policy's approval classes do not park these reads, which the hub never saw before. Files are read at each request; one that cannot be read or parsed, after one retry, refuses the request. A refused call ends agy's turn (seen live); its reply, the `agent_wait` result and the done notice say what the hub refused and why: as the whole reply when the turn has no text, or after the text it wrote first (`[agent-hub] The hub refused a tool call of this agent in this turn:`). A `settings.json` or `mcp_config.json` that is there but cannot be parsed refuses the launch ("agy worker not started: <file> could not be parsed ...; fix the file, then dispatch again"), rather than starting agy without the copy, its settings and `strict`. Not enforced by the hub: `read_url`, `execute_url` and `unsandboxed` rules; a `read_file` or `write_file` rule against what a shell command does (`Get-Content`, `cat`, `Remove-Item` read and change files through `run_command`, which only `command(...)` rules cover, as in agy itself); permission rules of agy's Project and Shared scopes (only the person's global `settings.json` is read); and an agy whose launch the hub does not shape (a `--gemini-dir` of the provider's own, or a wrapper command): the guard still answers its requests, chosen by the name the adapter gives itself in ACP `initialize` ("Antigravity ACP Server"), but without `strict` its workspace reads are not asked about. The entry's process itself still starts |

Resumes (audit round 19, R19-1). A stopped agent the hub started is resumed without the profile's agent-hub too, in
every permission mode, since its resume may approve every call. The top-level `agy` (`agy --conversation <id>`, the
delivery ladder's resume rung) has no `--gemini-dir` flag, and agy 1.5.25 has no flag, variable or setting that leaves
a configured server out for one run: servers come only from `~/.gemini/config/mcp_config.json` and
`<workspace>/.agents/mcp_config.json`, and `disabled` lives only in those files. So the resume keeps the real home
(the turn's tools and MCP servers see the same home as the live worker's) and passes `--settings` ("for this session
only, never saved"): the person's whole `~/.gemini/antigravity-cli/settings.json` with `mcp(<name>/*)` added to
`permissions.deny` for every agent-hub entry of both files (a `deny` written as one string becomes a list holding it).
agy merges `--settings` into that file object by object, keeping what it does not name, but an array it names
replaces the file's array (checked live on 1.5.25 in a sandbox home: a file rule allowing a probe server survived a
`--settings` naming only `permissions.deny`, and a file rule denying it was dropped by one), so the person's own deny
rules are carried in the array passed. agy applies deny rules in every mode, `--dangerously-skip-permissions` included
(checked live: "Matches user-configured deny rule", while another server's call ran). Limits: agy still starts the
entry's process. The resume sets `AGENT_HUB_NO_PROFILE_HUB` to a one-time marker file holding the agy process's pid;
every process of the resumed turn inherits it, so the hub's own entry (`dist/index.js`) exits at start, with a stderr
line saying why, only when that agy is its direct parent (checked live: each MCP server agy starts has agy.exe as its
parent). A hub something else in the turn starts says it ignored the marker and runs as usual. An entry that runs
another program, a wrapper in between, or an older hub starts but cannot be called. An MCP config or settings file that is there but cannot be read or parsed refuses the resume,
which is retried inside the usual bound, never run unfiltered. An earlier build moved `USERPROFILE` to
`<stateDir>/profiles/agy-home/<id>` instead; the hub and the daemon remove those folders at start (the `.gemini`
junction in each as a link; `agy-home` or an id folder that is itself a link is skipped). Codex's resume
rung (`codex exec resume <id>`, `src/channels/codex.ts`) is one process, so it turns every agent-hub entry of the
home's `config.toml` off with one `-c 'mcp_servers={agent-hub={enabled=false}}'` (checked with `codex mcp list`: the
entry is listed disabled, the others unchanged); a `config.toml` that cannot be read refuses the resume, and one Codex
cannot parse is refused by Codex itself ("Error loading config.toml"). A session the person started by hand keeps its profile as it is,
agent-hub included. The Codex resume runs on the real `CODEX_HOME`, because it also serves sessions the person started
by hand. That home is the session's
provider's own `env.CODEX_HOME` from the hub's config when it sets one (a second Codex account resumes in its own
home), else the daemon's `CODEX_HOME`, else `~/.codex`. The daemon finds a session's channels by its vendor, which
the hub takes from what the provider runs as well as its name (`codex-b` or any `codex-acp` command is Codex, any `agy`
command is Antigravity, any `claude-agent-acp` command or `CLAUDE_CONFIG_DIR` is Claude), and the Claude and agy channels, like the Codex one, run a session with its provider's own env from the
hub's config (`CLAUDE_CONFIG_DIR` for Claude; `USERPROFILE`/`HOME`, whose `.gemini` holds the account, for agy), so a
second account of any vendor wakes and resumes like the first (audit round 17, R17-3), in the same home its launch
used (audit round 18, R18-1). A hub-started Claude worker is recorded with the `CLAUDE_CONFIG_DIR` it really ran with:
its provider's, else the one the hub's own process has (a hub started by a second-account Claude Code passes that dir
on to a provider that sets none), else none for `~/.claude`. Its account label (`claude/second` in notices) and its
resume follow that record, so a message after `agent_stop` resumes it in the profile it ran in (audit round 18,
R18-2). A resume that finds no transcript of the session in that profile (`<profile>/projects/<folder>/<id>.jsonl`)
starts nothing: the message fails at once and its sender gets one notice naming the profile, instead of being marked
delivered to a `claude --bg --resume` that finds no session. That provider env is used only for a session the hub
started (registered as `acp-<vendor>`): a session the person's own CLI hook registered (`claude-code`, `codex`,
`antigravity`, with a plain provider name) keeps the home it recorded. For Claude that is the `config_dir` the hook
wrote, and none means the default `~/.claude`; a second-account hook row without one (no socket) uses the person's
own `~/.claude-<account>`. A hub provider's `CLAUDE_CONFIG_DIR` never moves a hook session, whatever that folder is
called (a `.claude` folder in any work directory included; audit round 18, R18-4). A Claude cloud lane is treated like a hub row: its
summon records the profile it ran in (`channel_endpoint.config_dir`, the account's dir from the hub's config, so a
provider dir named `.claude` is the main account's), and follow-ups run there; a lane registered before that is looked
up as the summon does. A hub started that way is a
separate top-level hub; the worker's uplink is not affected.

`agent_status` (no arguments) reports the policy in force under `orchestration`, including *why*
nesting is unavailable when it is — a parent that has to dispatch everything itself should be able
to read the reason rather than infer it from missing tools.

### Isolation

Several builders dispatched against one checkout edit the same files and overwrite each other.
`isolation: "worktree"` (on `agent_dispatch` or `agent_ask`, creation-time only) gives each agent a
tree of its own:

```
agent_dispatch(name: "api", cwd: "/repo", isolation: "worktree", prompt: "Add the endpoint.")
agent_dispatch(name: "ui",  cwd: "/repo", isolation: "worktree", prompt: "Add the form.")
```

- **Where.** `git worktree add <stateDir>/worktrees/<short id> -b agent-hub/<name>-<short id>`, cut
  from the current `HEAD` of the repo `cwd` is in. The agent runs in the same subdirectory inside
  the worktree that `cwd` named in the checkout. A `cwd` outside a git repo is an error.
- **Reported.** `worktree: {path, branch}` appears in the `agent_dispatch` / `agent_ask` result and
  in `agent_status`.
- **Cleanup on `agent_stop`.** No commits beyond the base and no uncommitted changes (untracked
  files count): the worktree and its branch are deleted. Otherwise both are kept, and `agent_stop`
  reports `{path, branch, removed: false, commits, uncommitted_changes}` so you can review or merge
  the branch. Removing a kept one afterwards is yours to do (`git worktree remove`, `git branch -D`).
- **Later cleanup.** A worktree `agent_stop` kept is removed by the daemon's cleanup (see
  [Idle agents and cleanup](#idle-agents-and-cleanup)) once it is clean and every commit on it is on
  a remote; until then it is listed with the reason it is kept.
- **Restarts.** A hub restart or an adapter crash leaves the worktree alone, and the path and branch
  are saved in `agents.json`, so `agent_resume` reattaches the agent in the same tree. If the
  directory was deleted but the branch survives, it is checked out again.
- **Sub-orchestrators** can pass `isolation` for their own workers; their worktrees live under the
  child hub's state dir.

### Idle agents and cleanup

Stale agents are closed automatically so they do not hold memory, and old worktrees and files that are no longer used are
deleted reliably. The same code serves every provider (Claude, a second Claude account, Codex, agy and the rest).

**Idle reaper** (in each hub, `reapIdle` in `src/registry.ts`). Every quarter of `idleReapMs` (at most a minute), an
agent whose adapter has had no turn and no output for `idleReapMs` (default 30 minutes; `0` turns it off) has its
adapter stopped. The agent is not stopped in the `agent_stop` sense: its record in `agents.json` keeps its session and
gets `reaped_at` and `reap_reason`, its worktree stays, and its session row stays `idle`. Any tool that names it
(`agent_send`, `agent_ask`, `agent_resume`, `agent_wait`) resumes it under the same `agent_id` with its provider
history, and a message the daemon delivers to it through the hub's inbox does the same. `agent_status` describes it
from its record without resuming it. An agent in `rate_limited` (with no retry scheduled) or `failed` state is reaped like an idle one: both are resumable from
its record. Never reaped:

- a turn running, the orchestrator's or one the adapter started itself;
- a permission request parked for `agent_permission`;
- a caller blocked in `agent_wait`, a steer in progress;
- a background task it started that is still running, or one that finished and will wake it (with comms on the
  adapter reports its tasks);
- a tool call that started background work (`run_in_background`) while those reports are off: the hub cannot see
  its end, so the agent is kept until `agent_stop`;
- a shell under its adapter that was not there when the adapter started (a background build, a Codex background
  terminal) or anything running under such a shell. The hub records the adapter's process tree right after the
  start; until then, or when the process table cannot be read, the agent is kept;
- a sub-orchestrator (`orchestration: true`) whose child hub still has a live agent: its child hub and workers run
  under its adapter;
- a `wait_for_reply` the daemon holds on a message to or from it (if the daemon cannot be asked, the agent is kept);
- sends queued for it, a retry scheduled after a rate limit, or a tool call of its last turn the adapter has not
  reported finished (agy's only background signal). An update that closes such a call after the turn ended is applied
  to that turn, so a Codex background terminal or an agy command that has ended no longer keeps the agent;
- `keep_alive`, set with `hub_housekeeping(action: "keep_alive", agent, on)` or
  `node dist/cleanup.js --keep-alive <agent> [--off]`; it survives a resume;
- a throwaway session with no record to resume it from.

The owner is told once: with comms on, the daemon queues one message (`notice: "reaped"`) to the session that
dispatched the agent; always, the bus publishes `agent_reaped`. `hub_housekeeping(action: "reap", dry_run: true)` lists
who would be stopped and why the others are kept. A message the daemon delivers through the hub's inbox resumes a reaped
agent also after a hub restart, from its record. The reaper waits up to 5 s for the adapter to exit; one that outlives
that keeps its ownership record, and the stale adapter sweep ends it 15 s later.

**Stale adapters** (`sweepStale` in `src/adapter-owners.ts`). Every ten minutes, and on `hub_housekeeping(action:
"reap", dry_run: false)`, the hub reads the adapter ownership records and ends an adapter it started whose agent it no
longer holds, and one whose hub has exited. As at startup, a process is killed only when its recorded start identity
matches, so a pid reused by another program is never touched; a record without one is reported, not acted on.
`agent_status` shows the last sweep under `stale_adapter_sweep` when it found anything.

**File cleanup** (`src/housekeeping.ts`). The session daemon runs it at start and every `cleanupIntervalMs` (default 6
hours); a top-level hub with no daemon runs it once at start. By hand: `node dist/cleanup.js [--dry-run] [--json]
[--retention-days N]` or `hub_housekeeping(action: "cleanup", dry_run)`. Each item is listed as removed or kept with
its reason. Only what the hub made and recorded is removed. The hub home (`resume-mcp`, `messages`) is cleaned only
when it belongs to the state dir being cleaned: `AGENT_HUB_HOME` when set, else `~/.agent-hub` only for its own `runs`
folder, so a sandbox or test state dir never touches the real home.

| What | Removed when | Kept when |
|---|---|---|
| Worktree recorded in `agents.json`, under `<stateDir>/worktrees` | its agent is stopped, `git status --untracked-files=all` is clean (whatever `status.showUntrackedFiles` says), and no commit since the base is missing from every remote, counting the recorded branch, HEAD, every commit in the worktree's HEAD reflog (a commit made on a detached HEAD) and every local branch that reflog shows checked out. A branch is deleted only when it holds no commit the base lacks | the agent is live or reaped, a hub holds the tree's lock (an agent runs in it), there are uncommitted or untracked changes, a commit is on no remote, the tree is locked with `git worktree lock`, git cannot inspect it, or the path is outside `<stateDir>/worktrees`. A folder there that no record names is listed only |
| Turn logs `<stateDir>/<agent_id>/` | the agent was stopped more than `fileRetentionDays` (14) ago and the folder holds only `turn-N.json` and `latest.json` | anything else is in the folder |
| Codex and agy profile mirrors `<stateDir>/profiles/{codex,agy}/<id>` | not launched from for `fileRetentionDays` | a live hub holds a lease on it (the auth.json lease), its lock is held, a running adapter's command names it, a sign-in file in it is not a hard link to the real home's, or it holds a `.mirror-only-*` entry the CLI wrote |
| Temp files `agent-hub-no-profile-hub-<pid>-*.json`, `agent-hub-pty-<pid>-*` | older than a day and the process named in the name has exited | younger, the process still runs, or a pty folder of the older form without a pid |
| `<hub home>/resume-mcp/*.json`, `<hub home>/messages/*.txt` | older than the retention (messages: 7 days) | younger |

A worktree is never handed to `git worktree remove`, which follows a junction and empties its target (seen with git
2.52.0.windows.1). The cleanup and `agent_stop` both remove it the same way: every symlink and junction in the tree,
ignored folders included, is unlinked as a link first; then the tree is removed entry by entry with `lstat`; then only
this tree's own registration (`$GIT_DIR/worktrees/<id>`, checked to name this tree, not locked) is deleted. The hub
never runs `git worktree prune`: that drops every missing worktree of the repo, one on an unplugged drive included, with
its index, HEAD and reflog. A tree that holds a git repository inside an ignored folder (a clone under `vendor/`) is
kept, since that repository's own commits would go with it. A stopped agent whose tree and empty branch were removed
stays resumable: `agent_resume` makes the branch again from the recorded base and checks it out. The whole check and removal runs under the tree's lock file (`<tree>.lock`, beside it):
a hub takes it before it resumes or starts an agent in the tree and holds it until the adapter stops, waiting while a
cleanup pass holds it, and the cleanup reads the agent's record again once it has the lock. The lock records its
holder's pid and start time, so a lock left by a process that died, whose pid has since gone to another program, is
taken over at once instead of stalling a resume.

A mirror is renamed aside under its lock before removal, and the leases are checked again on the moved folder, so a hub
launching at that moment builds a fresh one. Every removal walks with `lstat` and unlinks a symlink or junction as a
link, never following it, and refuses a target whose parent folder resolves outside the hub's folder; a hard link loses
only its own name. A removal that fails part way is retried at the next pass.

### Tool allowlists

`tools` (on `agent_dispatch` or `agent_ask`, creation-time only) limits an agent to some ACP
tool-call kinds: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other`,
or the shorthands `"read-only"` (read, search, think, fetch) and `"all"`.

```
agent_dispatch(name: "reviewer", tools: "read-only", prompt: "Review the diff on this branch.")
```

A permission request for a kind outside the list is denied, and logged in the transcript as
`permission_denied … (kind=edit not in allowlist)`. Kinds in the list follow `permission_mode` as
before (`auto` approves, `ask` parks). The list is saved with the agent and re-applied on resume,
and `agent_status` shows it with `tools_enforcement: {level: "full" | "partial", reasons}`.

**Why "partial" exists.** The hub only sees tool calls the adapter *asks* about, and adapters run a
lot without asking. So when the list leaves out anything beyond reads, the hub first switches the
session into the adapter's "ask before changes" mode (the `mode` config option set to `read-only`
or `default`, whichever is offered). What that buys, per adapter:

| | Asks the hub before | Runs without asking |
|---|---|---|
| **Codex** (`codex-acp` 2.0, mode `read-only`; its default mode `agent` asks for almost nothing) | file edits, commands needing more than the read-only sandbox, network access | reads, searches, commands the read-only sandbox allows |
| **Claude** (`claude-agent-acp` 0.84, mode `default`) | Edit/Write, Bash, WebFetch | Read, Grep, Glob, and anything an allow rule in your own Claude settings matches |

So the level is `full` only when every excluded kind is one of `edit`, `delete`, `move`, `fetch`
and the asking mode was set. It is `partial`, with a reason for each gap, when the list excludes
reads/searches/thinking (never asked for), `execute` (read-only commands still run, though nothing
that writes does), or `other` (MCP tools are not reliably asked for), or when the provider has no
asking mode at all. A `"read-only"` reviewer is therefore reported `partial` — it cannot write, but
it can still run commands that only read.

Allow rules in a vendor CLI's own settings are applied before the hub is asked, so they can
pre-approve a call the list excludes. Restricting tools at the source (for example Claude's
`_meta.claudeCode.options.tools`) would close that, but it is per-vendor and not done here.

### Agent definitions

Roles you use repeatedly — a reviewer, a builder — drift when their persona, provider, model and
effort are retyped on every call. Put them in a file instead and pick it by name:

```
agent_dispatch(agent_type: "reviewer", prompt: "Review the diff on this branch.")
agent_ask(agent: "rev", agent_type: "reviewer", message: "Is the retry logic sound?")
```

**Where.** Markdown files, searched nearest first; the first file defining a name wins, so a project
definition overrides a user one of the same name:

1. `<cwd>/.agent-hub/agents/*.md` — `cwd` is the call's `cwd`, or the server's
2. `~/.agent-hub/agents/*.md`
3. `<cwd>/.claude/agents/*.md` — existing Claude Code definitions, reused as they are

**Format.** YAML frontmatter, then the persona as the body:

```markdown
---
name: reviewer
description: Skeptical reviewer for diffs. Reads, never edits.
provider: claude
model: claude-opus-5-5
effort: high
tools: read-only
---
You are a skeptical staff engineer reviewing a change. Lead with what breaks,
then what is missing. Be blunt and brief.
```

| Field | Notes |
|---|---|
| `name` | Defaults to the file name |
| `description` | Shown by `agent_types` |
| `provider`, `model`, `effort` | As on `agent_dispatch` |
| `permission_mode` | `auto`, `deny` or `ask`. Also decides what a resume after the hub is gone may do: see [Resume permissions](#resume-permissions) |
| `chat_mode`, `allow_tools`, `orchestration` | `true` / `false` |
| `isolation` | `worktree` — see [Isolation](#isolation) |
| `tools` | Tool kinds, as a list (`[read, search]` or `- read` lines), a comma-separated string, or `read-only` / `all` — see [Tool allowlists](#tool-allowlists) |

Anything you pass on the call itself overrides the definition, so `agent_type: "reviewer", model:
"…"` is the reviewer on a different model. `agent_type` is creation-time only: once the agent exists
it is ignored.

**Claude Code files** (`.claude/agents/`) contribute `name`, `description`, the body, and `tools`,
whose tool names are mapped to kinds (Read → read; Grep, Glob → search; Edit, Write → edit;
Bash → execute; WebFetch, WebSearch → fetch; anything else → other). `model` is ignored there,
since Claude Code's aliases (`sonnet`, `inherit`) are not model ids the hub can bind. Fields the hub
does not use are listed back as `ignored_fields`.

**Finding them.** `agent_types(cwd?)` lists every definition with its `name`, `description` and
source file. A file with malformed frontmatter is listed under `errors` with the reason, and naming
it in `agent_type` fails the call with the file's path — it never takes the server down. An unknown
`agent_type` fails with the names that are available.

The parser handles the subset of YAML agent files use (`key: value`, quoted strings, booleans,
`[a, b]` and `- item` lists, `|` / `>` blocks); it is not a general YAML parser.

---

## Cross-CLI sessions and subagent messaging

A small local daemon (`SessionDaemon`) keeps a registry of sessions across every CLI that connects a hub: Claude Code, Codex, Antigravity, Cursor, OpenCode, and the ACP subagents the hub spawns. It stores a parent/child tree and a message inbox per session in SQLite, so a subagent can report back to whoever started it.

- The first hub to start launches the daemon if none is running. It listens on `127.0.0.1:8786` by default and keeps its database at `~/.agent-hub/sessions.db` and a bearer token at `~/.agent-hub/daemon.token`.
- Set `AGENT_HUB_DAEMON_PORT=0` to turn it off. The `session_*`, `child_reply` and `parent_message` tools then return "session registry daemon is disabled or unavailable".
- Each hub tags itself with `AGENT_HUB_CLIENT_CLI` (`claude-code`, `codex`, and so on). `scripts/sync-cli-configs.mjs` sets that for every installed CLI, see [Maintenance scripts](#maintenance-scripts).
- A sub-orchestrator (an agent dispatched with `orchestration: true`) gets `AGENT_HUB_DAEMON_URL`, `AGENT_HUB_DAEMON_TOKEN`, `AGENT_HUB_PARENT_SESSION_ID` and `AGENT_HUB_SELF_SESSION_ID` from its parent hub, so `parent_message` knows where to send.

Tools:

| Tool | Use |
|---|---|
| `session_tree` | Ancestors, siblings and descendants of this session or a `session_id`. |
| `session_list` | Filter sessions by `status` (active, idle, awaiting_reply, stopped, archived), `cli_type`, `root_only`, `parent_session_id`, `run_id`, `limit`. |
| `session_inbox` | Messages sent to this session. `unread_only` defaults to true; `ack: true` marks the returned ones read. |
| `child_reply` | `to_session_id` plus `message`; set `reply_to_msg_id` to wake a child that is waiting; `kind` is `reply`, `steer` or `progress`. |
| `parent_message` | Only in a subagent. `kind` is `progress`, `question`, `blocker` or `result`; `wait_for_reply` blocks up to `timeout_s` (default 120) for a `child_reply`. |

Two MCP resources expose the same data read-only: `agent-hub://sessions/tree` (this session's hierarchy) and `agent-hub://sessions/inbox` (unread messages).

For a worker you started with `agent_dispatch`, `agent_wait` and `agent_send` already cover the conversation. The session tools matter when the child is a different CLI's own session, or when a nested subagent needs to ask its parent something while it runs.

### Delivery daemon (communication contract, off by default)

**Status: built in the daemon and used by the hub's tools.** The daemon side of the communication contract (work package 2 in `docs/design/comms-contract.md`) is in place and tested with fake providers, and the hub's tools that use the addressing below (work package 6) are described in [Agents talking to each other](#agents-talking-to-each-other). The Claude channel (work package 3) was run live on the claude-2 account (`~/.claude-second`); the main account (`~/.claude`) is covered by the installer and the hook tests, not run live. The Codex and Antigravity channels and hooks (work package 4) are built too, see below. Nothing changes unless you start the daemon with `AGENT_HUB_COMMS=1`; with it unset the daemon behaves as described above, byte for byte.

With `AGENT_HUB_COMMS=1` the daemon:

- **Stores every message before delivering it.** A message stays `queued` until a channel confirms it, then becomes `delivered` (with `delivered_by` naming the channel) and, once the receiving session acks it, `acked`. Nothing is dropped; a message that cannot be delivered says why in `delivery_detail`.
- **Picks the channel from a liveness check, not from the last status.** The state is `stopped`, `idle`, `running`, `waiting_input`, `cloud`, `cloud_ended` or `uncertain`, decided from the provider's own listing first, then the pid the session reported, then the last event. A pid without a listing is `uncertain`. Right after the daemon resumes a session, a listing of `notLoaded` is treated as lagging while the resumed process is still running and no listing has shown the session yet (the record ends when a listing shows it, when the pid is gone or has been reused by another process (its recorded `pid_identity` no longer matches; the daemon reads the pid's start time when a resume returns a pid, the probe runs only when no provider listing decides the state, is cached per pid for 30 s and shared by concurrent lookups, so a burst of sends costs one probe; if it fails or times out the recipient is `unknown`: the message waits and nothing is resumed or delivered), or on `stop`), so a second message does not resume it again.

  | Recipient | First channel | If that is unsupported or fails |
  |---|---|---|
  | `running` | `deliver` (steer if the sender asked, otherwise queue) | a steer degrades to a queue and the mode used is returned; then the inbox |
  | `idle`, `waiting_input` | `wake` | the fallback the provider declared (usually `deliver` queue), then the inbox |
  | `stopped` | `resume` with the message as the first prompt | reported unreachable with the provider's reason; the message is retried inside a 60 s bound (`unresumableMs`), then failed with one notice, or failed at once when the provider's refusal is final (not signed in, session gone, an `ask` agent with no hub to hold it, a `deny` or allowlisted agent whose vendor will not run its restricted mode; see [Resume permissions](#resume-permissions)). A message to a stopped `ask` agent of any vendor is held the same way as the next case while its hub runs. A Claude agent a hub dispatched and then stopped (`agent_stop`) whose folder Claude does not trust is not failed: while that hub runs, the message is held (no bound, the sender told once) and delivered through the hub when `agent_resume` brings the agent back; if the hub exits first it is tried again like any message to a stopped session |
  | `cloud` | the provider's push; the lane confirms with an ack (`/v1/messages/:id/ack` or `acked_msg_ids` on `/v1/notify`) | reported unreachable |
  | `cloud_ended` (task `completed` or `failed`) | none | reported unreachable; a pushed message never confirmed is reported to its sender as possibly unread |
  | `uncertain` | `deliver` (queue) | the inbox. It never resumes and never wakes |

  A session a human is typing in (`human_attended`) is never resumed. The inbox rung means the Stop hook of the receiving session drains the queue with `POST /v1/sessions/:id/drain`. A drained message is leased to the hook, not delivered: it becomes `delivered` when the hook acks it (`POST /v1/messages/:id/ack`), and that is when the sender is told. If no ack comes within the lease (60 s) or the daemon restarts, the message is queued again, in its original place; newer messages wait behind a leased one.
- **Never makes a second session.** `resume` is only issued to a session that is provably stopped, under a claim in the state directory (`claims/`, the same store the hub's own turns use). The claim is held until the engine has written the resumed process's pid, channel and `running` state back to the session row (a channel returns them in its outcome), so the next message cannot read the old row and resume the session again. A resume that ended without an answer holds further resumes for 30 seconds, then the session is checked again.
- **Delivers at least once and tells the receiver how to dedupe.** A client-supplied `msg_id` that already exists returns the existing row (`duplicate: true`); reusing one for a different message is a 409. The envelope carries `msg_id` and tells the model to ignore a copy it already handled. A message that was sent but whose confirmation was lost is sent again, with the same `msg_id`. **A late ack after a lease expires means two copies:** if the Stop hook is slow or dies, the lease (60 s) runs out, the message is queued and handed out again, and the first hook's ack may arrive afterwards. The ack is accepted and settles the message (it is not handed out a third time), but the second copy has already gone out. That is at-least-once, and the daemon cannot tell whether the first hook showed the model the message. Dedupe on `msg_id`: the envelope tells the model to ignore a copy it already handled, and a hook or relay with its own state should skip an id it has already acted on.
- **Never resends an ambiguous delivery.** When a channel's result is ambiguous (it may have carried the message) or an op is abandoned at its timeout, the message is `pending_confirmation`, not queued for a retry: it is not sent again through any rung. The recipient's ack, the provider's transcript check (`confirm`) or a late success settles it as delivered; with no evidence in 60 s (`confirmMs`) it becomes `failed` ("delivery unconfirmed") and its sender is told. That sender's later messages to the recipient wait behind it meanwhile.
- **Answers a send quickly.** `POST /v1/messages` stores the message and answers when the first delivery attempt ends, or after 3 s with `202` (`accepted`, `msg_id`, `delivered: false`) while the delivery goes on; `wait: false` answers `202` at once. Repeat a send with the same `msg_id` to check on it: it never delivers twice.
- **Keeps order per sender.** Oldest first for one sender to one recipient; a message waiting for a retry holds back that sender's later messages (their `delivery_detail` says so), but never another sender's, and never the daemon's notices, which are their own lane tried first. A parked message (attempts exhausted, or nothing can carry it) keeps holding back that sender's later messages and is retried on events. A `steer` message bypasses the queue.
- **Retries without polling.** A failed delivery is retried on an exponential backoff (1 s, doubling, capped at 5 min, 8 attempts), then parked. A parked message, or one waiting for a hook, moves again on an event: the recipient registering, a status or channel update, a turn end, or a hook drain; once its tries have run out, a new message to the same recipient, a notice or another sender's retry moves it only if the recipient's state has changed since it was parked. On a cloud lane only becoming a cloud lane, leaving `cloud` or a daemon start moves messages early: a cloud push that fails (its program could not start, or started and then failed) is retried on the backoff for up to 60 s (`unresumableMs`), then failed with one notice to the sender; the cloud poller's turn ends and endpoint updates do not try it sooner. At start the daemon delivers anything still queued from before.
- **Tells the sender.** A recipient that no session has as an id or name is an error (404, with the registered names), because a message stored under a typo would sit in a queue nobody reads; pass `hold: true` to queue it for a session that has not registered yet, and it moves to the session that registers under that name or id (a held message to a recipient that never registers expires after 7 days and its sender is told). A `POST /v1/messages` accepts `notify`, a list from `delivered`, `failed`, `reply`, `turn_end`, `completed`, `waiting_input` (default `delivered`, `failed`, `reply`, `turn_end`; none for replies and for the daemon's own notices). Delivery and failure notices are messages to the sender; `turn_end`, `completed` and `waiting_input` create a subscription (12 hours, checked when an event arrives) that fires when a provider hook reports the event. A reply reaches the sender as the ordinary message it is. A turn that only notices caused (nothing from a peer or a person was delivered since the session's last turn) does not notify the senders of those notices in turn (a system message with no recorded source holds nobody back), which is what stops two sessions that watch each other from echoing forever; a turn a peer's message or a person caused does. The suppression is only of the echo: the turn does not notify the session whose notice caused it, but anyone else watching it (an orchestrator above it in a chain) is still told. As a safety net one subscription produces at most 10 `turn_end` notices a minute; `waiting_input`, `failed` and `completed` notices are never dropped.
- **Stays bounded.** Delivered, acked and failed messages are deleted after 14 days, or beyond the newest 20000; expired subscriptions are deleted. This runs at start and after every 200 messages, not on a timer.
- **Serves the event bus on its own port.** `/v1/wait`, `/v1/recent`, the server-sent events at `/v1/events` and the websocket on the same path carry the bus's events, so a second port is not needed. The hub's standalone bus on 8787 is still started; with the switch on, a hub-spawned agent's turn end is also posted to the daemon, so it reaches `/v1/wait` and the subscriptions there. The embedded bus has no interval timer: persisted wake targets are retried once at start and then by one backoff timer (2 s, doubling to 5 min) that is armed only while a wake is queued.
- **Does not keep ghosts.** A session a hub holds goes with that hub: if the hub process (`hub_pid`, plus the start-time identity read at registration) is gone, the session is marked stopped, subscribers to its `failed` event are told, and the next message resumes it if its provider can or fails loudly to the sender. Messages already queued to it are tried again at once the same way, so replies relayed to a hub that was killed before reading them are failed (one notice to each sender, which never resumes the sender) instead of staying queued. Checked when a hub registers, at daemon start, on a send, on a status probe, and every 30 s (`hubSweepMs`; this timed check only asks whether the hub's pid is alive). A hub running inside an agent registers with `via_hub` and never replaces its agent's channel, status or `hub_pid` (so an orchestrator agent is still woken by its workers' notices).
- **Reads provider channels from `src/channels/index.ts`.** The daemon loads `export const channels: ProviderChannels[]` from there (`src/delivery/channels.ts`, `src/wake.ts` defines the interface). A provider declares ops (`start`, `wake`, `deliver`, `steer`, `interrupt`, `resume`, `cloud_push`, `stop`, `notify`), each supported with a mechanism or unsupported with a fallback that is honoured when that op is legal for the recipient's state. Resume and start return the session's pid and channel, which the engine records. Each op gets an `AbortSignal` (`request.signal`) and runs under a timeout (60 s by default, `opTimeoutMs`, or the op's own `timeoutMs`); on timeout or daemon stop the signal aborts and the recipient's queue is released. `resume` and `start` get a longer default (180 s, `resumeTimeoutMs`) for a cold start, and a resume that completes after its timeout still has its pid and handle recorded; the resume claim is held until that op ends, so a slow resume is never followed by a second one. A status the engine writes after an op (`running` after a wake or resume) is dropped if a hook event was recorded while the op ran. A provider's listing (`list()` for every session in one call, or `status()` for one) is cached for a second and cleared by any event, so one `claude agents --json` serves a whole drain. Without that file the daemon has only its built-in channels and the inbox.

New routes (all need the bearer token; with the switch off they answer 404 with the reason):

| Route | Use |
|---|---|
| `POST /v1/messages` | As before, plus `mode` (`queue` or `steer`), `notify`, an address in `to_session_id`; the answer adds `rung`, `state`, `mode_used`, `duplicate`, `registered`. |
| `GET /v1/sessions/:id/status` | State, the evidence it was decided from, and why queued messages are waiting. `:id` may be an address. |
| `POST /v1/sessions/:id/drain` | The Stop-hook drain: queued messages in order, each with its envelope, marked `delivered` by `hook_inbox`. |
| `POST /v1/notify` | A hook or relay reports `turn_start`, `turn_end`, `waiting_input`, `completed` or `failed` for a session (by `session_id`, `provider_session_id` or `agent_id`). An unknown session is a 404 the hook can register and retry. For a `cloud` session, `completed` and `failed` end it (`cloud_finished`, `cloud_failed`, terminal) and other events leave it `cloud`. `acked_msg_ids` (optional list) confirms messages addressed to the reporting session. A body without `event` keeps the bus's old webhook meaning. |
| `POST /v1/subscriptions`, `GET`, `DELETE /v1/subscriptions/:id` | Ask to be told when a session ends a turn, completes, fails or waits for input. |
| `GET /v1/resolve?address=` | Resolve an address; an unknown or ambiguous one answers with the candidates and the live names. |

An address is `session:<id>`, a session id, a `name` (case-insensitive) or `name@provider[:account]`. Names are unique among sessions that are not stopped: a second live session asking for a taken name is registered as `name-2` and the answer says so (`name_requested`). A name held by two live sessions never resolves by guess.

To try it without touching a running hub, use a sandbox:

```
AGENT_HUB_COMMS=1 AGENT_HUB_DAEMON_PORT=18786 AGENT_HUB_SESSIONS_DB=/tmp/sandbox/sessions.db \
  AGENT_HUB_DAEMON_TOKEN_FILE=/tmp/sandbox/daemon.token AGENT_HUB_STATE_DIR=/tmp/sandbox/runs \
  node dist/daemon-entry.js
```

#### Codex and Antigravity channels and hooks

**Status: built (work package 4), behind the same `AGENT_HUB_COMMS=1` switch.** `src/channels/index.ts` registers them with the daemon (`src/channels/codex.ts`, `src/channels/antigravity.ts`). Their hooks are not installed unless you ask: `node scripts/sync-cli-configs.mjs --hooks` shows what would change in your Codex and Antigravity config, and `--hooks --apply` writes it (with a backup of every file it changes). Every config is read and every hook file merged before the first write, so a malformed `hooks.json` (or any malformed config) stops the run with the file named and nothing written.

**Codex.** What each ladder step does, as measured with codex 0.165.0:

| Recipient | Channel |
|---|---|
| idle, loaded | the thread's app-server `turn/start`, which starts the turn at once. It needs the thread's app-server address and the app-server must show the thread loaded and idle; otherwise nothing is sent and the message goes to the inbox. A refused `turn/start` (thread not found) is not delivered, and is not retried through `codex queue`; a timeout or lost connection after it was sent is reported ambiguous, also without a second route, so no duplicate turn is started |
| running | `turn/steer` into the running turn (the text reaches the model inside that turn, which still ends once); else `codex queue`, which runs behind the turn, used only for a thread the app-server shows loaded and counted as delivered only once a new turn appears on the thread (up to 15 s), otherwise reported ambiguous. `codex queue` takes the message only as `--message <text>`, so a message too long for the command line (32,767 characters on Windows) is not queued: it waits for the turn end (Stop hook) or a resume, which read it from stdin |
| stopped, or not loaded by any app-server | `codex exec resume <id> -` with the envelope on stdin, under the ladder's resume claim, with the flags of the agent's recorded permission mode (`--dangerously-bypass-approvals-and-sandbox` under `auto`, `-c sandbox_mode="read-only"` under `deny` or an allowlist) and, for a thread the hub started, its profile's agent-hub entries turned off; an `ask` agent is not resumed (see [Resume permissions](#resume-permissions)); the same thread id continues, and the resumed process's pid is recorded so the next message does not resume it again. A resume that shows no turn within the timeout is reported ambiguous and its process is killed, so nothing is left running unowned. The exec has no agent-hub tools, so the envelope tells it its final reply is sent back, and the last `agent_message` before `turn.completed` on its `--json` output is sent to the sender as a `reply`. A message sent while that exec is still running waits (the sender is told the thread is running a turn in a `codex exec resume` the hub started, not that it is a hand-started TUI) and is delivered by the next resume once the turn ends |
| not reachable by any of these | the inbox: the Stop hook hands queued messages to Codex as `decision: "block"`, which Codex runs as the next prompt |

`codex queue` has no `--resume` flag in 0.165.0 (the contract assumed one), and it exits 0 even when no app-server holds the thread (the message is then never run: no turn, no notification), so it is only used for a thread shown loaded, and a thread that is not loaded is resumed with `exec resume`, never with `queue`. Without an app-server address the channel cannot show a thread loaded and sends nothing. A thread's app-server address comes from the `app_server` field of its registered `channel_endpoint`, or, for a session whose hook registered no pid, from `AGENT_HUB_CODEX_APP_SERVER` (`ws://127.0.0.1:<port>`, the port of `codex app-server --listen`). A session with a registered pid and no address (a plain `codex` TUI) is judged by its pid, so an app-server set for another TUI that has not loaded its thread never gets it resumed beside the live process. Set `AGENT_HUB_CODEX_BIN` to point at a specific `codex`.

The installer sets `notify = ["node", ".../hooks/codex/notify.mjs"]` in `~/.codex/config.toml` (left alone if you already have a `notify`) and merges `SessionStart`, `Stop` and `PermissionRequest` entries into `~/.codex/hooks.json`, keeping your own hooks. Codex asks you to trust a new hook once. The `Stop` hook and `notify` report the same turn under one event id, so a subscriber is told once. The `Stop` hook acks the messages it hands over in parallel, and every daemon call shares an 11 s budget, inside the 15 s timeout of the installed hook. The hooks read the daemon from `AGENT_HUB_DAEMON_URL` (default `http://127.0.0.1:8786`) and the token from `AGENT_HUB_DAEMON_TOKEN` or `~/.agent-hub/daemon.token`, mark a session as human attended unless `AGENT_HUB_AGENT_ID` is set, and do nothing, silently, when the daemon is down or the contract is off.

**A Codex TUI you start by hand.** The hook registers a pid but no address, so there is nothing the channel can start a turn in. With codex 0.165.0 the TUI's hooks run inside Codex's **managed app-server daemon** (`codex app-server --listen unix:// --managed-daemon`, under `CODEX_HOME/packages/app-server-daemon`), so the pid the hook registers (the nearest Codex process among its ancestors) is that daemon's, not the TUI's. **Known limitation:** the daemon outlives the TUI, so a TUI that has been closed still reads as `uncertain` (pid running), and a sender keeps being told the message is delivered on its next turn; it stays queued until that thread runs again. The TUI process is not an ancestor of the hook, so the hook cannot name it; until Codex exposes it, close the thread's daemon (or let it exit) to make the session read as stopped. Whether that `unix://` listener accepts `turn/start` (which would make a plain TUI wakeable) is UNVERIFIED. So while the TUI is idle there is nothing to start a turn in, and an idle TUI never fires its Stop hook. The channel reports that as a capability gap instead of silence: the send answers on the `inbox` rung with `cannot wake an idle hand-started Codex TUI ... The message will be delivered on its next turn`, and the message stays queued (its Stop hook hands it over at the next turn end; nothing is dropped). To make a TUI wakeable, launch it attached to an app-server you start yourself:

```
# once, in a terminal that stays open. Pick a free port (the hub uses 8786 to 8788).
AGENT_HUB_CODEX_APP_SERVER=ws://127.0.0.1:8790 codex app-server --listen ws://127.0.0.1:8790
# then each TUI you start by hand
codex --remote ws://127.0.0.1:8790
```

The hooks run inside that app-server, so they register its address (from `AGENT_HUB_CODEX_APP_SERVER`) and the thread's rollout path, and the thread is then woken (`turn/start`), steered and queued like a hub-started one. Verified with the real TUI: a message sent over that socket woke the idle TUI, which displayed and answered it, and SessionStart, Stop and notify all fired. Codex may ask you to trust the hooks the first time (it did in the round 3 audit); approve once. A Codex agent the hub started (ACP) is never reported as a hand-started TUI, and neither is a session whose hook found an address.

**Messages whose delivery was ambiguous.** The daemon never resends one; it asks the provider whether the message arrived (`confirm`, on the provider's turn end and once at the deadline). For Codex the answer is yes when the thread's rollout holds the message's `msg_id` token: the path the SessionStart hook registered, else the rollout under `CODEX_HOME/sessions`, else the app-server's turn list. No evidence is `false`, not a verdict. For an Antigravity Remote Agent lane the answer is yes when the remote conversation (agy's remote-agent API) holds a user input whose header carries the `msg_id`. A local agy conversation has no `confirm` yet: where its turns can be read back has not been worked out, so an ambiguous message to one settles at the deadline as unconfirmed. The channels also stop their work (a spawned `codex exec`, a socket) when the engine's cancellation signal fires.

**Antigravity (`agy` 1.5.22, run live on 1.5.23).** `agy acp` advertises `session/load`, `resume`, `list` and `close` and no steering, so: a running or idle conversation open in the terminal has no live channel and its messages wait in the inbox for the `Stop` hook (`decision: "continue"`; the hook does not ack what it hands over until `AGENT_HUB_AGY_STOP_VERIFIED=1` is set after the live test shows agy honours that key, so a message agy ignored is delivered again when the lease runs out instead of being lost, and a newer message waits behind it); a stopped conversation is resumed with `agy --conversation <id> --input-format stream-json --output-format stream-json`, plus the flags of the agent's recorded permission mode (`--dangerously-skip-permissions` under `auto`, `--mode plan` under `deny` or an allowlist; an `ask` agent is not resumed) and, for a conversation the hub started, in its real home with `--settings` that adds a deny rule for every agent-hub entry of the home and workspace MCP files to the person's own settings (see [Resume permissions](#resume-permissions)); the resumed process gets the daemon's environment without its `AGENT_HUB_*` settings, as Claude's and Codex's resumes do, the envelope as one `{"event":"user","message":{"content":...}}` line on stdin, never on the command line, so a message over the Windows command-line limit (32,767 characters) still goes through (`--resume` is an alias of `--conversation`); while `agy` is not signed in, a message to a stopped conversation fails at once and is not retried, like Claude's "not signed in": the sender gets one notice that says "agy is not signed in (...); a person must run `agy acp --login` (Google sign-in in the terminal, then it exits), then send again". Before the resume the daemon runs `agy usage`; only an answer that asks for a sign-in counts as signed out. A check the hub refuses to run at all (`AGENT_HUB_AGY_BIN` is a `.cmd` or `.bat` that is not an npm shim) says "could not check the agy sign-in (...); nothing was started" and fails the message at once with one notice: the same binary is refused the same way every time, so retrying cannot help. The same holds for Codex ("codex exec resume <id> could not be started (...); nothing was started") and Claude ("claude could not be started (...); nothing was started"). A check that does not answer in 30 s, prints nothing or fails otherwise says the same "could not check the agy sign-in (...); nothing was started" and is retried inside the same 60 s bound (`unresumableMs`, from the message's first refused resume) as any other refused resume, then failed with one notice. The resumed run is not the hub's, so its envelope says to put the answer in the final reply, and the daemon reads that answer from the run's stream-json output (the `result` event's `response`, else the text of the last agent step) and sends it to the sender as a `reply` (`relay:<msg_id>`). A message that arrives while that run is still going waits: a live pid with no listing is not proof the conversation is loaded, so it is looked at again every 5 s (for up to 30 min) and resumes the conversation once the run has exited, one turn per message, in order. `agy` 1.5.23 is signed in on the machine this was built on, and resume with the relay runs live. Still UNVERIFIED: the Stop hook's exact input and output fields for a conversation open in agy's own terminal, because installing the hook needs the real `~/.gemini` profile; that test in `test/antigravity-channel.test.mjs` is still marked BLOCKED. Which `agy` runs: the provider launcher (`agy acp`) looks on PATH and, on Windows, falls back to the installer's own `%LOCALAPPDATA%\agy\bin\agy.exe` when PATH does not list it (a shell or service started before the install often lacks it). The delivery channel (resume, hooks) uses `AGENT_HUB_AGY_BIN` if set, else that installer file on Windows when it exists, else `agy` on PATH.

How it was tested: `test/codex-channel.test.mjs` drives the real `codex` binary (app-server, `queue`, `exec resume`, `notify`, hooks) in a sandbox `CODEX_HOME` against a local mock model (`test/fixtures/mock-responses.mjs`), so it proves the delivery mechanics and nothing about the real model. Real turns on the ChatGPT account were run in the round 3 audit (dispatch, wake, resume and the hand started TUI, with codex 0.165.0).


#### Claude channel and hooks (every account)

Everything here is off unless the daemon runs with `AGENT_HUB_COMMS=1`: the channel is only loaded then, and the hooks do nothing unless the daemon they reach answers `/v1/health` with `comms: true`.

**What it does for a Claude session** (work package 3 of `docs/design/comms-contract.md`):

| Recipient state | Mechanism |
|---|---|
| `idle`, `running`, `waiting_input` | The session's **inbox socket** (a named pipe on Windows, a Unix socket elsewhere), the one Claude Code exports as `CLAUDE_CODE_MESSAGING_SOCKET` with `CLAUDE_CODE_MESSAGING_TOKEN`. The daemon writes the auth line and one `{"type":"user","message":{"role":"user","content":"<envelope>"}}` line. An idle session starts a turn with it; a busy one reads it between tool calls. No polling. **The socket sends no receipt**, so a message is `delivered` only when its `msg_id` shows up in the session's own transcript (waited for up to 10 s); written but not seen is reported ambiguous, so the ladder parks it as `pending_confirmation` (it never resends it) and the detail says why (a changed wire format, a session that does not accept cross-session messages, a message held for approval). **A message is written to a socket once.** A retry of a message already written only looks at the transcript again (from where it ended before the write, or from its start if Claude Code compacted it meanwhile), so a message that is merely late is one delivery, not several. The channel answers the ladder's `confirm()` by looking for the `msg_id` in the transcript, so a late arrival settles the message as delivered at the recipient's next turn end or at the confirmation deadline, without a second write. One that never shows up is settled as `delivery unconfirmed` at the deadline and its sender is told; it is not written again. A write that failed outright (no socket, a refused version, a peer that errored) was never written, so it falls through to the inbox, and the Stop-hook drain hands it over once and skips it, acknowledging it, if the transcript shows it by then. If the transcript lost the message (rotated without it) there can be one extra copy, and the envelope's `msg_id` line tells the model to ignore it. A message over 32,000 characters is cut: the whole text is written to `~/.agent-hub/messages/<hash of the msg_id>.txt` (owner-only: directory 0700, file 0600 where the platform has modes) and the envelope says where. The file is removed when the Stop hook acks that message and anything older than seven days is removed whenever one is written. The socket is used only with Claude Code 2.1.234 up to any 2.1.x (the line format was checked on 2.1.335); an older or newer version, say 2.2.0, is refused into the Stop-hook fallback with the reason, until the range in `src/channels/claude-channel.ts` is moved after the live test passes. The refusal is also logged once, as a `WARNING` naming the version, on the daemon's stderr; `AGENT_HUB_CLAUDE_WIRE_MAX=2.2` widens the range to that major.minor without a release. |
| `stopped` | `claude --bg --resume <session id> "<envelope>"` in the session's own directory, under the account's `CLAUDE_CONFIG_DIR`: the same session id continues with its history. Only for a session the ladder proved stopped; if `claude` says the session was already running (it would have started a copy) the copy is stopped and the message is retried. A resumed session counts as live from the moment its process exists, whatever `claude agents --json` lists yet, so a second message cannot resume it again. If its process is never seen (it died at once) the session counts as live for 30 s, then is released as not loaded and the next message resumes it, instead of staying uncertain. A prompt over 8,000 characters goes to a file the same way as above. **A refused resume** is final when `claude` says the profile is not signed in or the session no longer exists: the message is failed at once and the sender is told why and what to do. **An untrusted folder** is not final (unlike a signed-out profile or a missing session, and unlike a refused binary): the hub runs its agents over ACP, which asks for no folder trust, so for an agent a hub dispatched and stopped (`agent_stop`) whose hub is still running, the message is held for `agent_resume` in that hub: the sender gets one notice, whatever it asked to be notified of (`... is held, not delivered yet ... delivered once when <agent> is brought back there with agent_resume`), `claude --bg --resume` is not run again, the hub is looked at every 30 s (`heldRecheckMs`), and `agent_resume` registers the agent again, which delivers the message once through the hub. If the hub exits first, or the session has no live hub on this machine, the refusal (`claude-2 does not trust <cwd>; open it once in claude-2 ... or dispatch the agent with a cwd claude-2 already trusts`) is retried inside the 60 s bound below, then failed with one notice. Any other failure is retried only inside the same 60 s bound (`unresumableMs`, counted from the message's first refused resume) as a session that cannot be resumed at all, then failed with a notice; either way the sender's later messages are not held behind it. **After a resume** the background session is stopped (`claude stop`) once the turn it was resumed for is over (or no longer watched) and `claude agents --json` lists it idle; a busy or waiting one (a message reached it over its socket, or it waits for a person) is looked at again every 30 s for up to 2 hours, then left running with a warning in the daemon's log (audit round 20, R20-6: left running, every resumed session kept its process and MCP servers). The next message resumes it again. While it runs, its inbox socket only reaches the hub through the SessionStart hook. An idle background session with no socket is given 15 s to register (no wait when the profile has no SessionStart hook), then is stopped (`claude stop`) and resumed with the next message; that message counts as delivered only when its `msg_id` shows up in the transcript (a copy already there is the delivery), otherwise it is ambiguous and `confirm()` decides. A busy or blocked session is never stopped. **MCP servers:** a resumed agent that a hub started gets only its uplink to the daemon that resumed it (`--strict-mcp-config --mcp-config <file>`, the file under the hub's home holding a fresh secret scoped to that session), not the MCP servers of the Claude profile, which may include another agent-hub. A session started by hand keeps its own servers. **Replies:** the envelope says *"Put your answer in your final reply in this turn; it is sent back to <sender> automatically, so do not also send it with a tool"* instead of naming `peer_send`, and the daemon reads the turn's final reply from the transcript (the `end_turn` assistant text before the turn's `turn_duration` entry, waited for up to 30 min) and sends it to the sender as a `reply` (msg_id `relay:<original msg_id>`, one hop deeper in the chain). The end of that turn also drains the session's queue again. |
| any, when the socket cannot be used | The inbox plus the session's Stop hook (below). A session in bypass-permissions mode with no human at it is not sent socket messages, because Claude Code would hold them for approval and drop them after five minutes. |

Status comes from `claude agents --json`, one call per account for every session at once (`status` busy, idle, waiting; a background session that is `blocked` on a human reads as waiting). A listed entry whose process is gone is ignored. The channel also declares `start` (`claude --bg`), `stop` (`claude stop`), `cloud_push` (`claude -p --cloud`, not yet run live) and `notify` (checks the profile's hooks are installed). `steer` is a `deliver` with mode steer: the socket splices into the running turn.

**Hooks** (`hooks/claude/`, plain Node, no build needed):

- `session-start.mjs` registers the session (id `cc-<claude session id>`, cwd, pid, socket, token, account from `CLAUDE_CONFIG_DIR`: `~/.claude` is `main`, `~/.claude-second` is `second`; whether a human attends it; its name from `claude agents --json`). Registering again after a resume updates the same row with the new socket.
- `stop.mjs` drains messages no live channel carried and returns them as `{"decision":"block","reason":"<envelope>"}` (then acks them); with nothing queued, or when `stop_hook_active` is set, it reports the turn end to `POST /v1/notify`, which notifies subscribers and sends anything waiting.
- `notification.mjs` reports `waiting_input` for a permission prompt or a question (an idle prompt is not a block).
- Sessions the hub runs are skipped: the hub sets `AGENT_HUB_OWNED_SESSION=1` on every adapter it spawns, the vendor's hooks inherit it, and the hub registers and reports those sessions itself. `CLAUDE_CODE_ENTRYPOINT` is not the test (a hand-started `claude -p` shows `sdk-cli` or `sdk-ts` and is registered). A hook never fails a session: errors are swallowed and it exits 0. Set `AGENT_HUB_HOOK_LOG=<file>` to see what a hook did.

**Install** (nothing is installed unless you ask, and every changed file is backed up first):

```
node scripts/sync-cli-configs.mjs --claude-hooks            # dry run: shows what would change in every profile
node scripts/sync-cli-configs.mjs --claude-hooks --apply
```

It finds `~/.claude`, every `CLAUDE_CONFIG_DIR` a provider in `~/.agent-hub/config.json` uses (`claude-2` is `~/.claude-second`) and any `~/.claude-*` directory, adds the three hooks to each `settings.json` (your own hooks are kept; a hook of ours with a stale path is replaced), and, as before, the hub's MCP entry to each profile's `.claude.json`. `--claude-profile <dir>` (repeatable) limits it to given profiles, `--daemon-url` and `--token-file` bake a non-default daemon into the hook commands, and `--home <dir>` points it at a sandbox home. Without `--claude-hooks` no hook is installed. Each hook is written in Claude's exec form: the node binary in `command` and the script and its arguments in `args`, so no shell parses it. Claude runs a hook command line in PowerShell when it cannot find Git Bash, and a command line that starts with a quoted path is a parse error there, so the hook never ran; the exec form runs the same under bash and PowerShell (checked live with Claude Code 2.1.335 both ways). The Codex and Antigravity hook commands start with a bare `node`, which bash, PowerShell and cmd all accept. The hub's hooks are recognised by a `--agent-hub-hook` argument in their command or `args`, and by the exact unmarked form an earlier version of the script wrote (this checkout's hook script path with at most `--url` and `--token-file`), which are replaced on install and removed on uninstall, so nobody ends up with duplicates; a hook of yours that merely mentions the same script path is never changed or removed. A profile whose `settings.json` or `.claude.json` is not valid JSON (comments count) is reported as `skipped_invalid_json` and left untouched while the others are done.

```
node scripts/sync-cli-configs.mjs --claude-hooks --uninstall                    # dry run
node scripts/sync-cli-configs.mjs --claude-hooks --uninstall --apply            # remove only the hub's hooks
node scripts/sync-cli-configs.mjs --claude-hooks --uninstall --restore-backup --apply   # put back the newest backup that predates them
```

Every changed file is backed up first; `--restore-backup` replaces `settings.json` wholesale with the newest backup that has none of the hub's hooks (so anything you edited after the install is reverted; the file it replaced is kept as a new backup) and refuses (`no_clean_backup`) when there is none.

**Waking a hub-run agent that is waiting for its own background task.** An agent run through the hub (ACP) that ends its turn saying it will continue when a background task finishes used to look dead: the adapter starts a turn on its own when the task stops, but the hub never recorded it or told the orchestrator, and an adapter that does not start one left it asleep. With `AGENT_HUB_COMMS=1` in the hub's environment (or `backgroundWake` in `StartOptions`), the hub advertises the adapter's `asyncTasks` capability, reads its `async_task_*` updates (the hub's SDK rejects them, so `src/background-wake.ts` rewrites them in order), records a turn the adapter starts by itself as a turn of the agent (`selfStarted: true`, so its end fires the orchestrator's turn-end wake like any other), and, if a task stops while the agent is idle and no turn follows within 3 s, prompts it with the result. A task counts once: a terminal state the adapter publishes again (it does, deliberately, to correct one) never wakes the agent a second time. Wake turns in a row are capped at 3 with no turn from an orchestrator between them (the hub's own re-prompts and the adapter's own turns both count; `backgroundWake: { maxChain }` changes it), so an agent that always starts more background work cannot loop; a capped wake is recorded as a `background_wake_capped` event. A wake the hub could not send (another hub holds the session) is tried again after 5 s, 15 s and 45 s, then dropped with a `background_wake_failed` event. Needs `claude-agent-acp` 0.114.0 or later. A task that stops while a turn is running is not woken: the adapter tells the model inside that turn. **Monitor:** the adapter reports a `Monitor` as a task of type `monitor` with a start and a stop, and does not report the individual events it emits. So a monitor that stops wakes the agent like any task (the prompt names it as a monitor), and an event that makes the adapter start a turn of its own is recorded like any such turn; an event that only queues for the model without starting a turn is not visible to the hub, and nothing wakes the agent for it. **With the switch off the wake does not run**: a hub-run agent that ends its turn awaiting its own background task is not woken. The hub still advertises the capability and tracks the tasks for every agent, so a turn that ends with one running carries `background_jobs_running` either way ([Background work left running at a turn end](#background-work-left-running-at-a-turn-end)), and a turn the adapter starts by itself is recorded.

**Testing it.** `npm test` runs the channel and hook tests (a stand-in `claude` and a stand-in inbox socket; nothing starts a session). The live tests start real background Claude sessions on a sandbox copy of the claude-2 profile and spend tokens, so they only run when asked:

```
AGENT_HUB_LIVE_CLAUDE=1 node --test --test-timeout=300000 test/claude-channel.live.test.mjs
```

They never touch the live hub, `~/.agent-hub`, ports 8786-8788 or any real settings: the profile is a temporary directory (named `.claude-second`) with the credentials copied in and no MCP servers, the hooks are installed into that copy only, and the daemon runs in the test process on a free port.

`AGENT_HUB_CLAUDE_BIN` (and `AGENT_HUB_CLAUDE_BIN_ARGS`, a JSON array) point the channel and the hooks at a different `claude` command; `AGENT_HUB_HOME` moves the directory the hooks read the daemon port and token from.

### Agents talking to each other

**Status: in progress, behind `AGENT_HUB_COMMS=1`.** Set it on the daemon and on the hub. With it unset `agent_notify` and `peer_send` are not registered, `agent_send(to)` is refused unless the daemon itself runs with the contract, and the hub registers its agents as before.

Tools:

| Tool | What it does |
|---|---|
| `agent_send(to, message)` | Message any registered agent by name or id, across providers. `to` is `name`, `name@provider`, `name@provider:account` or `session:<id>` (use `to` instead of `agent_id`). Returns `msg_id`, who it resolved to, whether it was delivered now, and how (`rung`, `state`, `mode_used`). Not delivered yet means stored and delivered by the next event, never by polling. |
| `agent_send(..., reply_to)` | Answers a message by its `msg_id`; the kind becomes `reply` and whoever waits on that message is woken. |
| `agent_send(..., notify_on)` | Which events of the recipient come back to you as messages: `turn_end`, `done`, `failure`. Default `failure` only: the reply comes back as a message, and a `turn_end` watch between two peers makes each one's turn wake the other. `turn_end` and `done` are opt-in; an orchestrator watches its workers with `agent_notify`. The daemon's own default also sends a "delivered" notice; the tool leaves it out, because to an agent every notice costs a turn. `[]` asks for none. |
| `agent_notify(agent, events)` | Subscribe this session to another agent's `turn_end`, `waiting_for_input`, `done` or `failed`. `done` means it finished its task: a turn ended normally and it is idle (not failed, not waiting for input), or it was stopped on purpose. Default `turn_end` and `done`, 12 hours; `ttl_s` up to 7 days. `action: "list"` and `"cancel"` (with `subscription_id`) manage them. |
| `peer_send(to, message)` | The uplink's version of `agent_send(to)`, for an agent that has only the uplink (every dispatched agent) or a session registered by a hook. Needs `AGENT_HUB_SELF_SESSION_ID` and the daemon address in its environment; the hub sets them for agents it spawns. |
| `parent_inbox` | Reads everything addressed to the session, including peers' messages and notices. |

Which tool for which job: `agent_send` to tell or ask an agent something; `agent_notify` to be told what an agent does without sending it anything; `agent_wake` to push finished turns of hub agents into something outside the hub (OpenCode, a URL); `agent_events` for the websocket a session with no inbound channel listens on.

How a message gets to an agent the hub started: the hub serves a loopback HTTP inbox (random port, bearer token) and registers each agent it spawns with the daemon as a `webhook` session pointing at it, with status `idle`. The daemon's ladder posts the message there. An idle agent gets a new turn started with the envelope (a wake). A running agent is answered with a 409, so the message stays queued in the daemon and its own turn end, which the hub reports with `turn_start` and `turn_end`, is the event that delivers it. The hub does not hold such messages itself, because the daemon decides from the delivery which turn a notice caused. The same `msg_id` arriving twice starts one turn. When the hub exits it marks its agents `stopped`, and a message to one is no longer posted to a closed inbox. Instead the agent's own vendor resumes it: `claude --bg --resume` for a Claude account, `codex exec resume` for Codex, `agy --conversation <id>` (the message on stdin) for Antigravity. The resumed process is not the hub's (a resumed Claude agent has only its uplink), so its envelope tells it to put the answer in its final reply, and the daemon sends that reply back to the sender as a `reply` (`relay:<msg_id>`). An agent whose vendor cannot resume it is reported unreachable after a bounded wait. A notice (a failure notice, a receipt, an event) never resumes or wakes a stopped session, because each resume is a real model turn with nobody watching: the notice stays queued until the session runs again for a real message, or it ages out with the retention bounds. So when a hub exits with replies still waiting in its inbox, its workers are not started again just to be told those replies went nowhere.

Notices to the sender. `agent_send` and `peer_send` ask for failure notices only by default; `turn_end` and `done` are opt in, through `notify_on` or `agent_notify`. `done` is a turn that ended normally with the agent idle, or a stop. `parent_message` also asks for failure notices only, so a "delivered" receipt does not wake the agent for another turn, and with `wait_for_reply` the reply is handed to the waiting call and marked delivered, so it is not delivered again as a new turn. A name lookup (`to`) whose connection to the daemon failed is tried again twice, after 100 ms and 300 ms; an answer from the daemon or a timeout is not retried. A hub agent on the main Claude account is read through the hub's own channel while its hub holds it, not through `claude agents --json`, so waking it is as fast as waking any other hub agent.

Loops are limited, not made impossible. Four limits, all in the daemon:

- **Notice guard.** A session records whether what was delivered to it since its last turn was only notices or included a peer's message. A turn caused only by notices produces no notices when it ends (the daemon's answer to the turn-end report says `suppressed`). A turn a peer or a person caused does.
- **Hop limit.** Every message or notice caused by a notice or a reply carries a chain id, the originating session and a hop count in its metadata (the daemon writes them; a client's are dropped). What a session sends is one hop deeper than the deepest message or event notice delivered to it, from the delivery until a grace (60 s, `CHAIN_GRACE_MS`) after its turn end report, or 15 minutes if it never reports one; a send after the grace starts a new chain. Delivery receipts ("delivered", "failed" for a send) carry no chain, so they never deepen the sender's own chain. The message that would be hop `AGENT_HUB_MAX_CHAIN_HOPS` (default 8; 0 or less keeps the default) is not stored or delivered: the sender gets a 429 with an error that says the chain was stopped, and the session that started the chain gets one blocker message (`chainlimit:<chain id>`) saying so. A notice that would pass the limit is dropped the same way. A chain is also stopped for good when it holds `AGENT_HUB_MAX_CHAIN_MESSAGES` (default 24) messages and notices, counted over all its branches. One event's notices to all its watchers are one chain, whose originator is the session whose turn it was. A conversation of a handful of messages is never blocked, and `reply_to` does not reset the chain. A turn nobody's message caused starts a new chain at hop 0. A session that never reports its turns (the hub's own orchestrator row) has no turn end to shed a chain, so a stopped chain stops being its cause 2 minutes (`CHAIN_RELEASE_MS`) after both the stop and the last delivery on that chain; an immediate retry is still refused, and since nothing on a stopped chain is delivered, no peer's reaction can renew it. A delivery on another chain replaces a stopped chain as the session's cause even when it is shallower.
- **Pair rate.** At most `AGENT_HUB_PAIR_RATE_MAX` (default 6) real messages a minute, `AGENT_HUB_PAIR_RATE_HOURLY` (default 60) an hour and `AGENT_HUB_PAIR_RATE_DAILY` (default 200) a day from one session to one other; the rest are refused with a 429. A session registered by another session's credential counts as that session, for the pair rate and for the chain (it continues its parent's chain), so children do not multiply either. A chain ends only if the replies come within the 60 s grace; a slower loop is held by the hourly and daily caps, and the first time the daily cap is hit both sides get one notice.
- **Notice rate.** One subscription produces at most 10 notices a minute. A notice held back by this is not dropped silently: the subscriber gets one notice per minute saying that more are being held back.

The loops found in review now stop. Two, three and five agents that each watch all the others and answer every delivery with a message to each of the others, which ran to 60, 120 and 300 messages at a cap of 12 hops, end at the chain's budget of 24 messages (plus the one notice that tells its starter), flat afterwards. Two agents that answer 6.5 s after each of their turns, which used to continue for ever, stop at the hop limit too, because the chain now outlives a turn by 60 s. A loop slower than that grace is bounded only by the pair rate, 60 messages an hour per pair.

Credentials. With the contract on, the daemon token (`~/.agent-hub/daemon.token`) is the admin credential and stays with the hub process, the hooks and `doctor`. A session registers with a `secret` of 16 characters or more (the hub generates one for itself and for every agent it spawns; the daemon keeps only a hash). That secret is the only thing the agent's uplink and the `session_inbox` websocket carry. It may send as its own session, read and ack its own messages, wait on replies to its own messages, update, drain and subscribe as itself, report its own events, register itself or a child of itself, and listen on its own websocket. Anything else answers 403, and `GET /v1/sessions` and the bus firehose need the daemon token. A session credential cannot send system messages. Channel credentials (`channel_endpoint.token` and similar) are stored for delivery but never returned by `/v1/sessions`, a get, a resolve, the tree or a broadcast. A session credential may set a channel URL only to an origin that a live session was registered with by an admin (the hub's own inbox; the trust ends when that session stops, so a port reused later is not reachable) or one listed in `AGENT_HUB_WEBHOOK_ALLOW` (comma separated origins or hosts), because the daemon posts to that URL; any other is a 403. The daemon never follows a redirect from a webhook or OpenCode channel: a 3xx is a failed delivery and the message waits. Message ids that start with `notice:`, `evt:`, `chainlimit:`, `suppressed:`, `wait-summary:`, `paircap:` or `sys:` are the daemon's own and are refused (400) from clients, so a client cannot occupy the id of a notice the daemon has yet to write; an id already used for a different message is a 409 that says to choose another. A name stays with the session that held it: a session credential cannot register or rename to the name of a stopped session (409) until an admin releases it with `PATCH /v1/sessions/:id` and `{"name": null}`; the same session, and the daemon token (the hub starting a new agent of that name), may reuse it. The nested hub of an `orchestration: true` agent receives the daemon token, because it starts agents of its own; the `session_inbox` websocket URL that `agent_events` returns contains this session's own secret, which therefore lands in that session's transcript. A session registered without a secret can still be driven by the daemon token, which is how hooks register sessions today. Everything on this machine still runs as one user; this stops one agent acting as another, it does not defend against code that can read the token file.

A send returns once the message is stored. `POST /v1/messages` takes `wait_ms`: the daemon answers when delivery finishes or after that long, whichever is first (the hub's tools use 1000 ms; without it the answer waits for delivery, as before). `msg_id` is the idempotency key: the hub's tools make one per send, retry a timeout once with the same id, and report an unanswered send as "unknown, msg_id X", which is safe to send again. The client's timeouts are 30 s for a request and 10 s for the health check, sized for a loaded machine, and a daemon that answered once is not probed again for a minute. Several `waiting_input` events in one turn make one notice and then one summary with the count when the turn ends. `reply_to` must name an existing message that was sent to the replier, otherwise the send is refused (400 or 403). A hub agent's idle death is reported as `failed`, an `agent_stop` as `completed`, a parked permission request as `waiting_input`, and an uplink `parent_message(wait_for_reply)` (status `awaiting_reply`) as `waiting_input`; a subscription survives a daemon restart (it lives in the database) and lapses at its expiry.

The sender of a message is the session making the call: the hub's own session for `agent_send`, or `AGENT_HUB_SELF_SESSION_ID` for the uplink. The hub's own session has no live channel of its own, so replies and notices addressed to it wait in its inbox (`session_inbox`) and are pushed on the websocket that `agent_events` returns as `session_inbox`. A session whose CLI registers a real channel through its hook is woken directly: Claude's inbox socket, a Codex TUI started with `--remote` (a plain one waits for its next turn), and Antigravity's Stop hook. See [Codex and Antigravity channels and hooks](#codex-and-antigravity-channels-and-hooks) and [Claude channel and hooks](#claude-channel-and-hooks-both-accounts).

Not built yet: `wait` and `output_schema` on a send by name; steering a running agent by name (a message to a running agent is queued behind its turn, and `mode_used` says so); `agent_status` reporting which delivery operations a provider supports (steering, resume, reply relay); the adapter's own ACP capabilities are reported by `agent_models`.

#### Resume permissions

A resumed process runs headless: no ACP client is there to answer its permission requests, so the vendor answers them itself, and by default it denies them (agy, Codex `exec`) or waits for a person who never comes (a `claude --bg` session). So the hub records on each agent's session row how it answered that agent's requests (`channel_endpoint.hub_permission_mode`, and the dispatch's `tools` allowlist as `hub_tools` with `hub_tools_enforcement`), and the resume passes the vendor's own flags for the same answers. Only the daemon's admin token can write these fields; a write with a session's own credential keeps what the hub recorded. The admin token is the hub's, and the hub also hands it to the nested hub of an `orchestration: true` agent and to the Claude hooks, so code that runs with either can write them. A child row a session credential registers is recorded as `deny` (`hub_posture_source: "session_child"`), and a session credential cannot register or repoint a row onto a provider conversation another row already holds (403), so an agent cannot make a second row on its own conversation to resume it outside its posture (audit round 19, R19-4). A `chat_mode` dispatch is recorded as `hub_chat_mode: true` and resumes restricted even when its `permission_mode` was `auto`.

| Dispatched with | agy `--conversation` | `codex exec resume` | `claude --bg --resume` |
|---|---|---|---|
| `auto`, no allowlist | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--permission-mode auto` |
| `auto` with a `tools` allowlist | `--mode plan` | `-c sandbox_mode="read-only"` | `--permission-mode dontAsk` |
| `deny` | `--mode plan` | `-c sandbox_mode="read-only"` | `--permission-mode dontAsk` |
| `auto` with `chat_mode` | `--mode plan` | `-c sandbox_mode="read-only"` | `--permission-mode dontAsk` |
| `ask` | not resumed | not resumed | not resumed |
| nothing recorded on a row the hub created (`acp-<vendor>`, an agent registered before the hub recorded it), or a child a session credential registered | `--mode plan`, and the sender is told | `-c sandbox_mode="read-only"`, and the sender is told | `--permission-mode dontAsk`, and the sender is told |
| a session a person started by hand | no flag | no flag | no flag |

The agy and Codex resume of an agent the hub started also runs without the profile's agent-hub, in every row of this table (see the profile section above), as its live worker ran: under `auto` its calls would be approved. For agy that covers the workspace's `.agents/mcp_config.json` too, live and resumed (the live worker's calls to it are refused by the hub, audit round 20, R20-1). Limits: the entry's process still starts (the hub's own entry exits at once under the resume's marker; a wrapper or another program does not), and Codex project `.codex/config.toml` files are not read, so an agent-hub entry in a trusted project's file reaches a Codex worker.

A resumed vendor process (`claude --bg`, `codex exec resume`, `agy --conversation`) gets the daemon's environment without any `AGENT_HUB_*` variable (audit round 20, R20-3). `claude --bg` starts Claude's background daemon when none runs for the profile, and that daemon hosts every later `--bg` session of the profile, the person's own included; with the hub's variables it would start their agent-hub against this daemon's port, token and database, or a test hub's long gone. What the session needs from the hub is passed explicitly: its uplink in `--mcp-config`, agy's no-hub marker.

Why: the vendors' approve-everything flags cannot filter by the hub's tool kinds, so an allowlisted agent never gets one. agy's default headless mode refuses MCP calls but writes workspace files without asking (seen live on 1.5.25), while the live hub refused those edits, so a `deny` or allowlisted agy is resumed in plan mode, which refused the same write. An allowlisted Codex worker ran in Codex's `read-only` mode live, so its resume is pinned to the read-only sandbox whatever `config.toml` says; a `deny` resume is pinned the same way, so a `config.toml` with `danger-full-access` cannot run its commands unsandboxed. Any explicit `tools` list counts as an allowlist, even one naming every kind; only no list means unrestricted. agy does not fail on a `--mode` it cannot use for an account: it warns ("--mode … is not available for this account; continuing in the default mode") and runs in its default mode, so a plan-mode resume is killed on that warning, and the sender is told once its process has exited and its output is read to the end: that it reported no tool step (a step started just before the kill would not be reported, so check the workspace before sending again), or which tool steps it reported, so that part of the turn may have run (audit round 20, R20-5). The notice never says that nothing ran. Claude's `bypassPermissions` would match `auto` more closely, but `claude --bg` refuses it until a person accepts its disclaimer interactively, and the hub never accepts one; Claude's `auto` mode approves without asking, while its own classifier can still refuse a risky action. If Claude refuses `auto` for an account and starts no session, the session is resumed again with Claude's default and the sender is told; if it warns and starts the session anyway, that session keeps whatever mode Claude chose, and the sender is told that too. If it refuses or ignores `dontAsk` (a `deny` or allowlisted agent), the agent is not resumed, because Claude's default is the profile's `defaultMode` (which may be `acceptEdits`); a session Claude started anyway is stopped, and the sender gets one notice. agy's `--mode auto` is not used: agy refused it for a personal account.

An `ask` agent's requests are parked for `agent_permission`, and no headless resume can park them. While the hub that dispatched it is still running, the message is held for `agent_resume` there (one notice to the sender, nothing started); otherwise it fails once with a notice.

What reaches the sender: a non-empty final answer is relayed as a `reply` (`relay:<msg_id>`). When the turn ended with an empty answer, the hub did not see it end (no transcript, or the process exited without a result), or the vendor denied something in it, the sender also gets one notice (`notice:<msg_id>:resumed_turn`) that says which, quotes the vendor's denial text, and is passed through secret redaction first. The same notice goes with an answered turn when the resume itself has something to report: Claude ran in another mode than the one asked for, or the agent had no recorded posture, or was registered by another agent's session credential (the daemon records such a child as `deny`), and was resumed in the most restrictive one. A Claude turn whose end the hub did not see within 30 minutes of watching its transcript is reported as not seen to end. The vendor's text is redacted before it is cut to length, so a cut inside a token cannot leave the rest of it readable. For Claude only Claude Code's own refusal wording counts as a denial ("Permission to use <tool> has been denied" or "was denied", "Permission for this action has been denied" or "was denied", the same for "this tool use", "The user doesn't want to proceed with this tool use"), not a tool's output such as an OS "Permission denied".

A resumed turn whose answer the daemon is waiting for is recorded in the sessions database (`resumed_turns`, with the daemon run that started it) until the answer or the notice is sent. If the daemon dies or stops first, the next daemon to start on that database (only for the rows of earlier runs: a turn it resumed itself before its start-up sweep ended is still its own) sends the sender one notice (`notice:<msg_id>:resumed_turn`) that the answer was lost, whether the process still seemed to run, and to read the agent's transcript before sending again (audit round 19, R19-3).

### Cloud sessions (summon)

**Status: in progress, off by default.** Remote access is on only when `remoteMcp.enabled` is set in the config file or the daemon runs with `AGENT_HUB_REMOTE=1`. With it off, a summon exits at once (code 3) and says how to turn it on.

```
node dist/cloud/cli.js summon --provider claude|codex|antigravity --task <text> [--account main|second] [--cwd <checkout>]
                              [--env <environment id>] [--branch <b>] [--callback mcp|relay|none] [--project <name>] [--parent <session id>] [--dry-run]
node dist/cloud/cli.js doctor [--read-only]
```

`doctor --read-only` starts no CLI and writes no file, so its agy sign-in line reads UNVERIFIED; the install prompt runs it that way. A summoned lane can call back into the hub through a narrow, token guarded MCP endpoint (`/mcp`), and GitHub pull request events reach the lane's parent on a signed webhook path. Each provider has a precondition, checked before anything starts:

| Provider | Precondition | When it is missing |
|---|---|---|
| Claude (either account) | The account trusts the folder by Claude's own rule: the folder itself, a folder above it (inside a git checkout only up to the checkout's root, so a trusted folder above a repository does not cover it), or the main checkout's root of the repository or worktree it is in. A sibling folder never counts. Keys are compared as Claude compares them: forward slashes, case exactly as written. | Fails in under a second with the exact commands to run once: `cd` to the folder, set `CLAUDE_CONFIG_DIR` for a second account, run `claude`, choose "Yes, I trust this folder", then `/exit`. |
| Codex Cloud | An environment id, created at https://chatgpt.com/codex/settings/environments and set as `cloud.codex.environment_id` in the config file, as `AGENT_HUB_CODEX_CLOUD_ENV`, or with `--env`. | Fails at once, says where to set it, and starts nothing. |
| Antigravity Remote Agents | `agy` is signed in. The summon runs `agy --remote-agent -i` under a pseudo terminal, because agy rejects `--print` with `--remote-agent`. | Fails with "agy is not signed in (...): a person must run `agy acp --login` ..., then summon again" before anything starts. The check is `agy usage`, which lists quotas when signed in and starts no session; it takes about 5 seconds. Only an answer that asks for a sign-in is "not signed in"; a check that does not answer, prints nothing, fails otherwise or cannot be run says "could not check the agy sign-in" (or "did not answer within 30 s") and also stops the summon. `doctor` runs the same check. Whether the account has Remote Agents cannot be read without starting one. |

For Antigravity the remote conversation id is read from agy's own log, which the summon points at a temporary file with `--log-file`: the start counts only when the log shows both `Created conversation <id> (backend=BACKEND_TYPE_REMOTE_...)` and `Sending user message to conversation <id>`; the screen is the fallback, and a conversation id on the screen counts even when the log shows the conversation created but not yet given the prompt (agy stopped between the two lines). The temporary log folder is removed afterwards; if Windows still holds it, it is left behind rather than failing the summon. This is because a first interactive run of agy (seen live on 3 Dec 2026, agy 1.5.23) shows a "Choose your color scheme" picker over the screen while the remote conversation is created and given the prompt behind it, so no id ever appears on the screen. The local agy is closed once its terminal has been quiet for 30 s (about 35 s in that run). Still not verified: what the remote agent replies, and whether it keeps running after the local terminal closes. agy has no command that stops or deletes a remote conversation (`agy conversations clean` covers local ones only). Nothing comes back to the hub from an Antigravity lane until the GitHub relay (webhook secret and tunnel) is set up.

#### Replies without a tunnel

A lane can only call the hub back if the hub has a public URL (the tunnel, `AGENT_HUB_PUBLIC_URL`). Without one:

| Provider | Reply path |
|---|---|
| Claude (either account) | **The cloud reply poller.** The daemon reads each lane with status `cloud` every 15 s (every 60 s once the lane has been quiet for more than an hour) from Claude's own session API, with the lane's account token (`<config dir>\.credentials.json`). A turn that ended since the last one it saw is delivered through `POST /v1/notify`, so the parent gets the usual notice with the reply as "Last message": a finished turn is `turn_end` (what `agent_notify` `done` watches), a turn that asks for input is `waiting_input`, a failed turn is `failed` (which ends the lane, `cloud_failed`). A finished turn does not end the lane: a Claude cloud session takes follow-ups (`agent_send` to the lane pushes them with `claude -p <msg> --cloud <id>`), and their replies arrive the same way. Each turn is delivered once: its end time is kept in the lane's `channel_endpoint.last_turn_ended_at`. Lanes that ended or were stopped are not read. On a 401 the token file is read again once (the CLI refreshes it) and the call retried; if that fails, or the API answers in a shape the hub does not know, the daemon logs one warning and the lane's `channel_endpoint.reply_path_note` says "reply path unavailable: ...". The poller also runs when a tunnel is configured; lanes the webhook path already ended are skipped. It runs only with remote access and `AGENT_HUB_COMMS=1` on; `AGENT_HUB_CLOUD_POLL=0` turns it off. **The API is undocumented** (it is what `claude --teleport` calls; the paths and field names are all in `src/cloud/claude-sessions-api.ts`) and may change without notice. |
| Antigravity Remote Agents | **The cloud reply poller, on Windows.** The agy CLI cannot read a remote conversation (`agy --remote-agent --conversation <id>` streams nothing for it, ACP `session/load` answers "Session not found"), so the same daemon poller reads it from agy's own remote-agent API at `aicode.googleapis.com` with agy's token from the Windows Credential Manager (`gemini:antigravity`, read into memory, never written or logged) and a User-Agent built from `agy --version`. The id agy logs is not the backend id: on its first read the poller lists the account's remote conversations created since the lane and takes the one whose first prompt carries `[agent-hub] lane=<id>`, then keeps it in `channel_endpoint.remote_conversation_id`. When the conversation is idle (status IDLE and `fullyIdle`), each planner response with text completed since the last one delivered becomes a `turn_end` notice to the parent with the reply as "Last message" (a response with no text, one that only ran tools, counts only when it is the latest). One agy turn can hold several such responses, so it can give several notices; a `done` watcher wakes on the first. The latest is `failed` if a step of the current turn errored (or the conversation reports an error and the turn did not end in a good reply), `waiting_input` if a step of the current turn waits. Each is delivered once, with the same `last_turn_ended_at` and `event_id` bookkeeping as Claude lanes. A follow-up (`agent_send` to the lane) goes in through the same API, `POST remote:sendUserCascadeMessage` (`src/cloud/agy-remote-send.ts`): the agy CLI cannot take it, because `--input-format stream-json` is refused with `--remote-agent` ("--remote-agent does not support --print yet") and `-i <message>` puts the message on the command line (32,767 characters on Windows). The message is in the request body, so length is no limit. It counts as delivered only once the conversation shows a new user input whose first line is the envelope header with its `msg_id`; a message already there (an earlier attempt that landed) is not sent again. An accepted send that does not show within 45 s, a 500, 502 or 504 (the backend may have taken it) that does not show, or a send whose answer was lost, is ambiguous and never resent; the channel's `confirm` reads the conversation at the lane's next turn end and at the deadline, and settles it as delivered if it is there. A 400, 404 or 403 (after rebuilding the User-Agent from `agy --version` once) fails the message at once with one FAILED notice. A 401 after `agy usage`, a 429 or 503, a conversation not found yet, reads before the send that fail or take more than 35 s, or the kill switch being on, is retried inside the ladder's bound, then failed with one notice. A conversation with more than 10 pages of steps cannot be sent to (the same cap as the poller). The agent's reply comes back through the poller as a `turn_end`. A reply typed in the Antigravity app or web UI into the same conversation would be read the same way (UNVERIFIED). On a 401 it runs `agy usage` once (that refreshes agy's token) and retries; a token still refused, a 403 (Google may have changed the User-Agent gate), a non-Windows machine (no token source), more than 10 pages of steps or an unknown answer shape gives one warning and `channel_endpoint.reply_path_note` "reply path unavailable: ...". Same intervals, same switches (remote access, `AGENT_HUB_COMMS=1`, `AGENT_HUB_CLOUD_POLL=0` turns it off). The summon asks the daemon the lane is registered with whether its poller reads agy lanes (`cloud_poll` on `/v1/health`); `doctor` judges from its own environment (Windows, remote access, `AGENT_HUB_COMMS=1`, `AGENT_HUB_CLOUD_POLL` not 0), not from the running daemon. When the poller does not read agy lanes, the summon result, the lane's `reply_path_note` and `doctor` say "reply path: none without a tunnel; the cloud reply poller that reads agy remote conversations is off (...)"; open the conversation in the Antigravity app or web UI to read it. **The API is undocumented** (reverse-engineered from the agy 1.5.23 binary and its traffic; every path and field name is in `src/cloud/agy-remote-api.ts`) and may change or be blocked without notice. |
| Codex Cloud | **The cloud reply poller, on every platform**, through the documented `codex` CLI (no token of the hub's own: the CLI's sign-in is used). Each pass runs `codex cloud list --json --limit 20` once for every Codex lane due ("Use `--json` for automation", [developer commands](https://learn.chatgpt.com/docs/developer-commands)), and `codex cloud status <task id>` for a task that is not among those 20 (it has no JSON form: the reader takes its `[READY] <title>` line and diff line). A Codex Cloud task runs once, so a `ready` or `applied` task is delivered as `completed` and an `error` task as `failed`, each once (`event_id` `cloud-poll:<lane>:codex:<task id>`), with "Codex Cloud task <status>: <title>", the diff summary and the task URL as "Last message". Either ends the lane (`cloud_finished`, `cloud_failed`), so it is not read again, after a daemon restart too. A `pending` task is read again every 15 s (60 s after an hour). A missing `codex` CLI, a list or status it cannot understand, or a signed-out CLI is reported once on the lane (`channel_endpoint.reply_path_note`, "reply path unavailable: ...") and read again every 60 s; the note goes when a read works. The GitHub relay still works beside it. The same switches as the other readers turn it off: `AGENT_HUB_CLOUD_POLL=0`, remote access off, or comms off. **Follow-ups:** `agent_send` to a Codex Cloud lane is declined at once with one notice to the sender ("Codex Cloud tasks do not accept follow-ups ... Summon a new Codex Cloud lane with this message instead"): the CLI can only start a task (`exec`), read it (`status`, `list`, `diff`) or apply its diff, and has no command that sends a message to an existing task. Untested against a live Codex Cloud task: no environment id was configured when this was written. |

The poller starts the programs it needs (`agy --version` for the User-Agent, `agy usage` to refresh agy's token, `codex cloud`) on a worker thread. On Windows `child_process.spawn` creates the process on the calling thread, and starting `agy.exe` held the daemon's event loop for 1.6 to 3.9 s in a CPU profile of the poller (audit round 20, item 7); with the worker the same run logged no block over 1 s. Blocks the daemon logs at the same moment as other processes on the machine are the machine's own load, not the daemon's.

#### What a cloud lane can call (design rules 10 and 11)

The remote endpoint (`/mcp`) offers a caller only the tools its token was granted (`tools` in its `remote_callers` row, `scripts/remote-caller.mjs add --tools ...`). Besides the five lane tools, three grants exist:

| Grant | Tools | What it does |
|---|---|---|
| `db_read` | `db_<tool>` for each read-only tool of mcp-db | Design rule 10. The daemon starts mcp-db on the user's machine over stdio, from `remoteMcp.db` in the config file (`command`, `args`, `env`, `cwd`) or else the `mcp-db` entry of the default Claude profile's `.claude.json` (`remoteMcp.db.server` names another entry). Only the tools in `DB_READ_TOOLS` (`src/remote/db-proxy.ts`: the list, describe and search tools, `query`, `query_postgres` and `query_cosmos`) are offered, and only when mcp-db does not mark them destructive; `remoteMcp.db.tools` can narrow the list, never widen it. Any other mcp-db tool, today's or a later one, does not exist for a cloud lane: it is not listed and a call to it is an unknown tool. Because mcp-db's SQL Server `query` lets an engine that allows mutations write, the hub also refuses there anything but one `SELECT` or `WITH ... SELECT` statement (no `INTO`, `EXEC`, DDL or a second statement). Each call needs the caller's own lane id and is in the audit log. mcp-db starts on the first call and lives as long as the daemon. |
| `routine_start` | `routine_start` | Design rule 11. Starts a Routine (a Claude Code cloud scheduled task) on the user's account: a new one from `name`, `prompt`, `repos` (default the lane's repository; each must be among the token's projects; `[]` for none) and an optional `cron` (without one it runs once now), or `routine_id` to run again one the hub started. A start is one create or one run now; a Routine's later scheduled fires are not counted. There is no daily cap unless `cloud.routines.daily_cap` is set in the config file (or `AGENT_HUB_ROUTINE_DAILY_CAP`; `0` or empty means no cap); the start past the cap is refused with "daily Routine cap reached: N of N Routine starts used today (the count resets at local midnight). Nothing was started." The environment is `cloud.routines.environment_id`, else `cloud.claude.environment_id`; the model `cloud.routines.model`, else `claude-sonnet-5-5`; the account `cloud.routines.account`, else `main`. A new Routine gets no claude.ai connectors (`clear_mcp_connections`). |
| `routine_list` | `routine_list` | The Routines the hub started (kept in `<state dir>/routines.json`), each read again from the API, with today's count and the cap. The account's other Routines are never shown. |

The Routine calls use the API Claude Code's own scheduled-task tool calls (`/v1/code/triggers`), which is undocumented and answers 404 without the header `anthropic-beta: ccr-triggers-2026-01-30` (checked live), with the account's sign-in read the way the cloud reply poller reads it (in memory, never logged). Its paths and fields are all in `src/cloud/routines.ts`. A token for the cloud manager might be `node scripts/remote-caller.mjs add manager --tools session_whoami,parent_message,parent_inbox,db_read,routine_start,routine_list --projects github.com/owner/repo --expires 90d`.


A `--dry-run` summon checks none of these preconditions (it registers and runs nothing, not even `agy usage`), so it exits 0 for a signed-out agy and its result says so; `doctor` runs the agy sign-in check. `doctor` lists what is missing: remote callers, `cloudflared`, the Codex environment, the Codex reply path (whether the daemon's poller reads Codex lanes, and that it has nothing to read until an environment id is set), the agy sign-in. The Cloudflare Tunnel that exposes the endpoint is not set up or tested yet; the operator steps are in [cloudflare-setup.md](cloudflare-setup.md).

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

An MCP server cannot spontaneously wake its client, so the wake-up has to travel over a channel
the orchestrator actually has. The two hosts differ, and it decides which mechanism you use:

| | Inbound channel? | Use |
|---|---|---|
| **OpenCode** | Yes — `opencode serve` exposes `POST /session/:id/prompt_async` | `agent_wake` — pushes into the session, no listener needed |
| **Claude Code** | No — its `settings.json` hooks fire on the session's own lifecycle (SessionStart, PreToolUse, Stop…), never on external events | `agent_events` + `Monitor` — the client listens outward |

### OpenCode: push into the session

Start `opencode serve`, find your session id (`GET /session`), and register it once:

```
agent_wake(action: "register", kind: "opencode",
           url: "http://127.0.0.1:4096", session_id: "ses_…")
```

Every completed turn is now POSTed into that session as a new message naming the agent, its stop
reason, a preview of the reply, and how to read the rest. Dispatch with `wait: false` and stop
polling.

`agent_wake(action: "list")` shows each registration and its **last delivery result** — a wrong URL
or a stale session id shows up there rather than failing silently. `action: "unregister"` stops it.

Registrations are saved to `<stateDir>/wake-targets.json` and survive a hub restart. That file is
shared by every hub started against the same state directory, and each of them re-reads it before
use, so one hub can no longer overwrite another's registrations.

A failed delivery is retried with exponential backoff (1s, 2s, 4s, 8s; the current
`RETRYING (attempt n/5 …)` line is what `last_delivery` shows meanwhile). A 4xx is not retried — the
request itself is wrong. A turn end is written to the target's on-disk queue *before* the first
attempt and removed only once it lands, so a hub that is killed mid-retry does not take the wake
with it: the next hub delivers it. `agent_wake(action: "list")` reports the backlog as `queued`.

When the OpenCode server stops answering, the hub looks for the port it restarted on (Linux: the
listening sockets of local `opencode` processes), adopts the one that holds the registered session,
and rewrites the saved URL. That also happens at hub startup, so a registration saved against a
port OpenCode has since abandoned is repaired before the next turn ends rather than after it has
already failed.
`only_agent_id` narrows a target to one agent, and `kind: "webhook"` POSTs the same payload
anywhere else.

### Claude Code: listen outward

The server runs a local event bus on `127.0.0.1:8787`; `agent_events` returns the addresses and the
exact invocations.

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

- writes `~/.agent-hub/runs/<agent_id>/turn-<n>.json` and `latest.json` (prompt, reply text, stop
  reason, error, usage, plus `run_id` and `structured` / `structured_error` when they apply)
- runs the `onTurnEnd` shell command with `AGENT_HUB_AGENT_ID`, `AGENT_HUB_STOP_REASON`,
  `AGENT_HUB_STATE`, `AGENT_HUB_TURN_INDEX`, `AGENT_HUB_MARKER_FILE` in the environment
- POSTs the same payload to `webhookUrl`

---

## The debate method

The tools don't produce good debates; the method does. Left to itself an orchestrator asks one
question, gets a survey of options, and reports it as a review — the exact failure mode this exists
to avoid. So the method has to live somewhere the orchestrator reads.

**Claude Code — a skill:**

```bash
mkdir -p ~/.claude/skills/debate
cp skills/debate/SKILL.md ~/.claude/skills/debate/SKILL.md
```

Restart Claude Code. Then `/debate`, or just ask for a second opinion — the skill's description
triggers on "debate", "argue this out", "get a second opinion", "check this with GPT". Skills load
on demand, so it costs nothing until it's used.

**OpenCode and others — `AGENTS.md`:** no skills, but `AGENTS.md` is loaded into context
automatically. Copy the *Using agent-hub* section of this repo's [`AGENTS.md`](../AGENTS.md) into your
own project's. It is always in context, so keep it short.

### What to put in AGENTS.md

Worth including — the things an orchestrator gets wrong without being told:

- **Set the stance once**, at agent creation. Re-asserting a persona every turn manufactures
  objections the model doesn't hold.
- **Cap every reply.** Uncapped replies turn a 2-second exchange into a 40-second essay.
- **Do your own work between calls** rather than relaying answers.
- **Agreement is a valid outcome** — don't keep a debate alive artificially.
- **Tools are off by default**; the partner can't see your repo, so paste the relevant lines.
- **The wake-up recipe for your host** (`agent_wake` for OpenCode, `agent_events` + `Monitor` for
  Claude Code) so long jobs don't get polled.
- **`agent_stop` when done** — each partner holds a live process.

Leave out — it's already in the tool descriptions the orchestrator can see, and duplicating it just
burns context that goes stale:

- Parameter lists and tool signatures
- The provider catalogue and model ids (`agent_models` returns them live)
- Authentication steps (a one-time human setup, not a per-session instruction)

**Never put debate output in it.** `AGENTS.md` and `CLAUDE.md` are *inputs*, read at the start of
every session. Appending transcripts or conclusions grows every future session's context with stale
argument. Debate output belongs in `agent_transcript`, in `~/.agent-hub/runs/`, or — if a decision
is worth keeping — in a decision doc you write deliberately.

---

## Configuration

`~/.agent-hub/config.json`, all fields optional:

```json
{
  "defaultProvider": "codex",
  "permissionMode": "auto",
  "eventsPort": 8787,
  "eventsToken": null,
  "updateCheck": true,
  "autoUpdate": false,
  "comms": false,
  "selfUpdate": true,
  "selfUpdateTimeoutMs": 20000,
  "maxEvents": 5000,
  "maxNestingDepth": 1,
  "structuredRetries": 1,
  "messageFileMaxBytes": 262144,
  "idleReapMs": 1800000,
  "cleanupIntervalMs": 21600000,
  "fileRetentionDays": 14,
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

`idleReapMs` (env `AGENT_HUB_IDLE_REAP_MS`, 0 turns the reaper off), `cleanupIntervalMs` (`AGENT_HUB_CLEANUP_INTERVAL_MS`,
0 runs the cleanup at daemon start only) and `fileRetentionDays` (`AGENT_HUB_FILE_RETENTION_DAYS`) are described in
[Idle agents and cleanup](#idle-agents-and-cleanup).

### Setup steps

Design rule 3: no gatekeeping by switches. The simple tools (`agent_dispatch`, `agent_wait`,
`agent_status`, `agent_stop`, `agent_ask`, `agent_send`, `agent_transcript`, `agent_models`) are always there. The
rest appear once their setup step is recorded in the config file, and a restart of your CLI reads the new tool list:

| Step | Command | Recorded as | Adds |
|---|---|---|---|
| comms | `node dist/setup.js comms` | `"comms": true` | `agent_notify`, `session_tree`, `session_list`, `session_inbox`, `child_reply`, `parent_message`; `agent_send` gains `to` and `reply_to`; the daemon runs the delivery ladder (stop a running daemon once so the next hub starts it with comms) |
| cloud | `node dist/setup.js cloud` | `"remoteMcp": { "enabled": true }`, and `"comms": true` | Cloud sessions: `summon`, the reply poller and the remote MCP endpoint's five tools for cloud lanes. The hub itself has no cloud-only tools |
| advanced | `node dist/setup.js advanced` | `"advancedTools": true` | `agent_types`, `agent_resume`, `agent_permission`, `agent_release_claim`, `agent_auth`, `agent_update`, `hub_version`, `agent_events`, `agent_wake`. `permission_mode: "ask"` needs it, since `agent_permission` answers the parked requests; without it a dispatch with `ask` is refused with the command to run |
| policy | `node dist/setup.js policy` (needs advanced first) | `"policy": { "enabled": true }` | No tool. Writes `policy.json` when absent, installs the PreToolUse policy hook in every Claude profile, Codex and agy, makes the daemon answer `POST /v1/hooks/decide`, and checks hub-started agents' tool calls against the policy. See [Tool-call policy](#tool-call-policy-setup-step-policy) |

`node dist/setup.js` alone lists each step as set up or not, with the command for the rest; `node dist/setup.js off
<step>` takes one back out (taking cloud out leaves comms). `agent_status` (no arguments) carries the same lines under
`setup`, the hub's MCP instructions name the steps not set up, and `node dist/cloud/cli.js doctor` lists them too. The
environment variables `AGENT_HUB_COMMS`, `AGENT_HUB_REMOTE`, `AGENT_HUB_ADVANCED` and `AGENT_HUB_POLICY` still work, as overrides of the
file: `1` turns a step on, and any other value, an empty one included, turns it off (`AGENT_HUB_REMOTE` keeps its own rule: `1` on, `0` off, anything else defers to the file). The installer sets no step up by itself: after its consent page, the install prompt asks
which steps you want and runs `setup.js` for them.

**Who can turn a step on (audit round 15, F2).** A worker the hub starts runs as you and can write the config file.
Two rules keep such an edit from widening the tools:

- **Nested hubs take their steps from the parent.** The orchestration server a worker gets (`orchestration: true`)
  is started with the parent hub's steps pinned in its environment (`AGENT_HUB_COMMS`, `AGENT_HUB_REMOTE`,
  `AGENT_HUB_ADVANCED`, each `1` or `0`, and `AGENT_HUB_TIERS_PINNED=1`). It does not read them from the file. The
  parent pins the steps it read when it started, so a later edit reaches no nested hub until the top hub restarts.
  A nested hub also keeps the nesting depth limit its parent passed (`maxNestingDepth` in the file is ignored there).
- **The top hub trusts only what `setup.js` recorded.** Each `setup.js` run writes a `setupStamp` beside the steps (the
  three values and a hash of them). A step that the file turns on without a matching stamp stays off. The hub writes a
  warning to its log, `agent_status` shows it under `setup.warning`, and the doctor lists it as `WARN setup`. Turning a
  step off by hand still works. Running `setup.js` for one step turns any unstamped step back off rather than
  stamping it.

**After upgrading.** A config written by hand, or by a `setup.js` older than this change, has no stamp, so the hub
starts with the simple tools only and warns. Run `node dist/setup.js accept` once to accept the steps the file turns
on now, or `setup.js <step>` for each step you want, then restart your CLI. `accept` takes the file as it is, so look
at the steps it lists: a worker may have edited the file before the upgrade.

What this does not stop: anything running as your user. The stamp is a hash, not a secret. A worker with a shell can
run `node dist/setup.js advanced` (or `accept`) itself, write a matching stamp, put `AGENT_HUB_ADVANCED=1` into the
hub's entry in your CLI's MCP config, or edit the hub's code. The rules cover only the three setup steps. Every other
key in the config file is still read from it, by the top hub and by nested hubs alike, and a worker can still change
them: `onTurnEnd` (a command the hub runs at each turn end), `providers` (the commands that start agents),
`permissionMode`, and `remote_callers` (who may use the remote endpoint once cloud is set up). So these rules stop a
careless or prompt-injected edit of the setup steps. They do not stop a determined process with your rights. Where that matters, run the worker in a sandbox that cannot write outside
its folder (in the audit, Codex's own sandbox blocked the write), or pin the top hub's steps with the env vars in its
MCP entry.

Self-update stays on by default (design rule 1).

**Hub memory and the 1M window (design rule 4).** Hub memory is not built yet. `"memory": true` in the config file or
`AGENT_HUB_MEMORY=1` turns it on ahead of time. With it on, the hub refuses to start an agent whose model has a context
window under 1M tokens, with the reason and the window it found. With it off, the hub warns once per provider and
model (`context_window_warning` on that agent's result, and the hub's log). A window comes from each CLI's own data:

- Claude: a model id with `[1m]` is 1M; a full model id is looked up in Anthropic's model table (all current models
  are 1M; `claude-haiku-4-5` is 200K). This holds on any provider that serves Claude models, agy included.
- Codex: `model_context_window` in `config.toml` when it is set for that model, else the model's `context_window` in
  Codex's `models_cache.json` (the same rule the installer uses for the 70% trigger).
- Anything else, and Claude Code aliases such as `opus` or `default`: UNKNOWN. An unknown window is warned about and
  never refused.

The model checked is the one named at dispatch or, when none is named, the one the adapter reports once the session
is open; a refused agent is stopped at once.

**Compaction (design rule 5).** The default is each CLI's own compaction: Claude Code, Codex and agy compact on their
own, and the installer sets the trigger to 70% for Claude and Codex. Hub memory is opt-in and, once it is built, takes
over for the agents the hub runs; the CLI's compaction stays available as the fallback.

`comms` (off until set up; the same setting the delivery daemon reads) also turns on the provider capability descriptors of
the [communication contract](design/comms-contract.md): one declaration per provider of what it can do
for start, cloud start, resume, wake, deliver, send, notify, status and stop, and what stands in for
what it cannot. A provider entry may carry its own `capabilities` block, so a new CLI that speaks ACP
needs no code. The descriptors exist and are tested; no tool reports them yet, so turning the switch
on changes nothing you can see until that lands.

Environment overrides: `AGENT_HUB_CONFIG`, `AGENT_HUB_STATE_DIR`, `AGENT_HUB_MIRROR_LOCK_MS` (how long a launch waits,
without blocking, for another hub building the same profile copy; default 15000), `AGENT_HUB_DEFAULT_PROVIDER`,
`AGENT_HUB_PERMISSION_MODE`, `AGENT_HUB_ON_TURN_END`, `AGENT_HUB_WEBHOOK_URL`,
`AGENT_HUB_MAX_EVENTS`, `AGENT_HUB_EVENTS_PORT`, `AGENT_HUB_EVENTS_TOKEN`, `AGENT_HUB_UPDATE_CHECK` (`0` disables),
`AGENT_HUB_AUTO_UPDATE` (`1` enables), `AGENT_HUB_COMMS` (`1` sets up comms, `0` takes it out, over the file),
`AGENT_HUB_REMOTE` (`1` sets up cloud, `0` takes it out), `AGENT_HUB_ADVANCED` (`1` sets up the advanced tools, `0` takes
them out), `AGENT_HUB_MEMORY` (`1` turns hub memory on; see [Setup steps](#setup-steps)),
`AGENT_HUB_SELF_UPDATE` (`0` disables, `1` overrides
`"selfUpdate": false`), `AGENT_HUB_SELF_UPDATE_TIMEOUT_MS`, `AGENT_HUB_MAX_NESTING_DEPTH` (`0` forbids sub-orchestrators
entirely), `AGENT_HUB_STRUCTURED_RETRIES` (correction turns for an `output_schema` reply that does
not match; default `1`), `AGENT_HUB_STOP_TIMEOUT_MS` (`stopTimeoutMs`: how long stopping an agent
waits for its adapter to close the session, then to exit, before killing its process tree;
default `500`. Windows skips the polite close and kills the tree straight away),
`AGENT_HUB_STALL_AFTER_MS` (`stallAfterMs`: how long a running turn may produce no adapter
output before `agent_status` and `agent_wait` add `stalled_since` / `quiet_for_s`; a hint only,
nothing is cancelled; default `120000`),
`AGENT_HUB_MESSAGE_FILE_MAX_BYTES` (`messageFileMaxBytes`: the largest `message_file` /
`prompt_file`; default `262144`). `agent_status` and `agent_wait` also carry `last_error`
(`kind`: `auth_required`, `rate_limited`, `turn_failed` or `adapter_failed`, read from the provider's error text) once a turn
or the adapter has failed. A stalled or failed agent's `agent_status` includes `adapter_stderr`, the adapter's recent
stderr with credentials masked (private-key blocks, authorization and cookie headers, `*_KEY`/`*_TOKEN`/`*_SECRET`
values, URL credentials, provider token formats, and long high-entropy strings next to key-like words);
`agent_wait` leaves it out unless called with `include_adapter_stderr: true`. `last_error` and the kept stderr are
cleared when a later turn succeeds. A turn that failed with a usage or rate limit leaves the agent `rate_limited`, not
`failed`: the adapter and session are fine, and its claim is released (see [Usage and rate limits](#usage-and-rate-limits)).
`AGENT_HUB_BACKGROUND_FOLLOW_UP` (`backgroundJobsFollowUp`, default off) and `AGENT_HUB_RATE_LIMIT_RETRY`
(`rateLimitRetry`, default off) are described in [Background work left running at a turn end](#background-work-left-running-at-a-turn-end)
and [Usage and rate limits](#usage-and-rate-limits); `1` turns each on, any other value off, and the variable wins over the file.

A failed turn's claim is released automatically only when it is provable the turn never ran: the adapter returned a
malformed-request error (-32600 / -32602) or an error whose `data.reason` it documents as pre-turn (today
`claude_subscription_not_supported`), and it had sent no session update or permission request for that turn. The error
message is never read for this, and silence is not proof: a turn can run for seconds without a notification, and a usage
limit or auth error can come from the middle of one. A usage or rate limit is released too, for a different reason: the
hub never resends that prompt, and the agent is kept `rate_limited` to be continued by a new message. Every other
failure, including an authentication error, leaves the claim `unknown`, so the next send is refused with `claim_pending`. That refusal names the likely
cause (a reading of the error text) and carries the exact call, `agent_release_claim({"agent_id": ..., "claim_id": ...})`,
to run once you have checked what the provider did.

Session daemon and archive settings (each also readable from `config.json` as `daemonPort`,
`sessionsDbPath`, `daemonTokenFile`, `clientCli`, `archiveDir`, `archiveOnStop`):

| Variable | Meaning |
|---|---|
| `AGENT_HUB_DAEMON_PORT` | Port of the session daemon this hub starts or joins. Default `8786`; `0` disables it. |
| `AGENT_HUB_DAEMON_HOST` | Bind address when the standalone daemon starts (`dist/daemon-entry.js`). Default `127.0.0.1`. |
| `AGENT_HUB_DAEMON_URL`, `AGENT_HUB_DAEMON_TOKEN` | Join an already-running daemon instead of starting one. Set by a parent hub for its sub-orchestrators. |
| `AGENT_HUB_DAEMON_TOKEN_FILE` | Where the daemon's bearer token lives. Default `~/.agent-hub/daemon.token`. |
| `AGENT_HUB_MAX_CHAIN_HOPS` | With the contract on: hops a chain of messages caused by notices or replies may take before it is stopped. Default 8. |
| `AGENT_HUB_MAX_CHAIN_MESSAGES` | With the contract on: messages and notices one chain may hold, over all its branches. Default 24. |
| `AGENT_HUB_PAIR_RATE_MAX`, `AGENT_HUB_PAIR_RATE_HOURLY`, `AGENT_HUB_PAIR_RATE_DAILY` | With the contract on: real messages per minute, per hour and per day from one session to one other. Defaults 6, 60 and 200. |
| `AGENT_HUB_WEBHOOK_ALLOW` | With the contract on: comma separated origins or hosts a session credential may point a channel URL at, besides the hub's own inbox. Default none. |
| `AGENT_HUB_SESSIONS_DB` | SQLite file for the registry. Default `~/.agent-hub/sessions.db`. |
| `AGENT_HUB_COMMS` | Overrides the comms setup step (`"comms": true`, see [Setup steps](#setup-steps)): `1` on, any other value off. With comms on the daemon starts with the communication contract: delivery ladder, liveness, idempotent and ordered delivery, sender notices, and the event bus on the daemon's port. Off by default. Read by the daemon process (`dist/daemon-entry.js`), so set it where the daemon is started. The hub reads it too: with it on, the hub serves an inbox for the agents it holds and registers `agent_notify`; agents it spawns get it in their environment. See [Delivery daemon](#delivery-daemon-communication-contract-off-by-default) and [Agents talking to each other](#agents-talking-to-each-other). In the hub's own environment it also turns on the wake of a hub-run agent whose background task finished while it was idle ([Claude channel and hooks](#claude-channel-and-hooks-both-accounts)). |
| `AGENT_HUB_CLAUDE_BIN`, `AGENT_HUB_CLAUDE_BIN_ARGS` | The `claude` command the Claude channel and the Claude hooks run (default `claude`), and a JSON array of arguments placed before theirs. For tests. |
| `AGENT_HUB_HOME` | Where the Claude hooks look for `config.json` (the daemon port) and `daemon.token` (default `~/.agent-hub`). `AGENT_HUB_DAEMON_URL`, `AGENT_HUB_DAEMON_TOKEN` and `AGENT_HUB_DAEMON_TOKEN_FILE` override them. |
| `AGENT_HUB_HOOK_LOG` | A file the Claude hooks append one line per step to, for finding out why a hook did nothing. Off unless set. |
| `AGENT_HUB_CLAUDE_WIRE_MAX` | A `major.minor` (for example `2.2`) up to which the Claude inbox socket is used. The default is `2.1`, the line format that was checked; a newer Claude Code is refused into the Stop-hook fallback with a warning. Widen it only after `test/claude-channel.live.test.mjs` passes on that version. |
| `AGENT_HUB_SPILL_DIR` | Where the full text of a message too long for the socket is written (default `<AGENT_HUB_HOME or ~/.agent-hub>/messages`). The channel and the Stop hook must agree on it. |
| `AGENT_HUB_LIVE_CLAUDE` | `1` runs `test/claude-channel.live.test.mjs`, which starts real background Claude sessions on a sandbox copy of the claude-2 profile and spends tokens. |
| `AGENT_HUB_CLIENT_CLI` | Which CLI this hub serves (`claude-code`, `codex`, `antigravity`, `cursor`, `opencode`). |
| `AGENT_HUB_SELF_SESSION_ID`, `AGENT_HUB_PARENT_SESSION_ID` | This hub's session id and its parent's. Set by a parent hub; do not set by hand. |
| `AGENT_HUB_ARCHIVE_DIR` | Archive location for finished runs and worktrees. |
| `AGENT_HUB_ARCHIVE_ON_STOP` | `1` runs `scripts/migrate-runs.mjs` for an agent as soon as `agent_stop` retires it. Needs `AGENT_HUB_ARCHIVE_DIR`. |
| `AGENT_HUB_TEST_CONCURRENCY` | How many test files `npm test` runs at once. Default is the core count, capped at 4. |

`AGENT_HUB_AGENT_ID`, `AGENT_HUB_TURN_INDEX` and `AGENT_HUB_STOP_REASON` are set by the hub for
`onTurnEnd` hook commands; read them, do not set them.

`AGENT_HUB_DEPTH` is set by the hub itself when it spawns a copy inside a sub-orchestrator's
session, and is not something to set by hand: a hub that sees it stays in the state directory its
parent gave it and leaves the event bus, the update check and the self-update to the top-level hub.

### Tool-call policy (setup step `policy`)

Step 0 of the next-phase design (section 1): the shared piece that directives' enforcer (R7), approvals (R8) and
the Azure gate (R9) will build on. Inactive until set up (design rule 3): without the step nothing below runs, the route
answers 404 and no hook is installed.

**These are guardrails, not a sandbox.** The policy is a safety net for agents that approve their own calls: it reads the
shell text an agent writes and stops the common ways of pushing, merging and reading credentials. An agent set on getting
round it can (`g\it push`, a script it writes first and then runs); real isolation is the operating system's job (a
container, a separate account, a read-only token). When the evaluator is unsure, it does not allow. A shell line it cannot
read (a quote that never closes, scripts nested deeper than it follows), a shell call with no command, a verdict the hook
does not know, and a daemon that does not answer in time all go to the CLI's own permission prompt (`ask` in Claude and
agy; a refusal in Codex, whose hooks cannot ask). Where the CLI has no prompt to fall back on, the call is denied.

```bash
node dist/setup.js policy               # writes policy.json if absent, installs the hook in every CLI profile, records the step
node dist/setup.js policy --dry-run     # shows what would change, writes nothing
node dist/setup.js off policy           # puts every profile file back as it was; policy.json is kept
```

Options for a sandbox or a daemon elsewhere: `--home <dir>` (the home whose CLI profiles get the hook; it also moves the
hub config, `policy.json` and the token file the hooks read to `<dir>/.agent-hub`, so a sandbox never touches your real
`~/.agent-hub`), `--claude-profile <dir>` (repeatable; default every profile found), `--daemon-url <url>` and
`--token-file <file>` (baked into the hook command).

Second accounts get the hook too. Every provider in the hub config names its account's home in `env`: `CLAUDE_CONFIG_DIR`
(`claude-2`), `CODEX_HOME` (`codex-b`) and `USERPROFILE` or `HOME` (`agy-b`, whose `.gemini` holds the account). The
step installs into each of those, into every `~/.claude-*` and `~/.codex-*` folder, and into the default homes.

Before it first changes a profile file, the step keeps the file as it is, byte for byte, in
`~/.agent-hub/policy-pristine/` (a second install keeps the first copy). `off policy` puts that copy back, or deletes the
file (and a folder it created) when the install created it, such as agy's `~/.gemini/config/hooks.json`. If you changed
the file yourself in between, `off` keeps your change and takes out only the hook (status
`updated_changed_since_install`). No `.bak-*` files are taken for the policy hook.

The install is all or nothing. Every profile is read first; if one is not valid JSON the step stops with "Nothing was
changed: fix the file(s) above", before any profile, `policy.json` or the config is written. A write that fails part way
(a file held open by a running app) is undone from the pristine copies, and the step is not recorded. When an existing
`policy.json` lacks the fail-closed credential rules of the current defaults (an older file), the step prints a warning
naming them and how to add them; it never rewrites your rules. After setting it up, stop a running session daemon once so the next one serves the route, and restart the CLI
you use the hub from. Codex asks you to trust a new hook once (`/hooks` in its TUI).

**The policy file** is `policy.json` next to the hub config (`~/.agent-hub/policy.json`, or `AGENT_HUB_POLICY_FILE`):

```json
{ "version": 1, "default": "allow", "rules": [
  { "id": "pr-merge", "decision": "needs_supervisor", "tools": ["shell"], "command": "^gh\\s+pr\\s+merge\\b", "reason": "..." }
] }
```

Each rule has an `id`, a `decision` (`allow`, `needs_supervisor`, `needs_human` or `refuse`) and optionally `tools` (a
kind: `shell`, `edit`, `read`, `mcp`, `other`; or `mcp:<server>/<tool>`; or `tool:<name as the CLI sends it>`; `*` is a
wildcard), `command` (a case-insensitive regular expression one shell command of the call must match), `path` (the same
for a path the call touches: the arguments of its commands and the paths in its input, but not message text such as
`git commit -m`, `gh pr create --body` or what `echo` prints), `fail_closed` and `reason`. The first rule that matches decides; no
match takes `default`. The file is re-read when it changes; a file that does not validate is refused by setup and
answered with 500 by the daemon.

How a shell line is read (`src/policy/shell-parse.ts`), so a rule written as `^git\s+push\b` matches the spellings agents
produce:

- It is split on `&&`, `||`, `;`, `|`, a single `&`, newlines, `( )`, `{ }`, `$( )` and backticks outside quotes.
  `2>&1` and `&>` are redirections and do not split. `$( )`, `@( )` and backticks inside double quotes
  (`echo "it's $(git push)"`) are read as commands too.
- The file a redirection names is a path whatever the program: `echo x > ~/.codex/auth.json`, `>>`, `2>`, `<`. What
  `echo`, `printf` or `Write-Output` prints is a message, not a path, unless it is piped into a program that reads the
  names it is given (`xargs`, `cat`, `Get-Content`, a shell): `echo ~/.codex/auth.json | xargs cat` is a read, while
  `echo "never cat ~/.codex/auth.json" | tee notes.txt` and `... | gh pr comment 5 --body-file -` are messages.
- Each command gets a canonical form, and rules see both the raw text and the canonical one. Shell words before a
  command (`if`, `then`, `elif`, `else`, `do`, `while`, `until`, `!`), leading `VAR=value` assignments, `env`, `sudo`,
  `nohup`, `time`, `command`, `exec`, `nice`, `timeout`, `ionice`, `watch`, `parallel`, `xargs` (with their options),
  PowerShell's `&` and `.`, and a PowerShell assignment or cast (`$out = git push`, `$x += ...`, `[string]$r = ...`,
  `$out=git push`, `[void](git push)`) are dropped. So `for b in a; do git push origin $b; done` and `echo feat | xargs git push origin` read as `git push`. The
  program becomes its lower-case base name without a path or `.exe`, `.cmd`, `.bat`, `.ps1` or `.com`. git's global
  options (`-C <dir>`, `-c <k=v>`, `--git-dir`, `--work-tree`, `--no-pager` and the rest) and gh's `-R <repo>` are
  skipped. So `GIT_TRACE=0 "C:\Program Files\Git\cmd\git.exe" -C /repo push` reads as `git push`.
- Wrappers are unwrapped, recursively:
  - sh, bash, zsh, dash and ksh with any short-option cluster holding `c` (`-c`, `-lc`, `-ic`).
  - pwsh and powershell with `-Command` (or a prefix of it) after any other options, `-EncodedCommand` (decoded), or
    a bare command.
    PowerShell takes any unambiguous prefix of an option, so `-exec bypass`, `-ep` and `-ExecutionPolicy Bypass` are the
    same option, and any order of options before `-c` or `-Command` is read.
  - cmd with `/c` or `/k` after `/d`, `/s`, `/q` and the like.
  - `eval`, `Invoke-Expression` and `iex` (with or without `-Command`), and `wsl`.
  - Programs that start another: `find ... -exec` (and `-execdir`, `-ok`), PowerShell's `Start-Process` (`saps`) with
    `-FilePath` and `-ArgumentList` (a list or an `@( )` array), and cmd's `start`.
  - A heredoc or here-string fed to a shell (`bash <<'EOF'`, `bash <<< '...'`, `pwsh -Command - <<EOF`, and
    `cat <<'EOF' | bash`) is a script.
    A heredoc fed to anything else (`cat > notes.md <<'EOF'`) is data: its body is not read as commands.
- `cd`, `pushd` and `Set-Location` are followed, so later relative paths are read where they point:
  `cd ~/.codex && cat auth.json` reads `~/.codex/auth.json`. The session's folder (the hook's `cwd`, Codex's
  `workdir`, agy's `Cwd`, a hub-started agent's folder) is where relative paths start, and `.` and `..` are resolved
  (`rg token ..` from `~/proj` searches the home folder).

Known limits. The reader catches the spellings agents produce in ordinary work. It does not run a shell, so a
deliberate evasion still passes, as V3 in the design already accepts for regex rules. Do not rely on it against an
agent that is trying:

- quoting or escaping inside a word: `g\it push`, `cmd /c g^it push`, `'gi''t' push`;
- a command built at run time: `$(echo git) push`, `x=git; $x push`, `${env:G} push`;
- a script piped or written to a shell: `echo "git push" | bash`, a script file written and then run;
- path tricks for files: `tar czf c.tgz -C ~ .codex`, a path built in a variable, `[IO.File]::ReadAllText(...)`. A glob
  (`cat ~/.codex/au*`, `cat ~/.agent-hub/daemon.tok*`) is expanded against the real folder, so it is caught when the file
  exists; `*` and `?` only, no `[a-z]` classes or `**`;
- environment variable spellings of the home folder the rule does not list: PowerShell `${env:USERPROFILE}\.azure\...`,
  `$env:HOMEDRIVE$env:HOMEPATH`;
- a search of the home folder that names no path while the session's folder is the home folder (`rg token`; `rg token .`
  there is caught);
- the ownership proof is only as strong as the daemon token: a process that holds the token (it is a file the user can
  read) can register itself as a hub, as it can do anything else the token allows. The `hub-secrets` rule keeps agents'
  tool calls away from it.

Hard boundaries come from elsewhere: Claude and agy deny rules, Codex's rules, and for Azure the gate of R9.

The default rules (R8's table, with the Azure rule of R9):

| Rule | Decision | Matches |
|---|---|---|
| `secrets` | `refuse`, fails closed | any path, read or written, touching the Azure CLI's folder in the home folder (`~/.azure`, `$HOME`, `%USERPROFILE%`, `C:\Users\example`; a project's own `.azure/` folder, which azd keeps in the repo, is not matched), a Claude profile's `.credentials.json`, `.codex/auth.json` (or `$CODEX_HOME/auth.json`), `.gemini/oauth_creds.json`, or the bare `~/.codex`, `~/.claude*` and `~/.gemini` folders (a search or listing there reads the login file with everything else) |
| `secrets-token` | `refuse`, fails closed | `az account get-access-token` |
| `hub-secrets` | `refuse`, fails closed | also `${env:USERPROFILE}`/`${env:HOME}`, trailing dots or spaces and `::$DATA`, any 8.3 `~N` name in the home folder's first level or inside `.agent-hub`, UNC admin shares (`\\host\c$\Users\example\...`), and the hub's folder and token files where `AGENT_HUB_HOME`, `AGENT_HUB_CONFIG` or `AGENT_HUB_DAEMON_TOKEN_FILE` put them. A listing or glob of the home folder itself (`ls ~/*`, `ls ~/.*`, `dir $HOME\*`) is refused too, because it would name the credential folders; list a narrower folder. Globs are expanded with a linear matcher and at most 8 stars, 256 characters per segment and 5000 directory entries; past that a segment reads as `*`, so a glob that could reach a protected folder is refused. Also: | any path under the home folder's `.agent-hub/owned/`, `~/.agent-hub/daemon.token`, `~/.agent-hub/approvals.token`, or the bare `~/.agent-hub` folder (a search there reads the token), however the home folder is spelled (`~`, `$HOME`, `${HOME}`, `C:\Users\example`), a glob included. A project's own `.agent-hub` folder is not matched. A policy.json from before this rule has to be updated by hand; the daemon says so at start |
| `secrets-home-search` | `refuse`, fails closed | `rg`, `grep`, `ag`, `ack`, `findstr` or `Select-String` over the whole home folder or the folder that holds the homes (`rg token ~`, `rg token .` in the home folder, `rg token ..` from a project in it, `grep -r token /home`, `C:\Users`, `findstr /s token C:\Users\example\*`) |
| `secrets-home-search-tool` | `refuse`, fails closed | the Grep or Glob tool with the home folder, or the folder that holds the homes, as its path |
| `azure` | from the Azure classifier | a shell `az` command or the Azure gate's `az` tool: a read does not match (the next rule decides), a change is `needs_human` (`allow` under a standing approval), prod and login changes are `refuse`. See [Azure gate](#azure-gate-design-rule-9) |
| `admin-merge` | `needs_human` | `gh pr merge ... --admin` |
| `force-push-default` | `needs_human` | `git push` with `--force`, `--force-with-lease`, a short-flag cluster holding `f` (`-f`, `-fu`) or a `+` refspec, to `main` or `master` (also as `HEAD:main` or `refs/heads/main`) |
| `repo-delete` | `needs_human` | `gh repo delete` |
| `push-default-delete` | `needs_human` | `git push --delete` (or `-d`) of `main` or `master`, or `git push origin :main` |
| `push-mirror` | `needs_human` | `git push --mirror` |
| `api-repo-delete` | `needs_human` | `gh api -X DELETE repos/<owner>/<repo>` |
| `api-default-ref` | `needs_human` | `gh api` with PATCH, PUT or DELETE on `git/refs/heads/main` or `master` |
| `linear-delete` | `needs_human` | a Linear MCP tool named `delete_*` |
| `api-merge` | `needs_supervisor` | `gh api ... pulls/<n>/merge` |
| `pr-merge` | `needs_supervisor` | `gh pr merge` |
| `git-push` | `needs_supervisor` | `git push` |

**`POST /v1/hooks/decide`** on the session daemon. Auth: the daemon token, or (comms on) a session credential. Body:
`{ "cli": "claude" | "codex" | "agy", "tool_name": "...", "tool_input": {...}, "session_id"?, "cwd"?, "hub_owned"?,
"attended"? }`. Answers 200 with `{ "decision": "allow" | "deny" | "ask", "class": <the rule's decision>, "rule": <id or
null>, "reason": "...", "fail_closed": bool }` from the policy alone (no waiting); 400 for a body that is not a JSON
object, a `cli` other than the three or a missing `tool_name`; 401 without a valid credential; 404 while the policy step
is not set up; 405 for a method other than POST; 500 when `policy.json` cannot be read or is invalid. Until the approvals
store (R8) exists, `refuse` is `deny` and `allow` is `allow`. The two approval classes are `ask` for Claude and agy, and
`deny` in a hand-started Codex session, whose PreToolUse hook cannot ask (Codex ignores an `ask` and runs the call). The
reason says so and what to do instead: run the command yourself outside the agent, or ask the hub to give the work to an
agent it starts, whose calls it parks for approval (`agent_permission`). A hub-started Codex gets `allow` for the approval
classes, because the hub put that agent in its asking mode and parks the call over ACP. `refuse` is `deny` either way.
Claude and agy hub-started sessions keep `ask`, which their adapter turns into the same ACP request.

Being hub-started has to be proved, not claimed. `AGENT_HUB_OWNED_SESSION=1` reaches everything an agent's shell starts,
so a Codex that a hub-started agent runs by hand would claim it too. With the policy set up:

- **The registration.** The hub gives each adapter it starts a random token (`AGENT_HUB_OWNED_TOKEN`) and registers it with
  the session daemon over the API (`POST /v1/hooks/owned`, daemon token only): the token, the adapter's pid and the
  vendor. The daemon keeps it in memory, never in a file. It takes the hub's pid from the registering connection (the
  kernel's answer: the TCP table through the PowerShell worker on Windows, `/proc/net/tcp` on Linux, `lsof` elsewhere), checks the adapter is that
  process's live child, and keeps the pids and start times it read itself. The hub removes the registration when the adapter
  exits (`POST /v1/hooks/owned/forget`); registrations whose adapter or hub is gone are swept at each registration. A daemon
  restart forgets them. The hub watches the daemon's health (`GET /v1/health`: its `pid`, and `owned_unknown`, a count of
  claims for tokens it has no record of) and registers its live adapters again when the pid changes or the count grows,
  within about 2 s. A claim for a token the daemon does not know is denied with a reason that says the registration is
  missing (not "hand-started"), and the hook asks once more after 3 s.
- **No forging.** There is no file to write. A hook's pid is not taken from the request either: it is the owner of the
  hook's own connection. Agents may not read `~/.agent-hub/daemon.token` (the `hub-secrets` default rule, fail closed).
- **The proof.** The hook sends the token. The daemon finds the owner of the hook's connection, checks the token's
  registration and that the vendor is the hook's CLI, then reads only that process's ancestor chain and checks its shape:
  `hook <- [at most 2 shells: the one the CLI runs the hook in] <- the CLI <- [only cmd or node launchers] <- adapter <- hub`.
  The adapter's parent must be the registered hub, alive, and both must have the start times and the executable images
  (full paths) the daemon recorded at registration, so a later process on a reused pid, or a different program, fails.
  For Codex the hub also adds the token to `shell_environment_policy.exclude` (through `CODEX_CONFIG`), so the shells
  the agent's tools run do not receive it, while the hook, which the CLI starts itself, does.
- **What remains open.** Same-user processes cannot be fully told apart. A process that sets its parent with
  `PROC_THREAD_ATTRIBUTE_PARENT_PROCESS` can make itself look like a child of the adapter; the image and start time checks
  do not stop that, since the adapter and hub it names are genuine. What stops it is that it also needs the token, which
  a Codex tool shell no longer inherits. It can still read the token from another process's memory or environment block
  if the system allows it, and the exclusion covers Codex only. A holder of `daemon.token` can register itself as a hub
  (the registering process must be the adapter's real parent, but it can start one). The proof is a strong filter, not a
  boundary against a hostile process running as the same user.
- **A Codex run by hand fails.** It sits under the agent's tool shell, or under the agent's own CLI. Neither is a
  launcher, so the shape fails whatever the executables are called.
- **Unknown means no.** No registration, a connection whose owner is not found, a chain that cannot be read in time, or a pid that is gone all mean "not
  hub-started", and the call is denied (with the hand-started text, or the missing-registration text when a token was sent).
- **Windows needs `Add-Type`.** The worker compiles a small helper for the TCP table with `Add-Type`. Under PowerShell
  constrained language mode or AppLocker that fails, the owner and the chain cannot be read, and every claim is denied
  (fails closed). Approval calls of hub-started Codex sessions are then refused until the restriction is lifted.
- **Timing.** On Windows the chain comes from a long-lived PowerShell 7 worker that walks `Get-Process`'s `.Parent`, not
  WMI. The daemon starts the worker when it starts and keeps it up (it is restarted if it dies, and a lookup whose worker
  died is retried once), so a lookup takes 5 to 10 ms. The daemon may spend up to 4 s on a proof. The installed hook entry
  allows 10 s in all; the hook waits up to 5.5 s when it makes a claim (3 s otherwise), less what its own startup has
  already used, with 1.5 s left for the fallback and the output.

**Hub-started Codex, as checked live (Codex 0.165.0 under codex-acp 2.13.0):**

- **The hook needs Codex's trust.** Codex's app server runs the user's `hooks.json` in a hub-started session only once the
  hook is trusted. Codex shows "Hooks need review" at startup, and `/hooks` in its TUI does the same; the trust is stored
  as a `trusted_hash` under `[hooks.state]` in `config.toml`. Untrusted, the hook does not run, and Codex does not offer
  hook trust over ACP.
- **Trusted, it runs.** With the hook trusted, a hub-started `git push` went through the hook. The ownership proof passed
  under 8 CPU burners (`codex Bash "git push origin feat" -> allow`), Codex asked the hub over ACP, and the hub parked
  the call (`needs_supervisor (rule git-push)`). Allow let it land; deny refused it.
- **What protects hub-started Codex is the hub's own check.** That check in `handlePermission` runs on every request
  codex-acp sends, whether the hook is trusted or not. codex-acp sends command approvals without a `kind`, so the check
  reads any request that carries `rawInput.command` as a shell call. Before this change it read only `kind: execute`,
  so such a push was allowed.
- **Allow once, never always.** With a policy, `auto` answers a request the policy allows with "allow once", never
  "allow always". Codex turns "allow always" into a stored `prefix_rule(..., decision="allow")`, and later calls of
  that prefix would not reach the hub at all.
- **A trade-off.** Codex sends a call to the hub only when its own sandbox needs approval for it, as a push to a remote
  does under `workspace-write`. A call Codex would run inside its sandbox without asking is not parked. With the hook
  trusted, the hook still covers `refuse` for it.

**The hook** (`hooks/claude/pre-tool-use.mjs`, `hooks/codex/pre-tool-use.mjs`, `hooks/antigravity/pre-tool-use.mjs`,
sharing `hooks/policy/pre-tool-use.mjs`) is installed on PreToolUse for every tool, with a 10 s timeout: in each Claude
profile's `settings.json` (exec form, marked `--agent-hub-hook`), in Codex's `hooks.json` and in agy's
`~/.gemini/config/hooks.json` (matcher `*`). It runs in hub-owned sessions too (the registration hooks still skip them).
What it prints:

| Verdict | Claude | Codex | agy |
|---|---|---|---|
| `allow` | nothing: Claude's own permission rules decide | nothing | `{"decision":"allow"}`: agy's own rules decide |
| `deny` | `hookSpecificOutput.permissionDecision: "deny"` with the reason | the same | `{"decision":"deny","reason":...}` |
| `ask` | `permissionDecision: "ask"` | never sent for Codex (see above); one that arrives anyway is printed as a `deny` | `{"decision":"force_ask","reason":...}`: agy always prompts, its "Always Allow" list cannot skip it |

`allow` never grants anything: a hook `allow` in Claude would skip its permission prompt, so the hook stays silent and
the policy can only make a CLI stricter.

**When the daemon cannot decide**, what the hook does depends on why:

- It does not answer within 3 s (`AGENT_HUB_DECIDE_TIMEOUT_MS`), as on a loaded machine. The hook reads `policy.json`
  itself, so nothing that needs approval passes silently: `refuse` is denied; the approval classes are `ask` for
  Claude, `force_ask` for agy, and `deny` for a hand-started Codex session ("the hub did not answer within 3 s, so this
  hook read policy.json itself: ... a Codex hook cannot ask, so it is refused; run it yourself, or try again when the hub
  answers"). A Codex that claims to be hub-started gets the same `deny`: without the daemon the claim cannot be proved.
  A wedged daemon costs each call 3 s, not more.
- It cannot be reached, it answers an error, or it answers 404 because it does not serve the policy (a daemon started
  before `setup.js policy`, an older build, or `AGENT_HUB_POLICY=0` in its environment). The hook prints nothing and the
  CLI decides as it would without the hub, except for a call that a rule marked `fail_closed` matches: that is denied,
  with "the hub cannot be reached and rule X fails closed" or "the hub does not serve the policy (restart its session
  daemon) and rule X fails closed". The hook evaluates those rules itself with the hub's
evaluator (`dist/policy/evaluate.js`); if that cannot be loaded and the file has `fail_closed` rules, every call is
denied. The default credential rules (`secrets`, `secrets-token`, `secrets-home-search`, `secrets-home-search-tool`,
`hub-secrets`) are `fail_closed`, so they hold with the hub down too; the approval rules are not. A `policy.json` written
before this change keeps its rules as they were, and `setup.js policy` warns about it: add `"fail_closed": true` to those
rules (and copy `hub-secrets` from the defaults), or delete the file and run `node dist/setup.js policy` again.

**Hub-started agents.** With the step set up, an agent in `permission_mode: "auto"` is put in its adapter's asking mode,
as `ask` does, so its tool calls reach the hub, and each permission request is checked before the mode applies: `allow`
is approved as `auto` always did, `refuse` is cancelled (`permission_denied` names the rule), and the two approval
classes are parked like `ask` (state `awaiting_permission`, a `policy_decision` event naming the class and rule,
answered with `agent_permission`) until the approvals store of R8 takes them. `refuse` is cancelled in `ask` mode too.
`deny` is unchanged. An unreadable policy file parks the call. Claude's adapter sends a permission request without the tool's kind (seen live with claude-agent-acp 0.114 on 7 December 2026, for a Bash call), so the hub takes the kind from the turn's earlier `tool_call` update for the same id, and a request that still has no kind but carries a `command` is read as that shell command. Before this, such a call was read as `other`, and no shell rule (`git-push`, `pr-merge`, the Azure rule) saw it. `AGENT_HUB_POLICY` (`1` or anything else) overrides the
file, like the other steps' variables, and nested hubs get it pinned.

### Azure gate (design rule 9)

Design rule 9: agents use the person's own `az` login through an MCP gate, so they have read access by default. Azure and Azure DevOps changes need the user's approval, which can be a standing one for a named service or a category; prod is never changed, and the reply gives them a `!` command to run themselves.

Two pieces share one classifier (`src/azure/classify.ts`):

- **The gate**, `dist/azure/gate-server.js`, a stdio MCP server with one tool, `az` (`args`, the words after `az`, or `command`, one line). Add it to a CLI as a server named `azure` (`claude mcp add azure -- node <checkout>/dist/azure/gate-server.js`); workers the hub starts get it from the profile like any other server. It runs `az` without a shell, with the configured identity, and enforces the classes itself whatever the calling CLI allows.
- **The policy rule** `azure` (`classifier: "azure"`, needs the policy step). It reads the `az` commands of a shell line and the gate tool's arguments, so a hub-started agent's change is parked for `agent_permission`, and a hand-started Claude or agy session asks through its hook (a hand-started Codex session refuses, as for every approval class).

The classes:

| Class | What | Gate | Policy |
|---|---|---|---|
| read | `show`, `list`, `get`, `query`, `exists`, `wait`, `what-if`, `validate`, logs (`tail`, `logs`, `download`), `list-*`, `show-*` and `get-*` that reveal no secret, `az rest` and `az devops invoke` with GET, `--help` | runs | no match (next rule) |
| write | every other verb, including ones the gate does not know, and reads that reveal a secret (keys, credentials, connection strings, publishing profiles, SAS, a Key Vault secret's value, `aks get-credentials`) | runs under a standing approval or a one-time grant, else not run, with how to get it approved | `needs_human`, or `allow` under a standing approval |
| prod | a write whose subscription is in `prod_subscriptions`, whose default subscription or any option value or argument names prod (a word `prod`, `prd` or `production`, also `rg-api-prod2` and `ApiProd`), or that names one of `prod_names` | never runs; the reply ends with `! az ...` | `refuse`, with the same line |
| refuse | `login`, `logout`, `account set`/`clear`, `config set`/`unset`, `cloud set`, `extension add`/`remove`/`update`, `devops configure`/`login`/`logout`, `account get-access-token` | never runs | `refuse` |

Reads of prod pass (read access to all resources).

**Approving a change.** When `agent_permission` approves a parked gate call, the hub writes a one-time grant for exactly those arguments (`~/.agent-hub/azure-grants/<sha256>.json`, 15 minutes); the gate takes it and runs the call once. A declined call leaves nothing. This file is the seam for the approvals store of design rule 8: whatever records a person's approval can write the same grant. A shell `az` call that the policy parks and a person approves runs in the agent's shell as usual.

**Setup values** (`node dist/setup.js azure`, written into `policy.json` under `azure`; lists are added to, never replaced):

```bash
node dist/setup.js azure --dev-subscription <id or name> [--dev-subscription ...] [--prod-subscription <id or name>]... [--prod-name <name>]...
node dist/setup.js azure --azure-config-dir <dir>   # a dedicated agents' login instead of yours (az login into that folder first)
node dist/setup.js azure --identity user            # back to your own login
```

It also adds the `azure` rule to a `policy.json` written before the rule existed, after the credential rules. The dev subscription list starts empty: a change on a subscription that is not listed, or that cannot be told (no `--subscription` and no default the gate has read), always needs a person, and no standing approval covers it. Azure DevOps calls have no subscription; their standing approvals are scoped by service or category alone.

**Standing approvals** are entries of `azure.standing_approvals` in `policy.json`:

```json
{ "id": "api-redeploy", "service": "api-dev", "operations": ["deploy"], "expires_at": "2027-03-01T00:00:00Z", "note": "approved by an admin" }
{ "id": "webapp-restarts", "category": "webapp", "operations": ["restart"] }
```

`service` matches a name, resource group, pipeline or other naming option of the call; `category` a command group (`webapp`, `containerapp`, `pipelines`, or a longer prefix such as `webapp deployment`). `operations` are verbs; `deploy`, the default, also covers `up`, `config-zip`, `sync` and `pipelines run`. `subscriptions` limits an entry to some subscriptions; without it the dev list applies. No standing approval covers prod.

**Identity.** `azure.identity` is `{ "kind": "user" }` (the user's own login, the default) or `{ "kind": "config_dir", "azure_config_dir": "<dir>" }`, which runs `az` with `AZURE_CONFIG_DIR` set, so a dedicated agent login can replace the user's without other changes.

The gate reads the default subscription once with `az account show` when a change names none, and keeps it in `~/.agent-hub/azure-context.json` for an hour so the policy can judge calls that name no subscription. It appends one line per call to `~/.agent-hub/azure-audit.jsonl` with the command words, class, subscription and outcome, never option values. `AGENT_HUB_AZURE_DIR` moves these files; `AGENT_HUB_AZ_BIN` and `AGENT_HUB_AZURE_TIMEOUT_MS` (default 120000) are for tests and slow commands.

Known limits: like every policy rule, a deliberately disguised shell `az` call (see the reader's known limits above) passes the rule; the gate itself does not depend on the reader. The files under `~/.agent-hub` guard against a careless or prompt-injected agent, not a process with your rights (see [Setup steps](#setup-steps)); prod refusal is in the classifier and no file can grant it.

---

## Maintenance scripts

Three scripts in `scripts/`. None run automatically except where stated.

| Script | What it does |
|---|---|
| `node scripts/sync-cli-configs.mjs [--apply]` | Dry run by default. Edits the MCP config of Claude Code, Codex, Antigravity, Cursor and OpenCode (and `~/.agent-hub/config.json`) so each sets `AGENT_HUB_CLIENT_CLI` and points at this checkout's `dist/index.js`. Writes a timestamped `.bak-` copy of every file it changes. A dry run lists each change with its `diff`. `--compact` also sets automatic compaction at 70% in every Claude profile and in Codex (`--codex-context-window <tokens>` when Codex does not name the window). An applying run records its files in `~/.agent-hub/install-backups/`, and `--undo --apply` puts the newest run back. Every change, with its vendor source, is in [install/cli-settings.md](install/cli-settings.md). |
| `node scripts/migrate-runs.mjs [--apply]` | Moves finished runs and worktrees from the state directory to an archive folder. Dry run by default. Options: `--archive-dir`, `--state-dir`, `--worktree-age-hours` (24), `--run-age-days` (7), `--only-agent <id>`. Never touches an agent whose hub or adapter pid is alive, nor a reaped agent (resumable). It never deletes a worktree: removal is the daemon's cleanup, and `--prune-clean-worktrees` is retired (reported, nothing pruned). A tree holding a symlink or junction is not copied across volumes. Each archived worktree is locked (`git worktree lock`), git's own advice for a tree on a drive that is not always mounted; `--restore <agent_id> --apply` unlocks it, moves it back under the state dir and updates the agent's record. It refuses, moving nothing, while anything may be using the tree: a live adapter record of the agent (or of its still-running hub), the hub's worktree lock held by a running process, a turn recorded as running (an `in_flight` claim), or a session daemon row that is running, waiting for input, or not stopped under a hub that still runs (`--sessions-db` names the database; default `AGENT_HUB_SESSIONS_DB`, else `sessions.db` beside the state dir). These checks are the guard on every OS; on Linux and macOS a rename would otherwise succeed under a running agent. It takes the tree's lock (as a cleanup holder) before its last check and keeps it until the record names the new place, so a hub resuming the agent meanwhile waits instead of starting in a tree that is being moved. The hub also runs it per agent on `agent_stop` when `AGENT_HUB_ARCHIVE_ON_STOP=1`. |
| `node dist/cleanup.js [--dry-run] [--json] [--retention-days N]` | The file cleanup the daemon runs at start and on its timer ([Idle agents and cleanup](#idle-agents-and-cleanup)). `--dry-run` lists each item it would remove and each it keeps, with the reason. `--keep-alive <agent> [--off]` sets or clears keep_alive on an agent. |
| `pwsh scripts/register-nightly-task.ps1` | Windows only. Registers a daily Task Scheduler job (`AgentHub-Nightly-Archive`, 03:30, parameters `-Time`, `-ArchiveDir`) that runs `migrate-runs.mjs --apply`. |

---

## Tests

The suites drive the built server over stdio exactly the way Claude Code does, and hit the **real**
Codex adapter — they cost tokens.

```bash
npm run build
node test/smoke.mjs    # dispatch → wait → status → follow-up turn → transcript → stop
node test/steer.mjs    # mid-turn injection (asserts outcome === "injected") + marker file
node test/busy.mjs     # agent_ask refuses a busy target; agent_send(steer) still works
node test/wake.mjs     # OpenCode push wake-up, against a stand-in server (no OpenCode needed)
node test/keepalive.mjs # progress heartbeat keeps a 40s blocking call alive
node test/models.mjs   # newest model families are visible and actually bind
node test/update.mjs   # downgrades an adapter, proves the hub notices and repairs itself
node test/debate.mjs   # multi-round agent_ask + websocket push + long-poll + inbound webhook
node test/panel.mjs    # cross-provider: a Codex agent and a Claude agent argue opposite sides
node test/nesting.mjs # a dispatched Claude child sees the hub's tools and runs an agent of its own
```

The token-free `test/hub-tools.test.mjs` covers agents talking to each other: a send by name between two fake providers that wakes an idle agent and notifies the sender with the daemon's retry timer set to an hour (so only events can deliver), a message to a running agent delivered by its turn end, the notice guard, the hop limit and pair rate, per-session credentials (forged senders, other inboxes, the websocket, redaction), `reply_to` validation, the lifecycle events behind `failure`, `done` and `waiting_for_input`, the switch off compared with a snapshot of main's tools, unknown and ambiguous names, `agent_notify` events, the uplink's `peer_send` from a session registered outside the hub, and the hub's tools over stdio.

`npm test` runs the token-free unit suites (`test/*.test.mjs`) against `dist/`: registry
persistence and resume across a restart (using a fake ACP adapter in `test/fixtures/`), wake retry,
backoff, OpenCode port re-discovery and persisted wake targets, which agents a dispatch exposes
the hub's own tools to, worktree isolation against a scratch git repo, and tool-kind allowlists
(the fake adapter can advertise a `mode` option and raise permission requests), and agent
definitions — parsing, search order, and `agent_type` driven through the real server over stdio
(`test/fixtures/hub-client.mjs`); `agent_wait` on several agents, structured output, context
seeding and pinned sends — concurrent callers across hubs, refusals, unknown outcomes surviving a
restart — are driven the same way. The self-update runs against scratch git repos: fast-forward
and swap, local edits carried along or refused, failed fetch/merge/build/check leaving `dist/`
alone, and three concurrent hubs building once under the lock.

`npm test` runs through `test/run-tests.mjs`, which bounds the run so a hang fails instead of
blocking: `--test-timeout` per test (120 s, `AGENT_HUB_TEST_TIMEOUT_MS`) and an overall deadline
(15 min, `AGENT_HUB_TEST_DEADLINE_MS`). `test/shutdown.test.mjs` checks by pid that
no adapter, adapter child or hub outlives a closed client, including adapters behind a `.cmd` shim
on Windows. [CI](../.github/workflows/ci.yml) runs `npm test` on Windows, Linux and macOS with Node 22
and 24, keeps the Windows runner's `core.autocrlf=true`, and fails if any test process is still
running afterwards. Per-area platform status is in [docs/cross-platform.md](cross-platform.md).

Each script prints `… OK` on success. `panel.mjs` additionally needs Anthropic credentials, since it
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

If it reports *all ten* ports in use, you have orphaned servers. Builds before the stdin-close fix
never exited when their MCP client disconnected, so one instance accumulated per session until the
range was exhausted. Builds before the process-tree fix could also leave adapter processes (and
their children) behind, notably on Windows, where they hold their working folder locked
(`EPERM` on delete). Current builds shut down with their client and end every adapter's whole
process tree, so the commands below are only needed for strays from older builds, or after the
hub was killed outright (see [Limits](#limits-and-known-gaps)):

```powershell
# Windows — list first, then kill
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*mcp-agent-hub*index.js*' } |
  Select-Object ProcessId, CommandLine
```
```bash
# macOS / Linux
pkill -f 'mcp-agent-hub.*index.js'
```

Killing them is safe: agents do not survive a server restart anyway, and your editor respawns the
one it needs. Leftover adapters show up under their own command lines (`claude-agent-acp`,
`codex-acp`, `cursor-agent`), not `index.js`.

**A blocking call dies at 60 seconds** with `MCP error -32001: Request timed out`, even though you
passed `timeout_s: 300`. Those are two different clocks: `timeout_s` bounds how long the *server*
waits for the agent, while the *client* has its own request deadline (60s in the MCP SDK).

The server emits a progress notification every 10s so the client pushes its deadline out — but the
SDK only sends a progress token when the caller supplies an `onprogress` handler, so a client that
doesn't ask for progress never benefits. If you drive the server yourself:

```js
await client.callTool(
  { name: "agent_wait", arguments: { agent_id, timeout_s: 300 } },
  undefined,
  { timeout: 600_000, resetTimeoutOnProgress: true, onprogress: () => {} },
);
```

`test/keepalive.mjs` asserts this end to end: a 40s blocking call receives 4 heartbeats. If your
orchestrator can't opt in, dispatch with `wait: false` and use a wake-up instead of blocking.

**An agent hangs.** `agent_status()` shows its state. `awaiting_permission` with entries under
`pending_permissions` means it is blocked on your decision — answer with `agent_permission`.
`agent_stop` kills it.

**Replies are slow or long.** Cap them in the prompt, and drop to a lower reasoning variant.
`allow_tools: true` is much slower than discussion mode.

**A model released this week isn't listed.** The adapter is stale — see
[Staying current](#staying-current).

**Which credential am I actually using?** `codex login status`, or read
`~/.codex/auth.json` — `auth_mode: apikey` versus OAuth `tokens`.

---

## Limits and known gaps

- **A background job that detaches from its shell is invisible to the hub.** A command started with `start`,
  `Start-Process`, `cmd /c start` or `nohup … &` whose shell then exits keeps running with a parent pid that no longer
  exists. `taskkill /T` and the reaper's process-tree check both walk from live parents, so neither `agent_stop` nor the
  idle reaper sees it: `agent_stop` can leave it running, and a Codex agent whose only work is such a job can be reaped
  while it runs (its result then never reaches the agent). Claude's own `run_in_background` jobs are still caught, by the
  task reports with comms on and by the `run_in_background` flag with comms off. Nothing is killed wrongly and no data
  is lost; the cost is a process that runs on unattended. The planned fix is a Windows Job Object per adapter, with
  kill-on-close, which holds every process the adapter starts, orphans included, and ends them all with it.

- **Agents' adapter processes live in the server process**, so a restart kills them — which is
  also why a running hub is not hot-reloaded onto a new build, only reported stale. The registry
  itself is saved in `<stateDir>/agents.json` (agent id, name, provider, provider session id, cwd,
  settings), and the next reference to a lost agent reattaches via ACP `session/resume` (or
  `session/load`) under the same `agent_id`. The provider keeps the conversation, but the hub's
  in-memory transcript starts fresh — earlier turns are in `~/.agent-hub/runs/<agent_id>/`.
- **Agents talk to each other only with `AGENT_HUB_COMMS=1`.** Without it the topology is a star
  and the orchestrator relays every turn. With it, agents message each other by name, and loops are
  limited (not made impossible) by the hop, chain, pair and notice limits in
  [Agents talking to each other](#agents-talking-to-each-other). An agent *can* also be given a hub
  of its own (`orchestration: true`), which makes it the centre of a second star; its agents are
  private to it and invisible here.
- **`agent_wake` needs a session id you supply.** The server cannot discover which OpenCode
  session is asking, so a wrong or stale id fails silently at OpenCode's end — check
  `agent_wake(action: "list")`, which records the last delivery result. Port re-discovery after an
  OpenCode restart is Linux-only; elsewhere re-register with the new URL.
- **Runs are tags, not replays.** `run_id` groups agents and reports their last results (see
  [Resuming a run](#resuming-a-run)), but the hub doesn't cache or re-run steps; see
  [docs/design/resuming-multi-agent-runs.md](design/resuming-multi-agent-runs.md) for why.
- **Agents cannot ask the orchestrator questions.** The only inbound channel is tool-permission
  requests, and most agents only raise those for escalated actions. ACP defines `elicitation/create`
  for this, but the adapters do not appear to use it.
- **`mode: "steer"`** needs an adapter advertising `_meta.steering.supported`. Codex does. Elsewhere
  the server falls back to cancel-then-prompt and reports `outcome: "startedNewTurn"`.
- **Tool allowlists are only as strict as what the adapter asks about.** Reads are never asked
  for, and read-only commands still run under Codex; see [Tool allowlists](#tool-allowlists) for
  what `tools_enforcement: "partial"` means per provider.
- **Isolated agents share one object store.** A worktree separates working trees and branches,
  not the repository: an agent can still `git checkout` another branch, and kept worktrees
  accumulate until you remove them. Isolation is local only — no remote or container sandbox.
- **Text prompts, plus text files as context.** `context.files` sends text files as embedded
  resources; images and binary files are not supported.
- **Structured output is requested, not enforced by the model.** It relies on the agent following
  an instruction, checked afterwards and corrected once — not on a provider's native JSON mode,
  which ACP does not expose.
- **Reasoning can leak into replies** on a turn where a denied tool call gets narrated.
- **The model catalogue is only as fresh as the installed adapter.** The server tells you when one
  is behind and `agent_update` fixes it, but nothing installs automatically unless you set
  `autoUpdate`. `agent_update(action: "apply")` needs npm on PATH and write access to the checkout,
  so it won't work from a read-only or globally-installed copy. The call waits at most
  `AGENT_HUB_UPDATE_TIMEOUT_MS` (10 minutes) and then reports `outcome: "timeout"`; npm is left
  running rather than killed, because an interrupted `npm install` leaves `node_modules`
  half-written, so an install can outlive the hub.
- **A hub that is killed outright stops its adapters only on the next start.** On a normal exit
  (client disconnect, Ctrl+C, SIGTERM/SIGHUP, SIGBREAK on Windows) every adapter's process tree is
  ended within about a second. After `SIGKILL` or Task Manager's End task nothing runs to stop
  them, so they live on until the **next hub** starts: it reads the ownership records in
  `<stateDir>/adapters/` and ends the adapters it can prove are orphaned — never one a sibling hub
  sharing the state directory still owns, and never a pid that has since been reused. A record
  whose start identity was not captured in time is reported (`agent_status.orphan_recovery`)
  rather than acted on. Children of an orphaned adapter that has itself already exited are
  reported too, not killed, because with the parent gone there is nothing left to prove them by.
  See [docs/cross-platform.md](cross-platform.md).
- **Platform specifics** are tracked in [docs/cross-platform.md](cross-platform.md):
  OpenCode port re-discovery is Linux-only, `onTurnEnd` hooks and `agent_update` installs are not
  stopped with the hub, and Git for Windows needs `core.longpaths=true` for deep repos in a
  worktree.
- **Long blocking calls depend on the client honouring progress notifications.** See the 60-second
  entry under [Troubleshooting](#troubleshooting). Background dispatch plus a wake-up avoids the
  question entirely.

---

## License

MIT.
