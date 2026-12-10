#!/usr/bin/env node
// Command line entry. Claude Code is the only active harness; the Codex adapter is disabled and untested.
//   node bench/harness/main.mjs smoke   --out DIR [--arm N|M|T-rule] [--event restart|compact] [--task stock] [--seed 1]
//   node bench/harness/main.mjs stage0  --out DIR --approved [--keep-runs]
//   node bench/harness/main.mjs stage1  --out DIR --reuse STAGE0_RESULTS.jsonl --approved [--keep-runs] [--t-restart cold|resume]
//        --t-restart defaults to cold (a new agent and session, like N and M; `resume` keeps the session history and is only an option).
//        6 T-rule runs through a real hub; the Stage 0 N and M rows are copied from --reuse (read only) into DIR/results.jsonl.
//        Needs `npm run build` first (the hub is dist/index.js), an --out folder outside any git repository, and
//        CLAUDE_CONFIG_DIR unset to run on the main account.
//   node bench/harness/main.mjs run     --out DIR --approved [--pilot] [--suites A,C,D] [--arms N,M] [--concurrency 2]
//   node bench/harness/main.mjs analyze --rows results.jsonl [--out verdict.md]
// `stage0` and `run` refuse to start without --approved: a batch costs real usage and needs the owner's go-ahead.
// Concurrency is capped at the frozen `caps.maxConcurrency` (2), whatever --concurrency says.
import fs from "node:fs";
import path from "node:path";
import { invoke, cliVersion, DISABLED_HARNESSES } from "./cli.mjs";
import { loadFrozen, configHash } from "./frozen.mjs";
import { expandPlans, canaryPlans, runBatch, stage0Plans, stage1Plans, reusedRows, runTable } from "./batch.mjs";
import { loadTiers } from "./tiers-adapter.mjs";
import { runId } from "./runner.mjs";
import { analyzeFile } from "./analyze.mjs";
import { startHub, closeAllHubs } from "./hub-driver.mjs";
import { appendJsonl, readJsonl } from "./util.mjs";
import { EVIDENCE, evidenceConfig, batchPlans, calibrationPlans, distinctInstances, pairList, pairListHash, selfTestInstance, lookReport, decide, totalSpend } from "./evidence.mjs";

// Ctrl+C or a kill must not leave a hub or its detached session daemon running on a port.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => { closeAllHubs().finally(() => process.exit(sig === "SIGINT" ? 130 : 143)); });
}

const args = process.argv.slice(2);
const cmd = args.shift();
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i < 0 ? dflt : (args[i + 1]?.startsWith("--") || args[i + 1] === undefined ? true : args[i + 1]); };
const list = (v, d) => (typeof v === "string" ? v.split(",") : d);

function assertActive(cfg, harnesses) {
  for (const h of harnesses) {
    if (!cfg.harnesses[h]) throw new Error(`unknown harness: ${h}`);
    if (DISABLED_HARNESSES.has(h) || cfg.harnesses[h].disabled) throw new Error(`the ${h} harness is disabled and untested in this release`);
  }
}

async function deps(cfg, harnesses) {
  assertActive(cfg, harnesses);
  const make = await loadTiers();
  const cliVersions = Object.fromEntries(harnesses.map((h) => [h, cliVersion(h)]));
  for (const h of harnesses) {
    if (cliVersions[h] !== cfg.harnesses[h].cli && !opt("allow-version-drift", false)) throw new Error(`${h} CLI is "${cliVersions[h]}", the frozen config pins "${cfg.harnesses[h].cli}"`);
  }
  const restartMode = String(opt("t-restart", cfg.tRule.restartMode));
  if (!["resume", "cold"].includes(restartMode)) throw new Error("--t-restart resume|cold");
  return { cfg, invoke, tiersFactory: make, hubFactory: (o) => startHub({ ...o, restartMode }), cliVersions, configHash: configHash(cfg), refuseStubTiers: true, keepRuns: !!opt("keep-runs", false) };
}

const report = (out, r) => {
  const table = runTable(readJsonl(path.join(out, "results.jsonl")));
  fs.writeFileSync(path.join(out, "summary.txt"), `${table}\n`);
  console.log(table);
  console.log(JSON.stringify(r));
  if (r.aborted) process.exitCode = 3;
};

if (cmd === "smoke") {
  const cfg = loadFrozen();
  const harness = String(opt("harness", "claude"));
  const arm = String(opt("arm", "N"));
  if (!["N", "M", "T-rule"].includes(arm)) throw new Error("--arm N|M|T-rule");
  const plan = { suite: "A", task: opt("task", "stock"), seed: Number(opt("seed", 1)), repeat: 0, arm, harness, event: opt("event", "restart") };
  plan.id = runId(plan);
  const out = path.resolve(String(opt("out")));
  report(out, await runBatch({ plans: [plan], outDir: out, deps: await deps(cfg, [harness]) }));
} else if (cmd === "stage0") {
  if (!opt("approved", false)) throw new Error("refusing to run: pass --approved once the owner has approved this batch");
  const cfg = loadFrozen();
  const out = path.resolve(String(opt("out")));
  report(out, await runBatch({ plans: stage0Plans(cfg), outDir: out, deps: await deps(cfg, [cfg.stage0.harness]), concurrency: cfg.stage0.concurrency }));
} else if (cmd === "stage1") {
  if (!opt("approved", false)) throw new Error("refusing to run: pass --approved once the owner has approved this batch");
  const cfg = loadFrozen();
  const out = path.resolve(String(opt("out")));
  const reuse = opt("reuse", false);
  if (typeof reuse !== "string") throw new Error("--reuse STAGE0_RESULTS.jsonl is required: Stage 1 reads the Stage 0 N and M rows from there");
  const results = path.join(out, "results.jsonl");
  fs.mkdirSync(out, { recursive: true });
  const fresh = reusedRows(cfg, readJsonl(path.resolve(reuse)), readJsonl(results));
  for (const r of fresh) appendJsonl(results, r);
  console.log(`reused ${fresh.length} Stage 0 rows (${cfg.stage1.reuseArms.join(", ")}) from ${path.basename(path.resolve(reuse))}`);
  report(out, await runBatch({ plans: stage1Plans(cfg), outDir: out, deps: await deps(cfg, [cfg.stage1.harness]), concurrency: Number(opt("concurrency", cfg.stage1.concurrency)) }));
} else if (cmd === "run") {
  if (!opt("approved", false)) throw new Error("refusing to run: pass --approved once the owner has approved this batch");
  const cfg = loadFrozen();
  const harnesses = list(opt("harnesses"), cfg.activeHarnesses);
  assertActive(cfg, harnesses);
  const plans = expandPlans(cfg, { suites: list(opt("suites"), ["A", "C", "D"]), arms: list(opt("arms"), cfg.arms), harnesses, pilot: !!opt("pilot", false) });
  const canary = { start: harnesses.flatMap((h) => canaryPlans(cfg, h, "canary-start")), end: harnesses.flatMap((h) => canaryPlans(cfg, h, "canary-end")) };
  const out = path.resolve(String(opt("out")));
  report(out, await runBatch({ plans, outDir: out, deps: await deps(cfg, harnesses), concurrency: Number(opt("concurrency", 1)), canary }));
} else if (cmd === "evidence-check") {
  // Distinct instances, the pair list hash and (with --selftest) the grader self-test of every instance in the pair list.
  console.log(JSON.stringify({ ...distinctInstances(), pairListHash: pairListHash() }));
  if (opt("selftest", false)) {
    let failed = 0;
    for (const p of pairList()) {
      const r = selfTestInstance(p.task, p.seed, { each: p.index % 3 === 0 });
      if (r.errors.length) failed++;
      console.log(`${r.errors.length ? "FAIL" : "ok  "} ${p.task}/${p.seed} planted ${r.planted.join(",")}${r.errors.length ? ` :: ${r.errors.join(" | ")}` : ""}`);
    }
    console.log(`self-test: ${pairList().length - failed} of ${pairList().length} instances pass`);
    if (failed) process.exitCode = 1;
  }
} else if (cmd === "evidence-calibrate" || cmd === "evidence-batch") {
  if (!opt("approved", false)) throw new Error("refusing to run: pass --approved once the owner has approved this batch");
  if (process.env.CLAUDE_CONFIG_DIR) throw new Error("CLAUDE_CONFIG_DIR is set: the evidence runs use the main account, so unset it first");
  const base = loadFrozen();
  const calibrating = cmd === "evidence-calibrate";
  const cfg = evidenceConfig(base, { allowUnpriced: calibrating });
  const out = path.resolve(String(opt("out")));
  const results = path.join(out, "results.jsonl");
  const k = Number(opt("batch", 0));
  if (!calibrating && !(k >= 1 && k <= EVIDENCE.looks)) throw new Error(`--batch 1..${EVIDENCE.looks}`);
  const plans = calibrating ? calibrationPlans() : batchPlans(k);
  const d = await deps(cfg, ["claude"]);
  d.keepRuns = true; // the run folders are kept: the T-rule hand check reads them
  const budget = { capUsd: EVIDENCE.budgetUsd, spent: () => totalSpend(readJsonl(results)) };
  report(out, await runBatch({ plans, outDir: out, deps: d, concurrency: EVIDENCE.concurrency, budget }));
  console.log(`recorded spend ${totalSpend(readJsonl(results)).toFixed(3)} of ${EVIDENCE.budgetUsd} USD`);
} else if (cmd === "evidence-analyze") {
  const look = Number(opt("look", 1));
  const rows = readJsonl(String(opt("rows")));
  const r = lookReport(rows, look);
  const spent = totalSpend(rows);
  const mu = r.sec["T-rule"].costMean + r.sec.N.costMean + r.sec.M.costMean;
  const d = decide({ look, n: r.n, h1: r.ev.h1, h2: r.ev.h2, spentUsd: spent, nextBatchUsd: 1.25 * mu * EVIDENCE.batchSize });
  const text = `${r.text}\nRecorded spend ${spent.toFixed(2)} USD. Decision: ${d.stop ? "STOP" : "CONTINUE"}, ${d.reason}.\n`;
  if (opt("out")) fs.writeFileSync(String(opt("out")), text); else console.log(text);
} else if (cmd === "analyze") {
  const text = analyzeFile(String(opt("rows")));
  if (opt("out")) fs.writeFileSync(String(opt("out")), text); else console.log(text);
} else {
  console.error("usage: main.mjs smoke|stage0|run|analyze (see the header of this file)");
  process.exitCode = 2;
}
