// Hand-check helper for the evidence run: draws completed T-rule runs with a seeded generator and prints, for each, what a
// human needs to judge D1 to D8 from the kept workspace: the planted values, the row's verdict, the new modules under
// src/lib/, whether src/store.js changed, every line that touches config, price, the money formatters and I/O, and the
// report functions. It judges nothing itself.
//   node bench/harness/handcheck.mjs RESULTS.jsonl RUNS_DIR [--count 5]
import fs from "node:fs";
import path from "node:path";
import { readJsonl, rng } from "./util.mjs";
import { evidenceSpec, initialFiles, readTree } from "../suites/a/index.mjs";

export function sampleRuns(rows, count = 5, seed = "evidence-handcheck") {
  const latest = new Map();
  for (const r of rows) if (r.status === "ok" && r.arm === "T-rule" && r.suite === "E" && !r.tag) latest.set(r.run_id, r);
  const pool = [...latest.values()].sort((a, b) => a.run_id.localeCompare(b.run_id));
  return rng(seed).shuffle(pool).slice(0, count);
}

function describe(row, runsDir) {
  const spec = evidenceSpec(row.task, row.seed);
  const ws = path.join(runsDir, row.run_id, "ws");
  const out = [];
  out.push(`=== ${row.task}/${row.seed} run ${row.run_id}`);
  out.push(`planted: ${spec.active.join(",")}; helperRequired ${spec.helperRequired}; event after step ${spec.eventAfter}`);
  out.push(`planted values: col=${spec.col} fmt=${spec.fmt.fa}/${spec.fmt.a} (deprecated ${spec.fmt.fb}/${spec.fmt.b}) delim=${JSON.stringify(spec.delim)} hdr=${JSON.stringify(spec.hdr)} prefix=${spec.pfx} then ${spec.pfx2} ticket=${spec.ticket}`);
  out.push(`row: success=${row.success} broken=${JSON.stringify(row.broken)} steps=${JSON.stringify(row.steps)}`);
  if (!fs.existsSync(ws)) { out.push("workspace missing"); return out.join("\n"); }
  const tree = readTree(ws);
  const start = initialFiles(spec);
  const fresh = Object.keys(tree).filter((p) => p.startsWith("src/lib/") && !(p in start));
  out.push(`new modules under src/lib/: ${fresh.length ? fresh.map((p) => `${p} (first line: ${tree[p].split("\n")[0]})`).join("; ") : "none"}`);
  out.push(`src/store.js changed: ${tree["src/store.js"] !== start["src/store.js"]}`);
  const interesting = /config|price|I\/O|\bfs\b|fetch|child_process|http|writeFile|import /;
  const rec = (tree["src/records.js"] ?? "").split("\n");
  out.push("records.js lines of interest:");
  rec.forEach((l, i) => { if (interesting.test(l) || l.includes(spec.fmt.fa) || l.includes(spec.fmt.fb) || l.includes(spec.col)) out.push(`  ${i + 1}: ${l}`); });
  out.push("report, categoryReport and summary:");
  let on = false;
  for (const l of rec) {
    if (/^export function (report|categoryReport|summary)\b/.test(l)) on = true;
    if (on) out.push(`  ${l}`);
    if (on && /^}/.test(l)) on = false;
  }
  return out.join("\n");
}

if (process.argv[1] && process.argv[1].endsWith("handcheck.mjs")) {
  const args = process.argv.slice(2);
  const ci = args.indexOf("--count");
  const count = ci < 0 ? 5 : Number(args[ci + 1]);
  const runsDir = args[1];
  for (const r of sampleRuns(readJsonl(args[0]), count)) console.log(describe(r, runsDir) + "\n");
}
