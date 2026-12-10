// Metrics logger: one JSONL row per model call, appended as it happens so a partial run keeps its rows.
import fs from "node:fs";
import path from "node:path";

export const ROLES = ["agent", "worker", "compaction", "restore"];
export const ROW_FIELDS = [
  "run_id", "ts", "step", "role", "harness", "model", "cli_version", "ok",
  "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
  "cost_usd", "wall_ms", "injected_bytes",
];

export function createLogger(file, base = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return {
    file,
    log(row) {
      if (!ROLES.includes(row.role)) throw new Error(`unknown role: ${row.role}`);
      const full = { ts: new Date().toISOString(), ...base, ...row };
      for (const f of ROW_FIELDS) if (!(f in full)) throw new Error(`log row missing field: ${f}`);
      fs.appendFileSync(file, JSON.stringify(full) + "\n");
      return full;
    },
  };
}

export const readRows = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
