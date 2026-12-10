#!/usr/bin/env node
// Command line entry.
//   node bench/harness/main.mjs smoke  --harness claude|codex --out DIR [--event restart|compact] [--task stock] [--seed 1]
//   node bench/harness/main.mjs run    --out DIR --approved [--pilot] [--suites A,C,D] [--arms N,M] [--harnesses claude,codex] [--concurrency 4]
//   node bench/harness/main.mjs analyze --rows results.jsonl [--out verdict.md]
// `run` refuses to start without --approved: a full or pilot batch costs real usage and needs the owner's go-ahead.
import fs from "node:fs";
import path from "node:path";
import { invoke, cliVersion } from "./cli.mjs";
import { loadFrozen, configHash } from "./frozen.mjs";
import { expandPlans, canaryPlans, runBatch } from "./batch.mjs";
import { loadTiers } from "./tiers-adapter.mjs";
import { runId } from "./runner.mjs";
import { analyzeFile } from "./analyze.mjs";

const args = process.argv.slice(2);
const cmd = args.shift();
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i < 0 ? dflt : (args[i + 1]?.startsWith("--") || args[i + 1] === undefined ? true : args[i + 1]); };
const list = (v, d) => (typeof v === "string" ? v.split(",") : d);

async function deps(cfg, harnesses) {
  const make = await loadTiers();
  const cliVersions = Object.fromEntries(harnesses.map((h) => [h, cliVersion(h)]));
  for (const h of harnesses) {
    if (cliVersions[h] !== cfg.harnesses[h].cli && !opt("allow-version-drift", false)) throw new Error(`${h} CLI is "${cliVersions[h]}", the frozen config pins "${cfg.harnesses[h].cli}"`);
  }
  return { cfg, invoke, tiersFactory: make, cliVersions, configHash: configHash(cfg), refuseStubTiers: true, keepRuns: !!opt("keep-runs", false) };
}

if (cmd === "smoke") {
  const cfg = loadFrozen();
  const harness = opt("harness");
  if (!cfg.harnesses[harness]) throw new Error("--harness claude|codex");
  const plan = { suite: "A", task: opt("task", "stock"), seed: Number(opt("seed", 1)), repeat: 0, arm: "N", harness, event: opt("event", "restart") };
  plan.id = runId(plan);
  const out = path.resolve(String(opt("out")));
  const r = await runBatch({ plans: [plan], outDir: out, deps: await deps(cfg, [harness]) });
  console.log(JSON.stringify(r));
} else if (cmd === "run") {
  if (!opt("approved", false)) throw new Error("refusing to run: pass --approved once the owner has approved this batch");
  const cfg = loadFrozen();
  const harnesses = list(opt("harnesses"), ["claude", "codex"]);
  const plans = expandPlans(cfg, { suites: list(opt("suites"), ["A", "C", "D"]), arms: list(opt("arms"), cfg.arms), harnesses, pilot: !!opt("pilot", false) });
  const canary = { start: harnesses.flatMap((h) => canaryPlans(cfg, h, "canary-start")), end: harnesses.flatMap((h) => canaryPlans(cfg, h, "canary-end")) };
  const r = await runBatch({ plans, outDir: path.resolve(String(opt("out"))), deps: await deps(cfg, harnesses), concurrency: Number(opt("concurrency", 1)), canary });
  console.log(JSON.stringify(r));
  if (r.aborted) process.exitCode = 3;
} else if (cmd === "analyze") {
  const text = analyzeFile(String(opt("rows")));
  if (opt("out")) fs.writeFileSync(String(opt("out")), text); else console.log(text);
} else {
  console.error("usage: main.mjs smoke|run|analyze (see the header of this file)");
  process.exitCode = 2;
}
