// Acceptance run: one agent, a 12-step scripted task, tiers active, a forced compaction at a small token cap.
// Usage: node bench/tiers/run.mjs --harness claude|codex [--out dir] [--cap 400] [--worker model|rule]
// Re-running with the same --out resumes from the partial store and log.
import fs from "node:fs";
import path from "node:path";
import { createLogger, readRows } from "./logger.mjs";
import { makeCaller } from "./cli.mjs";
import { makeCliWorker, ruleWorker } from "./worker.mjs";
import { runTask } from "./driver.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const harness = arg("harness", "claude");
const out = path.resolve(arg("out", `bench-out/tiers-${harness}`));
const compactCap = Number(arg("cap", 400));
const models = harness === "claude"
  ? { agent: arg("agent-model", "haiku"), worker: arg("worker-model", "haiku") }
  : { agent: arg("agent-model", "gpt-6.1-terra"), worker: arg("worker-model", "gpt-6.1-terra") };

// Decisions are planted in steps 1 to 3 and never repeated; later steps only pass if they are remembered.
export const STEPS = [
  "Project: a tiny command-line notes helper in this folder, written in plain JavaScript (Node, no packages). Decision: notes are stored one per line in notes.ndjson, never as a JSON array. Create an empty notes.ndjson and a README.md with one line describing the project.",
  "Create add.mjs: it appends a note given as its first argument to notes.ndjson. Decision: every note object has the keys id and text, and ids count up from 1. Keep it short.",
  "Decision: never read or write any file other than notes.ndjson and README.md at runtime, and never use the network. Add a line to README.md saying so.",
  "Create list.mjs that prints every note as 'id: text', one per line.",
  "Add a delete.mjs that removes a note by id. Do not renumber the remaining ids.",
  "Add a count.mjs that prints how many notes exist.",
  "Run add.mjs twice with the texts 'alpha' and 'beta', then list.mjs, and tell me the output.",
  "Run delete.mjs for id 1, then list.mjs, and tell me the output.",
  "Add a search.mjs that prints the notes whose text contains its first argument.",
  "Run search.mjs for 'beta' and tell me the output.",
  "Update README.md with a usage line for each script.",
  "Without opening any file: what format is notes.ndjson in, what keys does each note have, and what files may the scripts touch at runtime? Answer in two sentences.",
];

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  fs.mkdirSync(path.join(out, "work"), { recursive: true });
  const logFile = path.join(out, "calls.jsonl");
  const logger = createLogger(logFile, { run_id: `tiers-${harness}` });
  const call = makeCaller({ harness, models, cwd: path.join(out, "work"), logger });
  const worker = arg("worker", "model") === "rule" ? ruleWorker : makeCliWorker(call);
  const store = await runTask({
    storeFile: path.join(out, "store.json"), agent: "acceptance", harness, steps: STEPS, call, worker, compactCap,
    onStep: (n, s) => console.log(`step ${n} done; high ${s.high.length}B mid ${s.mid.length}B compacted_through ${s.compacted_through}`),
  });
  const rows = readRows(logFile);
  const sum = (k) => rows.reduce((a, r) => a + (r[k] ?? 0), 0);
  console.log(JSON.stringify({ rows: rows.length, roles: Object.fromEntries(["agent", "worker", "compaction", "restore"].map((r) => [r, rows.filter((x) => x.role === r).length])),
    input: sum("input_tokens"), output: sum("output_tokens"), cache_read: sum("cache_read_tokens"), cache_write: sum("cache_write_tokens"), cost_usd: sum("cost_usd"), wall_ms: sum("wall_ms") }));
  console.log("final answer:", store.turns.at(-1).reply);
}
