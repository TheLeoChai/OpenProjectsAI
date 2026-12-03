#!/usr/bin/env node
// Codex `notify` program (config.toml: notify = ["node", "<this file>"]). Codex runs it after every
// turn with one JSON argument: {"type":"agent-turn-complete","thread-id","turn-id","cwd",
// "last-assistant-message",...}. It tells the daemon the turn ended, so a thread nobody at the hub
// started still produces a turn_end. The Stop hook reports the same turn under the same event id,
// so a thread with both installed is reported once.
import { daemonCall, isAttended, ownerPid, parseJson } from "./daemon-client.mjs";

async function report(payload) {
  const threadId = payload["thread-id"];
  const body = {
    event: "turn_end",
    provider: "codex",
    provider_session_id: threadId,
    last_assistant_message: typeof payload["last-assistant-message"] === "string" ? payload["last-assistant-message"] : undefined,
    event_id: payload["turn-id"] ? `codex:${payload["turn-id"]}` : undefined,
  };
  const r = await daemonCall("POST", "/v1/notify", body);
  if (r?.status === 404 && r.json?.error?.startsWith("unknown session")) {
    const pid = ownerPid();
    const reg = await daemonCall("POST", "/v1/sessions/register", {
      session_id: threadId,
      provider_session_id: threadId,
      cli_type: "codex",
      provider: "codex",
      cwd: payload.cwd ?? null,
      status: "idle",
      adapter_pid: pid ?? null,
      channel_type: "codex_queue",
      channel_endpoint: { thread_id: threadId, ...(pid ? { pid } : {}), ...(process.env.AGENT_HUB_CODEX_APP_SERVER ? { app_server: process.env.AGENT_HUB_CODEX_APP_SERVER } : {}) },
      human_attended: isAttended(),
    });
    if (reg) await daemonCall("POST", "/v1/notify", body);
  }
}

// Ends by letting the script finish: process.exit() during a closing fetch crashes Node on Windows
// (exit code 0xC0000409).
const payload = parseJson(process.argv[process.argv.length - 1] ?? "");
if (payload?.type === "agent-turn-complete" && payload["thread-id"]) await report(payload);
