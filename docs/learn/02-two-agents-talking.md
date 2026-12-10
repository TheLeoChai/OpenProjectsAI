# 2. Two agents talking

Goal: turn on agent messaging, start two agents on different providers, and have one ask the other a question by name. You will also get a notice when an agent finishes.

## Prerequisites

- [Guide 1](01-first-agent.md) works for you.
- Two providers you are signed in to, for example Codex and Claude. One provider also works: give the two agents different names.

## Steps

1. Set up comms. In a terminal, in the hub's checkout, run:

   ```
   npx mcp-agent-hub enable comms
   ```

   It writes `"comms": true` into `~/.agent-hub/config.json` and keeps everything else in that file. The hub and the daemon both read it. `node dist/setup.js` alone shows what is set up, and `node dist/setup.js off comms` takes it back out. (`AGENT_HUB_COMMS=1` in the environment of the agent-hub MCP entry still works too, as an override of the file.)

2. Make sure the daemon runs with comms. A daemon that is already running keeps the setting it started with. Check it:

   ```
   curl http://127.0.0.1:8786/v1/health
   ```

   If the answer has `"comms": false`, stop that daemon. It keeps its messages on disk, so nothing is lost. On Windows, in PowerShell:

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
     Where-Object { $_.CommandLine -like '*daemon-entry.js*' } |
     Select-Object ProcessId, CommandLine
   Stop-Process -Id <ProcessId>
   ```

   On macOS or Linux: `pkill -f daemon-entry.js`.

   If no answer comes back at all, no daemon is running. That is fine.

3. Restart your CLI, so it reads the new tool list. Its hub starts a new daemon with comms. Run the `curl` again. It should show `"comms": true`.

4. Start the agent that will answer. Ask your CLI:

   ```
   Use agent-hub. agent_dispatch with name "reviewer", provider "claude", tools "read-only",
   prompt "Say ready. Later another agent will ask you a question. Answer it in one sentence."
   Then agent_wait on "reviewer".
   ```

5. Start the agent that will ask. It sends with `peer_send`, which every agent the hub starts has once comms is set up:

   ```
   Use agent-hub. agent_dispatch with name "writer", provider "codex", tools "read-only",
   prompt "Use the peer_send tool to send to \"reviewer\" the message: Name one risk of
   global variables. Then end your turn. When the answer arrives, repeat it in one line."
   ```

6. Ask to be told when the writer finishes:

   ```
   Call agent_notify with agent "writer" and events ["done"].
   ```

7. After a minute, read what happened:

   ```
   Call agent_transcript on "writer", then session_inbox, and show me both.
   ```

8. Stop both agents with `agent_stop`.

## What you should see

- Step 5: the writer's `peer_send` returns a `msg_id`. The reviewer was idle, so it is woken with the message and answers.
- The reviewer's answer comes back to the writer as a new turn. The writer's transcript shows it repeating the answer.
- `session_inbox` holds a notice that the writer is done. Your own session has no channel that can start a turn in it, so notices wait in its inbox. `agent_events` returns a websocket that pushes them, for a CLI that can listen to one.

## If it does not work

- `agent-to-agent messaging needs comms set up: run `npx mcp-agent-hub enable comms`, then stop the session daemon so the next hub starts it with comms ...` Comms is not set up, or the daemon started before it was. Steps 1 and 2.
- The hub's log says `comms is set up here but the running daemon started without it`. Same fix, step 2.
- `agent_notify` is not a known tool. Comms is not set up for this hub. Check step 1 (`npx mcp-agent-hub status` shows it) and restart your CLI.
- The writer has no `peer_send` tool. Same cause as above.
- `no registered agent is called "reviwer". Nearest names: reviewer. Nothing was sent.` Use the name as listed.
- `no session daemon: agent messaging needs it (is AGENT_HUB_DAEMON_PORT 0?)`. The daemon is turned off. Remove `AGENT_HUB_DAEMON_PORT=0` from the hub's environment.

## Going further

- Your own Claude Code, Codex or `agy` session can be woken by a message too, once its hooks are installed: `node scripts/sync-cli-configs.mjs --claude-hooks --hooks --apply`. A plain `codex` TUI and an `agy` terminal get the message at their next turn end. [Codex and Antigravity channels and hooks](../reference.md#codex-and-antigravity-channels-and-hooks) has the details.
- A subagent can ask its parent and wait: `parent_message(kind: "question", message: "...", wait_for_reply: true)`. The parent answers with `child_reply`.
- Dispatch with `permission_mode: "ask"` to hold an agent's tool requests for you. `agent_status` shows them, `agent_permission` answers them, and a watcher gets a `waiting_for_input` notice. This needs the advanced step as well as comms: run `npx mcp-agent-hub enable extras` and restart your CLI first. Without it the hub refuses the dispatch, because `agent_permission` is an advanced tool.
- Loops are limited: after 8 hops or 24 messages on one chain, sends are refused. The limits are in [Agents talking to each other](../reference.md#agents-talking-to-each-other).

Next: [A cloud session](03-cloud-session.md).
