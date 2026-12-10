#!/usr/bin/env node
// Antigravity (`agy`) hook for the communication contract (comms-contract.md 2.3, WP4). argv[2] is
// the event it is installed on: SessionStart registers the conversation, Stop reports turn_end and
// drains the inbox. Per the docs, a Stop hook that outputs `"continue"` re-enters the execution
// loop with `reason` injected as a system message, and `continuationActive` is true on a turn the
// hook itself continued, so it is the loop guard.
//
// UNVERIFIED on the CLI (needs a signed-in agy; see docs/design/comms-contract.md 2.3): the exact
// stdin field names and the decision key. The reader below accepts the spellings the docs and the
// Gemini lineage use, and the fail-open rule means a mismatch costs a delivery, never the session.
import { daemonCall as call, HOOK_BUDGET_MS, isAttended, parseJson, readStdin } from "../codex/daemon-client.mjs";

const deadline = Date.now() + HOOK_BUDGET_MS;
const daemonCall = (method, route, body) => call(method, route, body, { deadline });

// The `"continue"` decision key is documented but not yet seen working on a signed-in agy. Until it
// is (set OPENPROJECTS_AGY_STOP_VERIFIED=1 after the live test in test/antigravity-channel.test.mjs),
// the hook does NOT ack what it hands over: a message agy ignored then stays leased to this hook and
// is delivered again when the lease runs out, instead of being marked acked and lost.
const ackVerified = process.env.AGENT_HUB_AGY_STOP_VERIFIED === "1";

const event = process.argv[2] ?? "Stop";
const input = parseJson(await readStdin()) ?? {};
const id = input.conversationId ?? input.conversation_id ?? input.session_id;
const skip = !id; // exits by letting the script end: process.exit() during a closing fetch crashes Node on Windows
const sessionId = `agy:${id}`;

async function register(status) {
  return daemonCall("POST", "/v1/sessions/register", {
    session_id: sessionId,
    provider_session_id: id,
    cli_type: "antigravity",
    provider: "antigravity",
    cwd: input.cwd ?? input.workspace ?? null,
    status,
    adapter_pid: process.ppid,
    channel_type: "hook_inbox",
    channel_endpoint: { conversation_id: id, pid: process.ppid },
    account: process.env.AGENT_HUB_AGY_ACCOUNT ?? "main",
    human_attended: isAttended(),
  });
}

if (skip) {
  // no-op
} else if (event === "SessionStart") {
  await register("idle");
} else if (event === "Stop") {
  const body = {
    event: "turn_end",
    provider: "antigravity",
    provider_session_id: id,
    pid: process.ppid,
    last_assistant_message: typeof input.lastAssistantMessage === "string" ? input.lastAssistantMessage : undefined,
    event_id: input.turnId ? `agy:${input.turnId}` : undefined,
  };
  let r = await daemonCall("POST", "/v1/notify", body);
  if (r?.status === 404 && r.json?.error?.startsWith("unknown session")) {
    if (await register("idle")) r = await daemonCall("POST", "/v1/notify", body);
  }
  if (input.continuationActive !== true) {
    const drained = await daemonCall("POST", `/v1/sessions/${encodeURIComponent(sessionId)}/drain`, {});
    const messages = drained?.json?.messages ?? [];
    if (messages.length) {
      const reason = messages.map((m) => m.envelope).join("\n\n");
      await new Promise((resolve) => process.stdout.write(JSON.stringify({ decision: "continue", reason }), resolve));
      if (ackVerified) await Promise.all(messages.map((m) => daemonCall("POST", `/v1/messages/${encodeURIComponent(m.msg_id)}/ack`, {})));
    }
  }
}
