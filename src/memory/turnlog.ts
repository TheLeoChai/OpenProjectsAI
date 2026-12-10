import fs from "node:fs";
import path from "node:path";
import { redactChunked } from "./redact.js";

export interface TurnLine {
  at: string;
  agent_id: string;
  turn: number;
  state: string;
  stop_reason?: string;
  prompt: string;
  reply: string;
  usage?: unknown;
}

/** Redact every string inside a value, however deep, so no field can carry a secret to disk. */
export function redactDeep(v: unknown): unknown {
  if (typeof v === "string") return redactChunked(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)]));
  return v;
}

/** Append one JSON line to `<dir>/<file>`, redacted. A line is one write, so a reader never sees half of one. */
export function appendLine(dir: string, file: string, row: object): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, file), `${JSON.stringify(redactDeep(row))}\n`);
}

/** One line per finished turn in `<dir>/turns.jsonl`: the prompt and the reply, redacted. Tool output is not logged. */
export function appendTurn(dir: string, turn: TurnLine): void {
  appendLine(dir, "turns.jsonl", turn);
}
