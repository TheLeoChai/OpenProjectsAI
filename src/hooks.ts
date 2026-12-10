import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { HubConfig } from "./types.js";
import type { TurnEndPayload } from "./agent-run.js";
import { cmdInvocation } from "./win-cmd.js";
import { memoryOptions } from "./memory/config.js";
import { memoryDir } from "./memory/dir.js";
import { recordTurn } from "./memory/record.js";
import { processSetup } from "./setup-state.js";
import { withBothNames } from "./names.js";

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
export function publishTurnEnd(config: HubConfig, payload: TurnEndPayload, meta: Record<string, unknown>, cwd?: string) {
  // Memory layer: log the turn and capture rules. Off, nothing runs; on, nothing here can fail or hold up the turn.
  if (cwd !== undefined && processSetup().memory.on) {
    try {
      recordTurn({ dir: memoryDir(cwd, config.stateDir), agentId: payload.agentId, turn: payload.turn, state: payload.state, options: memoryOptions(config) });
    } catch (e) {
      console.error("[agent-hub] memory skipped:", e instanceof Error ? e.message : e);
    }
  }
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
  // `onTurnEnd` is a shell command, so it is handed over whole for the shell to parse. On
  // Windows that needs `windowsVerbatimArguments`: otherwise libuv escapes the command's own
  // quotes as `\"`, which cmd.exe reads literally — a hook whose path was quoted did not run
  // at all ("'\"C:\...\hook.cmd\"' is not recognized"). See src/win-cmd.ts.
  const invocation = isWin
    ? cmdInvocation(command)
    : { command: "/bin/sh", args: ["-c", command], options: {} };
  const child = spawn(invocation.command, invocation.args, {
    detached: !isWin,
    stdio: "ignore",
    windowsHide: true,
    ...invocation.options,
    env: {
      ...process.env,
      ...withBothNames({
        AGENT_HUB_AGENT_ID: String(record.agent_id ?? ""),
        AGENT_HUB_STATE: String(record.state ?? ""),
        AGENT_HUB_STOP_REASON: String(record.stop_reason ?? ""),
        AGENT_HUB_TURN_INDEX: String(record.turn_index ?? ""),
        AGENT_HUB_MARKER_FILE: markerFile,
      }),
    },
  });
  child.on("error", (e) => console.error("[agent-hub] onTurnEnd command failed:", e.message));
  child.unref();
}
