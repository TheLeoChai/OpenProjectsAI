export const CAPTURE_MODES = ["agent", "rule", "event", "turn"] as const;
export type CaptureMode = (typeof CAPTURE_MODES)[number];

/** What the hub config says about memory capture and compaction (HubConfig carries these two keys). */
export interface MemoryConfigInput {
  memoryCapture?: string;
  memoryCompactTokens?: number;
}

export interface MemoryOptions {
  /** Only `rule` is built. */
  capture: "rule";
  /** Context size, in tokens, at which a session is replaced by a fresh one seeded from the memory. 0 turns compaction off. */
  compactTokens: number;
}

/**
 * The memory options of a hub config. Capture defaults to `rule`; `agent`, `event` and `turn` are modes the pilot compares
 * and are not built yet, so naming one is an error that says so rather than a silent fallback.
 */
export function memoryOptions(cfg: MemoryConfigInput): MemoryOptions {
  const capture = cfg.memoryCapture ?? "rule";
  if (!(CAPTURE_MODES as readonly string[]).includes(capture)) {
    throw new Error(`memory capture "${capture}" is not a mode: use agent, rule, event or turn`);
  }
  if (capture !== "rule") throw new Error(`memory capture "${capture}" is not built yet; only "rule" is implemented`);
  const n = cfg.memoryCompactTokens;
  if (n !== undefined && (!Number.isFinite(n) || n < 0)) throw new Error(`memoryCompactTokens must be 0 or more, not ${n}`);
  return { capture, compactTokens: Math.floor(n ?? 0) };
}
