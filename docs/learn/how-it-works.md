# How it works

This page names each piece of the hub and what it does. You do not need it to use the hub. It helps when something goes wrong.

```
 Your CLI (Claude Code, Codex, agy)
        |  MCP over stdio
        v
 Hub: node dist/index.js          one per CLI session
        |  starts and talks to agents over ACP
        |-------------------------------> Adapters: codex-acp, claude-agent-acp, agy acp, ...
        |                                    each agent also gets the uplink MCP server
        |  HTTP on 127.0.0.1:8786
        v
 Daemon: node dist/daemon-entry.js   one per machine
        |-- session registry and inboxes (SQLite)
        |-- delivery ladder and provider channels    (comms set up)
        |       ^
        |       |  hooks in your own CLI sessions report turns and pick up messages
        |-- cloud reply pollers                       (cloud set up)
                |
                v
           Claude sessions API, agy remote agent API (labs)
```

## Your CLI

Claude Code, Codex or `agy`. It runs the hub as an MCP server and calls its tools when you ask in plain words. The installer adds the hub's MCP entry to each CLI's config.

## The hub

`dist/index.js`. Your CLI starts one for each session, over stdio. It registers the tools (`agent_dispatch`, `agent_wait` and the rest). For each agent you start it launches the provider's ACP adapter as a child process, and it keeps transcripts and state under `~/.openprojects/runs/`. It also serves a local event bus (port 8787 or the next free one; `agent_events` gives the address).

Each agent the hub starts gets a small MCP server of its own, the uplink. It gives the agent `parent_message`, `parent_inbox` and `session_whoami`, and `peer_send` once comms is set up.

Simple mode uses only this part, plus the daemon's registry.

## Adapters

One process per agent, speaking the Agent Client Protocol. Codex uses `codex-acp`, Claude uses `claude-agent-acp`, Antigravity uses `agy acp`. Each adapter uses its vendor's own login. The hub stores no credentials.

## The daemon

`dist/daemon-entry.js`, on `127.0.0.1:8786`. The first hub to start launches it, with the hub's environment, and every hub on the machine shares it. `OPENPROJECTS_DAEMON_PORT=0` turns it off.

- Always: a registry of sessions with a parent and child tree and an inbox for each session, in `~/.openprojects/sessions.db`. `session_tree`, `session_list`, `session_inbox`, `parent_message` and `child_reply` use it.
- With comms set up (`npx openprojects enable comms`): it delivers messages between sessions. It stores each message first, then picks a way to deliver it from the recipient's state. An idle session is woken, a running one gets it at its turn end, a stopped one is resumed by its own vendor. A resume keeps the permissions the agent was dispatched with, held to the most restrictive ones when none were recorded, and an `ask` agent is held for `agent_resume` while its hub runs (see [Resume permissions](../reference.md#resume-permissions)). The ways for each provider live in `src/channels/`. It also sends notices to subscribers and enforces the loop limits.
- With cloud enabled (`npx openprojects enable cloud`): it summons Claude cloud lanes and runs the cloud reply poller (cloud enables comms too). With labs also enabled it serves a token guarded MCP endpoint for cloud lanes and a signed GitHub webhook path, and reads agy lanes.

## Hooks

Small Node scripts in `hooks/claude`, `hooks/codex` and `hooks/antigravity`. The installer adds them to your own CLI sessions (the ones the hub did not start). They tell the daemon when a session starts, ends a turn or waits for you, and at a turn end they hand the session any messages that are waiting. The Claude hooks do nothing unless the daemon runs with comms. The Codex and agy hooks register and report turns either way, but messages are delivered only once comms is set up. The agy hook is a Stop hook only, so it does not report a session start.

## Cloud reply pollers

Part of the daemon. Every 15 seconds (60 seconds after an hour of quiet) they read each registered cloud lane and turn a finished turn into a notice.

- Claude lanes: Anthropic's sessions API. Undocumented.
- Antigravity lanes: agy's remote agent API at `aicode.googleapis.com`, on Windows. Undocumented.

`OPENPROJECTS_CLOUD_POLL=0` turns them off.

## Where to read more

- [Agents talking to each other](../reference.md#agents-talking-to-each-other) and [Delivery daemon](../reference.md#delivery-daemon-communication-contract-off-by-default) in the reference.
- [Cloud sessions](../reference.md#cloud-sessions-summon).
- [docs/design/comms-contract.md](../design/comms-contract.md) for the design.
