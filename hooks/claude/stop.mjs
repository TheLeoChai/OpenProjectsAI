#!/usr/bin/env node
// Stop hook: a turn of this Claude Code session ended.
//
// 1. Drain: if the daemon holds messages for this session that no live channel carried (it was busy,
//    or the socket was not usable), return them as {"decision":"block","reason":<envelope>} so the
//    session continues with them as its next input, then ack them. `stop_hook_active` guards the loop:
//    after a block Claude Code sets it, and this hook then drains nothing (the daemon wakes the
//    session through its socket instead).
// 2. Otherwise report the turn end to the daemon (POST /v1/notify), which updates the session row,
//    notifies subscribers and lets the daemon deliver whatever is queued for this session.
import fs from "node:fs";
import { call, commsOn, daemonSessionId, daemonTarget, hubOwned, readStdin, register, spillPath, transcriptShows } from "./lib.mjs";

async function main() {
  const input = await readStdin();
  if (!input.session_id || hubOwned()) return;
  const target = daemonTarget();
  if (!(await commsOn(target))) return;

  const sid = daemonSessionId(input.session_id);
  // A session that started before the hooks were installed has not registered yet; do it now.
  // A session in bypass mode says so, because Claude Code holds socket messages for it.
  const bypass = input.permission_mode === "bypassPermissions" ? { permission_mode: "bypassPermissions" } : undefined;
  const known = await call(target, "GET", `/v1/resolve?address=${encodeURIComponent(`session:${sid}`)}`);
  if (!known || known.status !== 200 || bypass) await register(target, input, bypass);

  if (input.stop_hook_active !== true) {
    const drained = await call(target, "POST", `/v1/sessions/${encodeURIComponent(sid)}/drain`, undefined, 4000);
    const messages = drained?.json?.messages ?? [];
    if (messages.length) {
      // The channel never writes a message to the socket twice, so a message it wrote that is only late may still be queued
      // here. If the transcript already shows it, the session has it: acknowledge it, do not hand it over a second time.
      const have = (m) => typeof input.transcript_path === "string" && transcriptShows(input.transcript_path, m.msg_id);
      const fresh = messages.filter((m) => !have(m));
      if (fresh.length) {
        // Written before the acks: if this process dies in between, the daemon still has them as delivered-not-acked.
        process.stdout.write(JSON.stringify({ decision: "block", reason: fresh.map((m) => m.envelope).join("\n\n") }) + "\n");
      }
      for (const m of messages) {
        await call(target, "POST", `/v1/messages/${encodeURIComponent(m.msg_id)}/ack`, undefined, 2000);
        // A drained message was handed over whole, so its spill file is not needed. One the session already has by the socket may
        // still be being read: it is left for the seven-day prune.
        if (fresh.includes(m)) fs.rmSync(spillPath(m.msg_id), { force: true });
      }
      if (fresh.length) return;
    }
  }

  await call(target, "POST", "/v1/notify", {
    event: "turn_end",
    session_id: sid,
    provider: "claude",
    provider_session_id: input.session_id,
    pid: Number(process.env.CLAUDE_PID) || undefined,
    last_assistant_message: typeof input.last_assistant_message === "string" ? input.last_assistant_message : undefined,
    // A retried hook is the same turn end, not a second one.
    event_id: `${input.session_id}:${input.prompt_id ?? Date.now()}`,
  });
}

try {
  await main();
} catch {
  // A hook never fails a session.
}
// Exit by draining, not process.exit(): Node on Windows can crash (0xC0000409) when told to exit with sockets still closing.
process.exitCode = 0;
