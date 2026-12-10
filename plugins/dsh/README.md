# dsh-agent-hub

The agent hub as a plugin for DeepSeek Harness (dsh). It adds four things to a dsh profile:

- **Policy.** Every tool call goes to the hub daemon (`POST /v1/hooks/decide`) before it runs. The daemon answers allow, ask or deny. The plugin fails closed: if the daemon is down, slow (more than `policy.timeoutMs`, default 3 s), answers with an error or with something it does not understand, the call is denied. It does not use the Claude hooks bridge.
- **Hub tools.** The hub is added as a stdio MCP server named `openprojects`, so its tools appear as `mcp__openprojects__agent_dispatch` and so on.
- **Messages and wake.** Each top-level dsh session registers with the daemon, so other agents can message it by name. The plugin dials out to the daemon's event bus and turns what arrives into a user message in the session. An idle session starts a turn; a running one takes it at its next step; a closed session keeps it until the session is resumed.
- **Commands.** `/hub-status` shows the daemon and its sessions. `/hub-dispatch <provider> <prompt>` asks the model to start a hub agent with the hub's own tool.

Needs dsh `>=0.2.2-rc.5 <0.3.0` and Node 22 or later. dsh is a developer preview and changes between release candidates, so the peer range is kept narrow.

## Install

```
dsh plugin --profile <p> add file:<absolute path to this folder>
```

Use an absolute path (a relative `file:` path resolves against the wrong folder). Adding it merges `cordis.patch.yml` into the profile: the plugin itself and the hub MCP entry. Re-running `add` does not refresh the installed copy; remove the plugin and add it again after a change.

The MCP entry starts the hub from the file named by `OPENPROJECTS_ENTRY` (an absolute path to the hub's `dist/index.js`), or from the `openprojects` package when Node can resolve it. Set the variable in the environment dsh starts in. To change the command, replace the entry by id in the profile's own `cordis.patch.yml`.

## Things to know

- **`toolCallTimeoutMs`.** `dsh-mcp-client` ends a tool call after 60 s unless told otherwise, and `agent_wait` blocks for minutes. The bundled entry sets `toolCallTimeoutMs: 600000`. Keep it at 600000 or more if you replace the entry.
- **Tool appearance delay.** The hub's tools connect 5 to 7 s after a session starts, and a model that starts sooner never sees them. While a new session is being created the plugin waits, up to `mcp.readyWaitMs` (default 10000), until a tool named `mcp__openprojects__*` is listed. Set it to 0 to turn the wait off, for example when you replace the MCP server with a differently named one (set `mcp.serverName` to match) or run without the hub MCP entry, otherwise every new session waits the full time.
- **Windows sandbox.** The default `workspace-write` sandbox fails with `windows-acl workspace grant failed ... SetNamedSecurityInfoW failed (Win32 5)` for workspaces under some folders. Tools then fail loudly, but dsh also runs command hooks through that sandbox, and those fail silently and open. This plugin does not depend on hooks, so its policy still applies, but your tools will not run. Use a workspace the user can change permissions on (a folder under the temp directory works), repair the folder's ACL, or start dsh with `DSH_PERMISSION_MODE=danger-full-access`. dsh ships a `diagnose-windows-sandbox-acl` skill.
- **Headless and ACP asks.** An `ask` verdict goes to dsh's approval path. Over ACP it becomes `session/request_permission` to the client. In headless mode there is nobody to answer, and dsh denies it. Under `DSH_PERMISSION_MODE=danger-full-access` dsh rejects an `ask` itself and sends nothing to the client (read live, dsh 0.2.2-rc.5), so a call the hub policy would park is refused; use `workspace-write` where its ACL grant works to get the request.
- **Not covered.** A closed session's queued messages live in the dsh process only; the daemon still holds the message record. Subagent sessions are not registered. The `ask` path was not tried in `dsh web`.

## Configuration

Set in the profile's `cordis.patch.yml` under id `openprojects`. All fields are optional.

| Field | Default | Meaning |
|---|---|---|
| `daemonUrl` | from `OPENPROJECTS_DAEMON_URL`, else `http://127.0.0.1:<daemonPort from the hub config, 8786>` | Daemon base URL |
| `tokenFile` | `OPENPROJECTS_DAEMON_TOKEN_FILE`, else `<hub home>/daemon.token` | Daemon token (`OPENPROJECTS_DAEMON_TOKEN` wins) |
| `policy.enabled` / `timeoutMs` / `cli` | true / 3000 / `dsh` | Policy handler, its time box, the `cli` value sent |
| `notices.enabled` / `name` | true / empty | Registration and delivery; the name other agents use |
| `commands.enabled` | true | The two slash commands |
| `mcp.serverName` / `readyWaitMs` | `openprojects` / 10000 | Name of the hub MCP server, readiness wait |

The hub home is `OPENPROJECTS_HOME`, else `~/.openprojects`.

## What the hub side must provide

The plugin sends and expects exactly this.

1. `POST /v1/hooks/decide` accepts `cli: "dsh"`. Body: `cli`, `session_id`, `tool_name`, `tool_input` (the tool's arguments as dsh gives them), `cwd`, `hub_owned`. The tool name is already mapped to the name the hub evaluator classifies: `pwsh` as `PowerShell`, `bash` as `Bash`, `edit` as `Edit`, `write` as `Write`, `read` as `Read`, `glob` as `Glob`, `grep` as `Grep`, `web_fetch` as `WebFetch`, `subagent` and `subagent_fork` as `Task`; `mcp__<server>__<tool>` unchanged. `dsh` can be handled like `claude`: the answer is `{decision: "allow" | "ask" | "deny", reason}`. A daemon that answers 400 to `dsh` is asked again as `claude`, so the plugin also works before the change.
2. `POST /v1/sessions/register` takes `cli_type: "dsh"` and `provider: "dsh"`, with `session_id` (dsh's own session id, stable across resume), `name`, `cwd`, `status: "idle"`, `channel_type: "ws_monitor"`, `host: null`. This is the shape the daemon already accepts; if `cli_type` is validated against a list, add `dsh`.
3. Delivery uses the existing `ws_monitor` channel: the daemon pushes `{type: "session_message", message: {msg_id, to_session_id, body, ...}, envelope?}` to a websocket opened at `/v1/events?session_id=<id>&token=<daemon token>`. The plugin injects `envelope` when present, else `message.body`, and then calls `POST /v1/messages/<msg_id>/ack`. Wake and turn-end notices reach a dsh session as ordinary `notice:` messages in the same frame. On unload the plugin sends `PATCH /v1/sessions/<id>` with `{status: "stopped"}`.
4. Reading `GET /v1/health` and `GET /v1/sessions` with the daemon token, for `/hub-status`.

## Develop

```
npm install
npm test            # unit and integration tests on a real cordis Context with a fake daemon
npm run smoke       # the entry exports name, inject, Config, apply and no default
node test/live/live.mjs   # real dsh acp process, scripted model, fake daemon; needs dsh installed
```

`HUB_ENTRY=<path to a built hub dist/index.js>` makes the live run also start the real hub over MCP, in a throwaway hub home under `.live/`.
