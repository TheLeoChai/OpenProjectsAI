# 3. A cloud session

Goal: start one cloud session (a "lane") on Claude, Antigravity or Codex Cloud, and get its reply back as a notice, without a tunnel.

What is tested live: Claude lanes (start, reply, follow-up) and Antigravity lanes on Windows (start, reply, follow-up). Codex Cloud lanes are built and covered by tests, but have not been run against a live Codex Cloud task, because they need an environment id.

## Prerequisites

- [Guide 2](02-two-agents-talking.md) works for you. The reply poller needs `AGENT_HUB_COMMS=1`.
- One of:
  - Claude: a Claude account that trusts the folder you summon from.
  - Antigravity: `agy` signed in, on Windows. The reply poller reads agy lanes on Windows only.
  - Codex Cloud: a Codex Cloud environment id, created at https://chatgpt.com/codex/settings/environments.

Two of the reply paths use APIs that the vendors do not document. Claude lanes are read from Anthropic's sessions API, the one `claude --teleport` calls. Antigravity lanes are read and written through agy's remote agent API at `aicode.googleapis.com`, worked out from the agy binary and its traffic. Either may change or be blocked without notice. Codex lanes use the documented `codex cloud` commands.

## Steps

1. Turn on remote access for the daemon. Add `AGENT_HUB_REMOTE=1` next to `AGENT_HUB_COMMS=1` in the agent-hub MCP entry's `env` (see guide 2, step 1). Then stop the running daemon and restart your CLI, as in guide 2, steps 2 and 3. Check:

   ```
   curl http://127.0.0.1:8786/v1/health
   ```

   `"comms": true` and a `cloud_poll` list that names your provider mean the poller will read your lane. `cloud_poll` names `antigravity` only on Windows.

2. Run the doctor in a terminal, from the hub's checkout, with the same switches:

   ```bash
   AGENT_HUB_REMOTE=1 AGENT_HUB_COMMS=1 node dist/cloud/cli.js doctor
   ```

   In PowerShell, set them first: `$env:AGENT_HUB_REMOTE = "1"; $env:AGENT_HUB_COMMS = "1"`.

   Without `--read-only` the doctor runs `agy usage` to check the agy sign-in. Read each `WARN` and `FAIL` line. The ones about remote callers, `cloudflared`, the tunnel and the GitHub relay secret do not matter for this guide. With no remote callers the doctor prints `FAIL remote callers` and exits 1; that is expected here.

3. Meet your provider's precondition.

   - Codex Cloud: set `cloud.codex.environment_id` in `~/.agent-hub/config.json`, or `AGENT_HUB_CODEX_CLOUD_ENV`, or pass `--env <id>` to the summon.
   - Antigravity: if the doctor says agy is not signed in, run `agy acp --login`.
   - Claude: the summon checks folder trust itself and prints the command to run if needed.

4. Let the summon register the lane with the daemon. It does that only when it knows the daemon's address and token. In the same terminal:

   ```bash
   export AGENT_HUB_DAEMON_URL=http://127.0.0.1:8786
   export AGENT_HUB_DAEMON_TOKEN="$(cat ~/.agent-hub/daemon.token)"
   ```

   In PowerShell:

   ```powershell
   $env:AGENT_HUB_DAEMON_URL = "http://127.0.0.1:8786"
   $env:AGENT_HUB_DAEMON_TOKEN = Get-Content "$HOME\.agent-hub\daemon.token"
   ```

5. Summon a lane. From a checkout of the repository the lane should work on:

   ```bash
   node dist/cloud/cli.js summon --provider claude --task "Reply with the word PONG and nothing else." --callback none
   ```

   Use `--provider antigravity` or `--provider codex` for the others. For a second Claude account add `--account example`. `--callback none` tells the lane not to call the hub back, which needs a tunnel.

6. Watch the lane from your CLI. The summon prints JSON with a `session_id` like `cloud-1a2b3c4d`. Ask your CLI:

   ```
   Call agent_notify with agent "session:cloud-1a2b3c4d" and events ["turn_end", "done", "failed"].
   ```

7. Wait about a minute, then:

   ```
   Call session_inbox and show me the result.
   ```

8. For Claude or Antigravity, send a follow-up:

   ```
   Call agent_send with to "session:cloud-1a2b3c4d" and message "Now reply with PING."
   ```

   The reply arrives the same way as in step 7.

## What you should see

- Step 5 prints JSON with `"ok": true`, the `session_id` and the provider's cloud session id.
- Step 7 shows a notice from the lane. Its "Last message" is the reply. Claude and Antigravity lanes send `turn_end`. A finished Codex Cloud task sends `completed` with its title, diff summary and task URL, and the lane ends.
- Step 8 gives a second notice with the new reply.

The live tests of the reply poller subscribed the parent through the daemon directly. Subscribing with `agent_notify` from your CLI, as in step 6, uses the same daemon route but has not been run live yet.

## If it does not work

- `remote access is off. Turn it on with AGENT_HUB_REMOTE=1 or remoteMcp.enabled in the config file before summoning cloud sessions.` Set `AGENT_HUB_REMOTE=1` in the terminal that runs the summon.
- `remote access is switched off (remote.off exists): nothing is summoned while it does`. The kill switch file is there. The doctor's `kill switch` line names it. Remove it only if you put it there on purpose and now want remote access back.
- `Codex Cloud needs an environment id and none is configured. ...` Step 3.
- `agy is not signed in (...): a person must run `agy acp --login` (Google sign-in in the terminal, then it exits), then summon again`. Run `agy acp --login`.
- `Claude account "main" does not trust <folder>. ...` Run the command it prints once, choose "Yes, I trust this folder", then `/exit`.
- The summon worked but no notice comes. Check that step 4 was done before the summon (the JSON should have a `session_id`), that `cloud_poll` in the health answer names your provider, and that you subscribed in step 6. If the vendor API changed, the daemon logs one warning and the lane's `channel_endpoint.reply_path_note` says "reply path unavailable: ...". `session_list` shows the lane.
- `agent_send` to a Codex Cloud lane fails with `Codex Cloud tasks do not accept follow-ups: ...`. That is by design. Summon a new lane with the message.

The full rules, timings and switches are in [Cloud sessions](../reference.md#cloud-sessions-summon) and [Replies without a tunnel](../reference.md#replies-without-a-tunnel).
