// Recompute cost_usd for result rows written before the cost fix. `claude -p --resume` reports total_cost_usd for the
// whole resumed session so far, and those rows summed it per call. A call's own cost is the report minus the previous
// report of the same session; a report lower than the one before it starts a new session. Calls that were priced from
// tokens (cost_basis "priced", e.g. arm T-rule) are left as they are. The raw file is never touched.
//   node bench/harness/recost.mjs ROWS.jsonl   ->  ROWS.recosted.jsonl next to it
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Returns a copy of the row with each reported call turned into its own cost, and the row and role totals rebuilt. */
export function recostRow(row) {
  if (!Array.isArray(row.calls) || !row.calls.length) return row;
  let running = null;
  const calls = row.calls.map((c) => {
    if (c.cost_basis !== "reported") return c;
    const own = running !== null && c.cost_usd >= running ? c.cost_usd - running : c.cost_usd;
    running = c.cost_usd;
    return { ...c, cost_usd: own, cost_usd_raw: c.cost_usd };
  });
  const by_role = Object.fromEntries(Object.entries(row.by_role ?? {}).map(([k, v]) => [k, { ...v, cost_usd: 0 }]));
  for (const c of calls) if (by_role[c.role]) by_role[c.role].cost_usd += c.cost_usd;
  return { ...row, cost_usd_raw: row.cost_usd, cost_usd: calls.reduce((a, c) => a + c.cost_usd, 0), by_role, calls, cost_fix: "per-call cost is the difference of the session's running total_cost_usd" };
}

export function recostFile(file) {
  const out = file.replace(/\.jsonl$/, ".recosted.jsonl");
  const rows = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  fs.writeFileSync(out, rows.map((r) => JSON.stringify(recostRow(r))).join("\n") + "\n", { flag: "wx" });
  return out;
}

if (import.meta.url === pathToFileURL(path.resolve(process.argv[1] ?? "")).href) {
  for (const f of process.argv.slice(2)) console.log(recostFile(path.resolve(f)));
}
