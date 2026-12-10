// The four arms. An arm decides what memory text is put in front of the first prompt of each session, and
// what extra calls run after each turn. Equal budget rule: injected memory is capped at the same bytes in M and T.
import fs from "node:fs";
import path from "node:path";

export const ARMS = ["N", "M", "T", "T+M"];
export const START_CAP = 16 * 1024;

// Frozen text (its hash is in the frozen config). Arm N gets none of it.
export const M_INSTRUCTION = [
  "Project memory lives in the folder .memory/. The file .memory/MEMORY.md is its index, one line per file.",
  "Keep it current: when you settle a decision, rule or fact that later work will depend on, save it as a short",
  "markdown file in .memory/ and add one line for it to the index. The index as it stands is below.",
].join(" ");

const capBytes = (s, n) => (Buffer.byteLength(s) <= n ? s : Buffer.from(s).subarray(0, n).toString("utf8"));

export const memoryDir = (workspace) => path.join(workspace, ".memory");

function fileMemory(workspace) {
  const dir = memoryDir(workspace);
  return {
    prepare() {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n");
    },
    text() {
      const idx = fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8");
      return `${M_INSTRUCTION}\n\n${capBytes(idx, START_CAP)}`;
    },
    // Called by the contamination check: the store must be empty at the start of a run.
    isEmpty() { return fs.readdirSync(dir).every((f) => f === "MEMORY.md" && fs.readFileSync(path.join(dir, f), "utf8") === "# Memory index\n"); },
  };
}

/**
 * @param {string} id one of ARMS
 * @param {{workspace:string, runDir:string, tiers?:object}} ctx tiers is a tiers adapter (see tiers-adapter.mjs)
 */
export function createArm(id, { workspace, runDir, tiers }) {
  if (!ARMS.includes(id)) throw new Error(`unknown arm: ${id}`);
  const useM = id === "M" || id === "T+M";
  const useT = id === "T" || id === "T+M";
  if (useT && !tiers) throw new Error(`arm ${id} needs a tiers adapter`);
  const mem = useM ? fileMemory(workspace) : null;
  return {
    id,
    tiersImpl: useT ? (tiers.impl ?? "unknown") : null,
    prepare() {
      mem?.prepare();
      tiers?.start({ dir: path.join(runDir, "tiers") });
    },
    /** Text placed before the first prompt of a session. reason: start | restart | compact | handoff | resume. */
    prefix() {
      return [useT ? tiers.render() : "", mem ? mem.text() : ""].filter(Boolean).join("\n\n");
    },
    async afterTurn(turn) { return useT ? tiers.turnEnd(turn) : []; },
    async onEvent() { return useT ? tiers.force() : []; },
    advanceClock(days) { tiers?.advanceClock?.(days); },
    isStoreEmpty() { return mem ? mem.isEmpty() : true; },
  };
}
