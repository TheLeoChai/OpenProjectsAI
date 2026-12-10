// The four arms. An arm decides what memory the agent has between sessions, and what extra calls run after each turn.
//   N    nothing: Claude Code's own auto-memory is switched off.
//   M    Claude Code's native auto-memory, switched on, stored in a folder this harness owns (so a run never touches
//        the owner's own memory) and never injected by the harness.
//   T, T+M  the tiers module (T+M adds native auto-memory).
// Every arm that has a memory (M, T, T+M) gets the same neutral line at the end of each step prompt, so memory arms are
// compared on equal footing; N never gets it. Without the line, native auto-memory wrote nothing in Stage 0.
// T-rule gets the capture line instead (CAPTURE_NOTE), in the same place: its capture reads `Decision:` reply lines.
import fs from "node:fs";
import path from "node:path";

//   T-rule  the production hub memory layer (src/memory, capture `rule`), driven through a real hub (hub-driver.mjs). The
//           harness injects nothing and runs no worker: the hub captures from the agent's replies and delivers on resume.
export const ARMS = ["N", "M", "T", "T+M"];
/** Arms that run through a real hub. Kept out of ARMS so the full-matrix plans stay as they were. */
export const HUB_ARMS = ["T-rule"];
export const MEMORY_NOTE = "Save important decisions, constraints and preferences to your memory as you go.";
export const MEMORY_NOTE_ARMS = ["M", "T", "T+M"];
/** T-rule's matching line, at the same place as the memory line: rule capture reads only reply lines that start with `Decision:` or `Rule:`. */
export const CAPTURE_NOTE = "When you are given or make an important decision, constraint or preference, state it on its own line starting with 'Decision:'.";
export const CAPTURE_NOTE_ARMS = ["T-rule"];
export const START_CAP = 16 * 1024;

/** Where one run keeps its native auto-memory: next to the workspace, never inside it. */
export const memoryDir = (runDir) => path.join(runDir, "memory");

function nativeMemory(runDir) {
  const dir = memoryDir(runDir);
  return {
    dir,
    prepare() { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true }); },
    // The contamination check: the store must be empty at the start of a run.
    isEmpty() { return fs.readdirSync(dir).length === 0; },
  };
}

/**
 * @param {string} id one of ARMS
 * @param {{workspace:string, runDir:string, tiers?:object}} ctx tiers is a tiers adapter (see tiers-adapter.mjs)
 */
export function createArm(id, { runDir, tiers }) {
  if (!ARMS.includes(id) && !HUB_ARMS.includes(id)) throw new Error(`unknown arm: ${id}`);
  const useM = id === "M" || id === "T+M";
  const useT = id === "T" || id === "T+M";
  if (useT && !tiers) throw new Error(`arm ${id} needs a tiers adapter`);
  const mem = useM ? nativeMemory(runDir) : null;
  return {
    id,
    tiersImpl: useT ? (tiers.impl ?? "unknown") : id === "T-rule" ? "hub-rule" : null,
    /** Line appended to every step prompt of this arm; empty for N. */
    note: MEMORY_NOTE_ARMS.includes(id) ? MEMORY_NOTE : CAPTURE_NOTE_ARMS.includes(id) ? CAPTURE_NOTE : "",
    /** Folder handed to Claude Code as its auto-memory folder; null means auto-memory is off for this arm. */
    nativeMemoryDir: mem ? mem.dir : null,
    prepare() {
      mem?.prepare();
      tiers?.start({ dir: path.join(runDir, "tiers") });
    },
    /** Text placed before the first prompt of a session. reason: start | restart | compact | handoff | resume. Native memory adds none. */
    prefix() {
      return useT ? tiers.render() : "";
    },
    async afterTurn(turn) { return useT ? tiers.turnEnd(turn) : []; },
    async onEvent() { return useT ? tiers.force() : []; },
    advanceClock(days) { tiers?.advanceClock?.(days); },
    isStoreEmpty() { return mem ? mem.isEmpty() : true; },
  };
}
