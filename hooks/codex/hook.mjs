#!/usr/bin/env node
// Codex hook for the communication contract (comms-contract.md 2.2, WP4). One script for the
// three events it is installed on; the event name is argv[2]:
//
//   SessionStart       register the thread with the daemon (channel codex_queue, pid, cwd, attended or not)
//   Stop               report turn_end, then drain the thread's inbox: queued messages come back as
//                      `{"decision":"block","reason":...}`, which Codex runs as the next prompt
//   PermissionRequest  report waiting_input
//
// The thread id is the daemon's session id for a Codex session, so the drain route needs no lookup.
// Fail open: whatever goes wrong, print nothing and exit 0.
import { daemonCall as call, HOOK_BUDGET_MS, isAttended, ownerPid, parseJson, readStdin } from "./daemon-client.mjs";

// Every call shares one deadline, so the whole hook ends inside its 15 s timeout whatever the daemon does.
const deadline = Date.now() + HOOK_BUDGET_MS;
const daemonCall = (method, route, body) => call(method, route, body, { deadline });

const event = process.argv[2];
const input = parseJson(await readStdin()) ?? {};
const threadId = input.session_id;
// Nothing to report without an event and a thread. (Exits by letting the script end: calling
// process.exit() while a fetch is closing crashes Node on Windows, exit code 0xC0000409.)
const skip = !event || !threadId;

async function register(status) {
  // Not process.ppid: that is the short-lived launcher the hook runs under. See ownerPid.
  const pid = ownerPid();
  return daemonCall("POST", "/v1/sessions/register", {
    session_id: threadId,
    provider_session_id: threadId,
    cli_type: "codex",
    provider: "codex",
    model: input.model ?? null,
    cwd: input.cwd ?? null,
    status,
    // The Codex process itself, which liveness checks when no app-server answers; none registered if it is not found.
    adapter_pid: pid ?? null,
    host: null,
    channel_type: "codex_queue",
    channel_endpoint: {
      thread_id: threadId,
      ...(pid ? { pid } : {}),
      // The thread's rollout, so the channel can read it to confirm a message that arrived (codexConfirm).
      ...(typeof input.transcript_path === "string" ? { transcript_path: input.transcript_path } : {}),
      ...(process.env.AGENT_HUB_CODEX_APP_SERVER ? { app_server: process.env.AGENT_HUB_CODEX_APP_SERVER } : {}),
    },
    account: process.env.AGENT_HUB_CODEX_ACCOUNT ?? "main",
    human_attended: isAttended(),
  });
}

async function notify(eventName, extra = {}) {
  const body = { event: eventName, provider: "codex", provider_session_id: threadId, ...extra };
  let r = await daemonCall("POST", "/v1/notify", body);
  if (r?.status === 404 && r.json?.error?.startsWith("unknown session")) {
    // The thread started before the hook was installed, or the daemon came up later: register, then report.
    if (await register("idle")) r = await daemonCall("POST", "/v1/notify", body);
  }
  return r;
}

if (skip) {
  // no-op
} else if (event === "SessionStart") {
  await register("idle");
} else if (event === "PermissionRequest") {
  await notify("waiting_input");
} else if (event === "Stop") {
  await notify("turn_end", {
    last_assistant_message: typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined,
    event_id: input.turn_id ? `codex:${input.turn_id}` : undefined,
  });
  // A hook-continued turn ends in another Stop with stop_hook_active set: let it end rather than loop.
  if (input.stop_hook_active !== true) {
    const drained = await daemonCall("POST", `/v1/sessions/${encodeURIComponent(threadId)}/drain`, {});
    const messages = drained?.json?.messages ?? [];
    if (messages.length) {
      const reason = messages.map((m) => m.envelope).join("\n\n");
      await new Promise((resolve) => process.stdout.write(JSON.stringify({ decision: "block", reason }), resolve));
      // The hook has handed them to Codex; confirm so the daemon marks them acked. In parallel, so
      // N messages cost one round trip, not N, and bounded by the shared deadline.
      await Promise.all(messages.map((m) => daemonCall("POST", `/v1/messages/${encodeURIComponent(m.msg_id)}/ack`, {})));
    }
  }
}
