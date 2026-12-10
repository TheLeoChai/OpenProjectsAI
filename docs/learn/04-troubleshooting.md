# 4. Troubleshooting

Goal: find out what is wrong and fix it. Each error below is quoted from the hub's source, with the fix.

Prerequisites: a built checkout of the hub (`npm install`, `npm run build`) and a terminal in it.

## First checks

1. Is the hub connected? Ask your CLI to call `agent_status()`. If the CLI does not know the tool, restart the CLI. For Claude Code, `claude mcp list` shows whether `openprojects` is registered.

2. Did the install take? From the hub's checkout, run the installer's dry run again:

   ```
   node scripts/sync-cli-configs.mjs --claude-hooks --hooks --compact
   ```

   Every target should read `unchanged`, `not_installed`, `no_setting`, `skipped_no_mcp_json` (no Cursor) or `skipped_remote_or_absent` (no OpenCode). A `would_update` line means that change is not applied yet. `needs_context_window` means Codex needs `--codex-context-window <tokens>`.

3. Which build runs, and what is set up? Ask your CLI to call `agent_status()`. Its `build` field names the build, and its `setup` field lists each layer, as enabled or with the command that enables it. `npx openprojects status` prints the same from a terminal.

4. Is the daemon up, and with comms?

   ```
   curl http://127.0.0.1:8786/v1/health
   ```

   `"comms": true` means agent messaging is on. `cloud_poll` lists the providers whose cloud lanes the reply poller reads. No answer means no daemon runs on that port.

5. Run the doctor. It checks what cloud sessions need:

   ```
   node dist/cloud/cli.js doctor --read-only
   ```

   Each line starts with `ok`, `info`, `WARN`, `FAIL` or `UNVERIFIED`. `--read-only` starts no CLI and writes no file, so the agy sign-in shows as `UNVERIFIED`. Run it without `--read-only` to check that too. Missing cloud items do not mean the local install failed.

## Simple mode errors

`failed to start provider "claude": ...`
: The provider could not start. Usually it is not signed in. Run `claude /login` (or `codex login`, or sign in to `agy`). For `cursor`, the Cursor CLI is not installed or not on PATH.

`unknown agent "helper". Live agents: ...`
: No live agent has that id or name. `agent_status()` lists them. An agent from before a restart shows as `resumable`. `agent_resume` brings it back once the extras layer is enabled (`npx openprojects enable extras`, then restart your CLI); in simple mode, dispatch a new agent instead.

`Codex worker not started: its profile copy without the OpenProjects (in ...) could not be built: ...` (also `agy-b worker not started: ...`)
: Your CLI profile names an OpenProjects, so the hub starts the worker on a copy of the profile without it, and that copy could not be made. The rest of the line says why. `another hub on this state dir is building the same profile copy`: dispatch again in a moment (two CLIs started workers at once; set `OPENPROJECTS_MIRROR_LOCK_MS` higher to wait longer than 15 s). `permission denied on <path>`: fix that folder's permissions, or point `OPENPROJECTS_STATE_DIR` at a folder you own. `held open by another process`: close the program that holds it, or wait and dispatch again. The hub refuses rather than start the worker on your plain profile, which would start a second OpenProjects under it.

`<provider> (<account>) has no session <id> in <folder> ... the message was not delivered`
: A stopped Claude agent was messaged, and its conversation is not in the profile it is resumed in. Dispatch a new agent. If the agent ran on another account, check that its provider's `CLAUDE_CONFIG_DIR` (or the one your CLI started the hub with) still points at that account.

`agent <id> is mid-turn (running); use mode "steer" or "interrupt"`
: You sent `agent_send` with `mode: "turn"` to a busy agent. Wait for it with `agent_wait`, or use `mode: "steer"`.

`pass exactly one of agent_id or agent_ids`
: `agent_wait` takes one agent (`agent_id`) or a list (`agent_ids`), not both.

`MCP error -32001: Request timed out`
: Your CLI gave up on a long blocking call, even though the hub was still waiting. Dispatch without `wait`, then call `agent_wait` again until it returns. See [Troubleshooting](../reference.md#troubleshooting) in the reference.

An agent seems stuck
: `agent_status()` shows its state. `awaiting_permission` means it waits for you: answer with `agent_permission`, a tool of the extras layer (`npx openprojects enable extras`; only an agent dispatched with `permission_mode: "ask"` can be in this state, and that dispatch needs the same layer). `agent_stop` ends it.

`session registry daemon is disabled or unavailable`
: The `session_*`, `child_reply` and `parent_message` tools need the daemon. Remove `OPENPROJECTS_DAEMON_PORT=0` from the hub's environment, or check that nothing else holds port 8786.

## Messaging errors (comms set up)

`agent-to-agent messaging needs comms set up: run `npx openprojects enable comms`, then stop the session daemon so the next hub starts it with comms ...`
: Comms is not set up, or the daemon started before it was. Run the setup step, stop the daemon and restart your CLI, as in [guide 2](02-two-agents-talking.md), steps 1 to 3.

`comms is set up here but the running daemon started without it; stop the daemon so the next hub starts it with comms`
: The same cause, written to the hub's log at start. Same fix.

`no session daemon: agent messaging needs it (is OPENPROJECTS_DAEMON_PORT 0?)`
: The hub has no daemon. Remove `OPENPROJECTS_DAEMON_PORT=0`.

`no registered agent is called "x". Nearest names: ... Nothing was sent.`
: The name is wrong. Use one of the names listed. Nothing was queued.

`"x" is ambiguous: ... Use name@provider, name@provider:account or session:<id>.`
: Two live agents match. Use the longer address.

`this chain of messages reached its limit of 8 hops and was stopped`
: Agents kept answering each other. The session that started the chain was told. A person should decide what happens next. The numbers come from `OPENPROJECTS_MAX_CHAIN_HOPS` and `OPENPROJECTS_MAX_CHAIN_MESSAGES`.

`agent-hub: setup: ...` (a warning at start)
: In the hub's log, `agent_status` (`setup.warnings`) or the doctor. The config file and the environment disagree (an `AGENT_HUB_*` variable overrides the file), or the file configures a labs feature (remote callers, the DB proxy, Routines, agy cloud) while labs is off. Fix the one it names: unset the variable, or run `npx openprojects enable labs`, then restart your CLI. A hand-edited file is honoured; nothing is ignored silently. See [Layers](../reference.md#layers).

`agent_notify` or `peer_send` is not a known tool
: Comms is not set up for this hub. Run `npx openprojects enable comms` and restart the CLI. A tool of the extras layer (`agent_resume`, `agent_permission` and the others in [Layers](../reference.md#layers)) needs `npx openprojects enable extras` the same way.

`... was dispatched with permission_mode "ask", and a ... resumed by the daemon runs headless, where its permission requests cannot be parked for agent_permission; it was not resumed`
: The agent is stopped and asks before every tool. While the hub that dispatched it runs, the message waits: call `agent_resume` there. Otherwise dispatch it again with another `permission_mode`, then send again. See [Resume permissions](../reference.md#resume-permissions).

`agy --conversation ... was killed: agy would not run it in plan mode, which this agent's permissions need`
: The agent resumes in plan mode (it was dispatched with `deny`, a `tools` allowlist or `chat_mode`, was registered before the hub recorded its permissions, or was registered by another agent's session), and agy will not run plan mode for this account. The process was killed and has exited. The notice says whether agy reported any tool step first: if it did, part of that turn may have run; if not, a step started just before the kill could still have run. Check the workspace before sending the work again. Then resume it with `agent_resume` in a running hub, or dispatch it again.

`claude refused or ignored --permission-mode dontAsk for this account (...); this agent's permissions (deny, or a tool allowlist) need that mode, so it was not resumed`
: The same for a Claude agent. A session Claude started anyway was stopped. Resume it with `agent_resume` in a running hub, or dispatch it again.

`... has no recorded permission mode (it was registered before the hub recorded one), so it was resumed in the most restrictive mode`
: An agent from before the hub recorded permissions was resumed read only. Dispatch it again to give it its own permissions.

`... but the hub's session daemon stopped before that turn ended, so its answer was not relayed and never will be`
: The daemon died or was stopped while a resumed agent was working. Read the agent's transcript (`agent_transcript`) to see whether it finished, then send again if it did not.

`... not started: its MCP configuration could not be read to leave the OpenProjects out (...)` or `... its config could not be read to leave the OpenProjects out (...)`
: A resume of an agent the hub started must leave the profile's OpenProjects out, so it reads agy's `mcp_config.json` files and `settings.json`, or Codex's `config.toml`. The reason names the file. Fix or remove it; the resume is retried for a minute, then failed with one notice.

A message to an idle `codex` TUI waits
: A plain `codex` TUI cannot be woken. The message is handed over at its next turn end. Start the TUI with `codex --remote ws://...` to make it wakeable. See [Codex and Antigravity channels and hooks](../reference.md#codex-and-antigravity-channels-and-hooks).

The same message arrives twice
: Delivery is at least once. Both copies have the same `msg_id`. Skip an id you already handled.

## Cloud errors (cloud set up)

`cloud is not set up. Set it up with `npx openprojects enable cloud` ...`
: Run that command. `OPENPROJECTS_REMOTE=0` in the terminal also turns it off.

`remote access is switched off (remote.off exists): nothing is summoned while it does`
: The kill switch file exists. The doctor's `kill switch` line names it.

`agy is not signed in (...): a person must run `agy acp --login` (Google sign-in in the terminal, then it exits), then summon again`
: Run `agy acp --login`.

`Claude account "main" does not trust <folder>. ...`
: Run the command the message prints, choose "Yes, I trust this folder", then `/exit`.

No reply notice from a cloud lane
: Check that the summon ran with `OPENPROJECTS_DAEMON_URL` and `OPENPROJECTS_DAEMON_TOKEN` set (its JSON has a `session_id`), that `cloud_poll` in the health answer names the provider, and that you called `agent_notify` on the lane. If the vendor API changed, the lane's `channel_endpoint.reply_path_note` says `reply path unavailable: ...`. The doctor's `agy reply path` and `codex reply path` lines say whether the poller would read those lanes.

## Still stuck

Run a hook with `OPENPROJECTS_HOOK_LOG=<file>` to see what it did. The reference has a longer [Troubleshooting](../reference.md#troubleshooting) section and the [known limits](../reference.md#limits-and-known-gaps).
