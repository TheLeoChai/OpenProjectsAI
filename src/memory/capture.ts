import crypto from "node:crypto";
import type { AddEntry } from "./types.js";

/** A line of the reply that starts, after an optional bullet, with `decision:` or `rule:`. */
const RULE_LINE = /^\s*(?:[-*]\s+)?(?:decision|rule)\s*:\s*(.+?)\s*$/i;
const MAX_TEXT = 400;

/**
 * Notes an agent's own reply states as decisions or rules. Only the reply text is read: the caller passes nothing else,
 * so a line planted in a prompt, a tool's output or a file the agent read is never captured. Ids come from the text, so
 * the same line in a retried turn replaces itself instead of adding twice.
 */
export function ruleCapture(reply: string, turn: number): AddEntry[] {
  const out: AddEntry[] = [];
  const seen = new Set<string>();
  for (const raw of reply.split(/\r\n|\r|\n/)) {
    const m = RULE_LINE.exec(raw);
    if (!m) continue;
    const text = m[1].slice(0, MAX_TEXT);
    const id = `r-${crypto.createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 12)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, text, source: "rule", turn });
  }
  return out;
}
