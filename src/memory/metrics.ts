import { appendLine } from "./turnlog.js";

export type MetricRole = "agent" | "worker" | "compaction" | "restore";

export interface MetricRow {
  at: string;
  role: MetricRole;
  agent_id: string;
  turn?: number;
  [key: string]: unknown;
}

/** One line in `<dir>/metrics.jsonl`: what a call cost and what the memory did, tagged with the role that made it. */
export function logCall(dir: string, row: MetricRow): void {
  appendLine(dir, "metrics.jsonl", row);
}

/**
 * The context size a turn's usage reports, in tokens: the provider's `used` figure when it gives one, else the turn's
 * total, else its input counts added up. 0 when the usage says nothing.
 */
export function contextTokens(usage: unknown): number {
  if (!usage || typeof usage !== "object") return 0;
  const u = usage as Record<string, unknown>;
  const n = (k: string) => (typeof u[k] === "number" && Number.isFinite(u[k]) ? (u[k] as number) : 0);
  if (n("used") > 0) return n("used");
  if (n("totalTokens") > 0) return n("totalTokens");
  return n("inputTokens") + n("cachedReadTokens") + n("cachedWriteTokens");
}
