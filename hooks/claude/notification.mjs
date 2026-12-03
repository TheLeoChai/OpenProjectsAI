#!/usr/bin/env node
// Notification hook: the session is blocked on a human (a permission prompt, a question). Reports
// `waiting_input` to the daemon so a subscriber is told at once and a message for this session is
// held for the Stop-hook drain instead of being woken into a dialog. An idle prompt is not a block.
import { call, commsOn, daemonSessionId, daemonTarget, hubOwned, readStdin } from "./lib.mjs";

const BLOCKING = new Set(["permission_prompt", "agent_needs_input", "elicitation_dialog"]);

try {
  const input = await readStdin();
  if (input.session_id && !hubOwned() && BLOCKING.has(input.notification_type)) {
    const target = daemonTarget();
    if (await commsOn(target)) {
      await call(target, "POST", "/v1/notify", {
        event: "waiting_input",
        session_id: daemonSessionId(input.session_id),
        provider: "claude",
        provider_session_id: input.session_id,
        pid: Number(process.env.CLAUDE_PID) || undefined,
        last_assistant_message: typeof input.message === "string" ? input.message : undefined,
        event_id: `${input.session_id}:${input.notification_type}:${input.prompt_id ?? Date.now()}`,
      });
    }
  }
} catch {
  // A hook never fails a session.
}
// Exit by draining, not process.exit(): Node on Windows can crash (0xC0000409) when told to exit with sockets still closing.
process.exitCode = 0;
