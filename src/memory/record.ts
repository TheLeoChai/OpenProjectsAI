import type { Turn } from "../types.js";
import { ruleCapture } from "./capture.js";
import type { MemoryOptions } from "./config.js";
import { applyUpdate, readDoc, type MemoryDoc, type Result, type Update } from "./store.js";
import { logCall, contextTokens, type MetricRow } from "./metrics.js";
import { appendTurn, type TurnLine } from "./turnlog.js";

export interface RecordDeps {
  appendTurn: (dir: string, line: TurnLine) => void;
  logCall: (dir: string, row: MetricRow) => void;
  readDoc: (dir: string) => MemoryDoc;
  applyUpdate: (dir: string, u: Update, expect: number) => Promise<Result>;
}

const DEFAULTS: RecordDeps = { appendTurn, logCall, readDoc, applyUpdate };

export interface RecordInput {
  dir: string;
  agentId: string;
  turn: Turn;
  state: string;
  options: MemoryOptions;
}

const quietly = (what: string, fn: () => void) => {
  try {
    fn();
  } catch (e) {
    console.error(`[agent-hub] memory ${what} failed:`, e instanceof Error ? e.message : e);
  }
};

/**
 * What the memory layer does when a turn ends: append the turn to turns.jsonl, log one metric row, and (capture "rule") save
 * the decisions and rules the agent's reply states. It returns at once and never throws: the write that can wait (the
 * capture) is started and not awaited, and every failure is logged and dropped, so memory can never fail or slow a turn.
 */
export function recordTurn(input: RecordInput, deps: RecordDeps = DEFAULTS): void {
  const { dir, agentId, turn, state } = input;
  const reply = turn.text ?? "";
  const failed = Boolean(turn.error);
  quietly("turn log", () =>
    deps.appendTurn(dir, { at: turn.endedAt ?? new Date().toISOString(), agent_id: agentId, turn: turn.index, state, stop_reason: turn.stopReason, prompt: turn.prompt, reply, usage: turn.usage }),
  );
  let captured = 0;
  const entries = failed ? [] : ruleCapture(reply, turn.index);
  captured = entries.length;
  quietly("metrics", () =>
    deps.logCall(dir, {
      at: new Date().toISOString(),
      role: "agent",
      agent_id: agentId,
      turn: turn.index,
      context_tokens: contextTokens(turn.usage),
      usage: turn.usage,
      prompt_bytes: Buffer.byteLength(turn.prompt ?? ""),
      reply_bytes: Buffer.byteLength(reply),
      captured,
      ...(failed ? { error: true } : {}),
    }),
  );
  if (!entries.length) return;
  quietly("capture", () => {
    void save(dir, entries, deps).catch((e) => console.error("[agent-hub] memory capture failed:", e instanceof Error ? e.message : e));
  });
}

async function save(dir: string, entries: ReturnType<typeof ruleCapture>, deps: RecordDeps): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await deps.applyUpdate(dir, { add: entries, drop: [] }, deps.readDoc(dir).version);
    if (r.ok || r.error !== "stale") return;
  }
}
