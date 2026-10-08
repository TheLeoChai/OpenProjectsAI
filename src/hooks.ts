import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HubConfig } from "./types.js";
import type { TurnEndPayload } from "./agent-run.js";

/**
 * Fan out a completed turn to every out-of-band channel that is configured.
 *
 * An MCP server cannot spontaneously wake its client, so completion is
 * published three ways and the orchestrator picks whichever it can consume:
 *
 *  1. a marker file per turn (pollable by `/loop` or a Claude Code hook)
 *  2. a shell command (`onTurnEnd`) — the closest thing to a real callback
 *  3. an HTTP webhook (`webhookUrl`)
 *
 * The in-band path (`agent_wait` blocking until the turn ends) stays the
 * primary mechanism; these are for fire-and-forget dispatch.
 */
export function publishTurnEnd(config: HubConfig, payload: TurnEndPayload, meta: Record<string, unknown>) {
  const record = {
    agent_id: payload.agentId,
    state: payload.state,
    turn_index: payload.turn.index,
    stop_reason: payload.turn.stopReason,
    prompt: payload.turn.prompt,
    ...(payload.turn.promptSource ? { prompt_source: payload.turn.promptSource } : {}),
    text: payload.turn.text,
    error: payload.turn.error,
    usage: payload.turn.usage,
    ended_at: payload.turn.endedAt,
    ...(payload.turn.structuredRequested
      ? { structured: payload.turn.structured ?? null, structured_error: payload.turn.structuredError ?? null }
      : {}),
    ...meta,
  };

  const dir = path.join(config.stateDir, payload.agentId);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `turn-${payload.turn.index}.json`);
    fs.writeFileSync(file, JSON.stringify(record, null, 2));
    fs.writeFileSync(path.join(dir, "latest.json"), JSON.stringify(record, null, 2));
    if (config.onTurnEnd) runCommand(config.onTurnEnd, record, file);
  } catch (e) {
    // Never let a notification failure take down a live agent session.
    console.error("[agent-hub] turn-end marker failed:", e);
  }

  if (config.webhookUrl) {
    void fetch(config.webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(record),
    }).catch((e) => console.error("[agent-hub] webhook failed:", e));
  }
}

function runCommand(command: string, record: Record<string, unknown>, markerFile: string) {
  const isWin = process.platform === "win32";
  const shell = isWin ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
  const args = isWin ? ["/c", command] : ["-c", command];
  const child = spawn(shell, args, {
    detached: !isWin,
    stdio: "ignore",
    windowsHide: true,
    env: {
      ...process.env,
      AGENT_HUB_AGENT_ID: String(record.agent_id ?? ""),
      AGENT_HUB_STATE: String(record.state ?? ""),
      AGENT_HUB_STOP_REASON: String(record.stop_reason ?? ""),
      AGENT_HUB_TURN_INDEX: String(record.turn_index ?? ""),
      AGENT_HUB_MARKER_FILE: markerFile,
    },
  });
  child.on("error", (e) => console.error("[agent-hub] onTurnEnd command failed:", e.message));
  child.unref();
}
