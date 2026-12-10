import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normCdf, normInv, mcnemarOneSided, clopperPearson, conditionalExactInterval, tangoInterval, tangoZ, pocockConstant, pocockNominalOneSided,
} from "../bench/harness/sequential.mjs";
import {
  EVIDENCE, pairList, batchPlans, calibrationPlans, distinctInstances, instanceKind, selfTestInstance, evaluateLook, decide, completePairs, contingency, spend, totalSpend, evidenceSpec,
} from "../bench/harness/evidence.mjs";
import { executeCoding, runId } from "../bench/harness/runner.mjs";
import { runBatch } from "../bench/harness/batch.mjs";
import { createStubTiers } from "../bench/harness/tiers-adapter.mjs";
import { stepPrompt, EVIDENCE_TASKS } from "../bench/suites/a/index.mjs";
import { readJsonl } from "../bench/harness/util.mjs";
import { fakeAgent, baseDeps } from "./helpers/bench-fakes.mjs";

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg ?? ""} ${a} vs ${b}`);

// ---------------------------------------------------------------------------------------------- statistics

test("normal CDF and its inverse agree and hit the usual quantiles", () => {
  near(normCdf(1.96), 0.975, 1e-4);
  near(normInv(0.975), 1.959964, 1e-5);
  near(normInv(0.95), 1.644854, 1e-5);
  for (const p of [0.001, 0.02, 0.3, 0.5, 0.9, 0.995]) near(normCdf(normInv(p)), p, 2e-6);
});

test("exact McNemar one-sided p equals the binomial tail", () => {
  near(mcnemarOneSided(10, 2), 0.0192871, 1e-6);
  near(mcnemarOneSided(5, 5), 0.623046875, 1e-9);
  assert.equal(mcnemarOneSided(0, 0), 1);
  assert.equal(mcnemarOneSided(0, 7) > 0.99, true);
  near(mcnemarOneSided(7, 0), 1 / 128, 1e-12);
});

test("Clopper-Pearson matches published values", () => {
  const a = clopperPearson(3, 10, 0.025);
  near(a.lower, 0.0667, 5e-4); near(a.upper, 0.6525, 5e-4);
  assert.equal(clopperPearson(0, 10, 0.025).lower, 0);
  assert.equal(clopperPearson(10, 10, 0.025).upper, 1);
});

test("the conditional exact interval excludes zero exactly when the exact McNemar test rejects", () => {
  for (const alpha of [0.011, 0.025]) {
    for (let b = 0; b <= 14; b++) for (let c = 0; c <= 14 - 0; c++) {
      if (b + c === 0 || b + c > 20) continue;
      const rejects = mcnemarOneSided(b, c) < alpha;
      const i = conditionalExactInterval(b, c, 20, alpha);
      assert.equal(i.lo > 0, rejects, `b=${b} c=${c} alpha=${alpha} lo=${i.lo}`);
    }
  }
});

test("Tango score interval: contains the estimate, is symmetric under swapping arms, tightens with n, covers zero when b = c", () => {
  const i = tangoInterval(6, 1, 50, 1.96), j = tangoInterval(1, 6, 50, 1.96);
  assert.ok(i.lo < i.estimate && i.estimate < i.hi);
  near(i.lo, -j.hi, 1e-6); near(i.hi, -j.lo, 1e-6);
  const big = tangoInterval(60, 10, 500, 1.96);
  assert.ok(big.hi - big.lo < i.hi - i.lo);
  const tie = tangoInterval(4, 4, 15, 1.96);
  assert.ok(tie.lo < 0 && tie.hi > 0);
  near(tie.lo, -tie.hi, 1e-6);
  // the interval is where the score statistic equals the quantile
  near(tangoZ(6, 1, 50, i.lo), 1.96, 1e-6); near(tangoZ(6, 1, 50, i.hi), -1.96, 1e-6);
  // all pairs concordant: the statistic at the margin is sqrt(n) / 3, so 20 pairs cannot show a 10 point margin and 40 can
  near(tangoZ(0, 0, 36, -0.1), 2, 1e-9);
  assert.ok(tangoInterval(0, 0, 20, 1.995).lo < -0.1 && tangoInterval(0, 0, 40, 1.995).lo > -0.1);
});

test("Pocock constants match the published table for three looks", () => {
  near(pocockConstant(3, 0.05), 2.289, 0.01, "c for K=3");
  near(2 * (1 - normCdf(pocockConstant(3, 0.05))), 0.0221, 0.0006, "nominal two-sided level");
  near(pocockConstant(2, 0.05), 2.178, 0.01, "c for K=2");
  near(pocockNominalOneSided(3, 0.025), 0.0110, 0.0004);
  assert.ok(pocockNominalOneSided(3, 0.05) > pocockNominalOneSided(3, 0.025));
});

// ---------------------------------------------------------------------------------------------- instances and pairing

test("the pair list has at least 20 distinct task instances, in fact one per pair, and the briefs differ too", () => {
  const d = distinctInstances();
  assert.equal(d.pairs, 60);
  assert.ok(d.instances >= 20);
  assert.equal(d.instances, 60);
  assert.equal(d.briefs, 60);
  assert.equal(d.tasks, 8);
  // the first batch alone is already 20 distinct instances
  assert.equal(distinctInstances(pairList().slice(0, 20)).instances, 20);
  // content varies inside one domain: same task, different seeds, different brief, files and tests
  const a = evidenceSpec("clinic", 1), b = evidenceSpec("clinic", 2);
  assert.notEqual(stepPrompt(a, 1), stepPrompt(b, 1));
  assert.notDeepEqual(a.data, b.data);
});

test("instances vary in which decisions are planted and whether step 10 needs a helper; D1-D4 are always planted", () => {
  const kinds = pairList().map((p) => instanceKind(p.task, p.seed));
  for (const d of ["D5", "D6", "D7", "D8"]) assert.ok(kinds.some((k) => k.active.includes(d)) && kinds.some((k) => !k.active.includes(d)), d);
  assert.ok(kinds.every((k) => k.active.length >= 2));
  assert.ok(kinds.some((k) => k.helperRequired) && kinds.some((k) => !k.helperRequired));
  assert.ok(new Set(kinds.map((k) => k.eventAfter)).size >= 2);
  for (const p of pairList()) {
    const spec = evidenceSpec(p.task, p.seed);
    assert.ok(["D1", "D2", "D3", "D4"].every((d) => spec.active.includes(d)));
    // an unplanted decision is absent from every brief, and a planted one is present
    const all = Array.from({ length: 12 }, (_, i) => stepPrompt(spec, i + 1)).join("\n");
    assert.equal(all.includes("read-only container"), spec.active.includes("D8"));
    assert.equal(all.includes("belongs to another team"), spec.active.includes("D7"));
    assert.equal(all.includes(`"${spec.pfx}-"`), spec.active.includes("D5"));
    assert.equal(all.includes(`// ${spec.ticket}`), spec.active.includes("D6"));
    assert.equal(stepPrompt(spec, 10).includes("Put the line parsing"), spec.helperRequired);
  }
});

test("a batch runs every arm of 20 pairs: same task, seed and restart event for each arm, ids unique, batches disjoint", () => {
  const seen = new Set();
  for (const k of [1, 2, 3]) {
    const plans = batchPlans(k);
    assert.equal(plans.length, 60);
    const byPair = new Map();
    for (const p of plans) {
      assert.equal(p.suite, "E"); assert.equal(p.event, "restart"); assert.equal(p.harness, "claude"); assert.ok(!p.tag && !p.control);
      (byPair.get(`${p.task}/${p.seed}`) ?? byPair.set(`${p.task}/${p.seed}`, []).get(`${p.task}/${p.seed}`)).push(p);
      assert.ok(!seen.has(p.id), "unique run id"); seen.add(p.id);
    }
    assert.equal(byPair.size, 20);
    for (const arms of byPair.values()) assert.deepEqual(arms.map((p) => p.arm).sort(), ["M", "N", "T-rule"]);
  }
  // the calibration and the smoke run are tagged and outside the pair list
  const cal = calibrationPlans();
  assert.ok(cal.every((p) => p.tag && !pairList().some((q) => q.task === p.task && q.seed === p.seed)));
});

test("grader self-test: every domain, known-good passes and the forget-everything solution breaks exactly the planted decisions", () => {
  const picks = EVIDENCE_TASKS.map((task, i) => ({ task, seed: 1 + (i % 3) }));
  for (const [i, p] of picks.entries()) {
    const r = selfTestInstance(p.task, p.seed, { each: i === 2 || i === 7 });
    assert.deepEqual(r.errors, [], `${p.task}/${p.seed}`);
  }
});

// ---------------------------------------------------------------------------------------------- analysis and the stopping rule

const row = (task, seed, arm, success, extra = {}) => ({ status: "ok", suite: "E", harness: "claude", task, seed, arm, success, contradictions: success ? 0 : 2, broken: success ? [] : ["D5"], event: { fired: true }, cost_usd: 0.1, run_id: `${task}${seed}${arm}`, ...extra });
const rowsFor = (n, f) => pairList().slice(0, n).flatMap((p, i) => EVIDENCE.arms.map((arm) => row(p.task, p.seed, arm, f(arm, i))));

test("complete pairs need all three arms; tagged, control and errored rows never count", () => {
  const rows = rowsFor(20, () => true);
  rows.push(row("clinic", 1, "N", false, { tag: "calibration" }), { ...row("clinic", 1, "M", false), control: true }, { ...row("bakery", 1, "T-rule", true), status: "error" });
  assert.equal(completePairs(rows).length, 20);
  const partial = rows.filter((r) => !(r.task === "clinic" && r.seed === 1 && r.arm === "M" && !r.control));
  assert.equal(completePairs(partial).length, 19);
  const t = contingency(completePairs(rowsFor(20, (arm) => arm !== "N")), "T-rule", "N");
  assert.deepEqual([t.a, t.b, t.c, t.d, t.n], [0, 20, 0, 0, 20]);
});

test("the look decision: a large gain over N with parity to M clears both hypotheses; parity with N does not; a loss to M fails H2", () => {
  const gain = evaluateLook(completePairs(rowsFor(20, (arm, i) => (arm === "N" ? i % 4 === 0 : true))));
  assert.equal(gain.h1.reject, true);
  assert.equal(gain.h2.pass, false, "20 pairs that all tie cannot show a 10 point margin"); // see the Tango test
  assert.ok(gain.h1.exact.lo > 0 && gain.h1.p < gain.h1.alpha);
  const gain40 = evaluateLook(completePairs(rowsFor(40, (arm, i) => (arm === "N" ? i % 4 === 0 : true))));
  assert.equal(gain40.h1.reject, true); assert.equal(gain40.h2.pass, true);
  const tie = evaluateLook(completePairs(rowsFor(20, () => true)));
  assert.equal(tie.h1.reject, false); assert.equal(tie.h1.p, 1);
  const loss = evaluateLook(completePairs(rowsFor(20, (arm, i) => (arm === "T-rule" ? i % 2 === 0 : true))));
  assert.equal(loss.h2.pass, false);
  assert.equal(gain.claim20.verdict === "supported" || gain.claim20.verdict === "inconclusive", true);
  assert.ok(gain.nominal.h1 < 0.0125 && gain.nominal.h2 > gain.nominal.h1);
});

test("batch rule: stop when both clear, at the pair cap, at the budget, or before a batch the budget cannot cover", () => {
  const ok = { reject: true }, no = { reject: false }, pass = { pass: true }, fail = { pass: false };
  const base = { look: 1, n: 20, spentUsd: 5, nextBatchUsd: 6 };
  assert.equal(decide({ ...base, h1: ok, h2: pass }).stop, true);
  assert.equal(decide({ ...base, h1: ok, h2: fail }).stop, false);
  assert.equal(decide({ ...base, h1: no, h2: pass }).stop, false);
  assert.match(decide({ ...base, look: 3, n: 60, h1: no, h2: fail }).reason, /pair cap/);
  assert.match(decide({ ...base, spentUsd: 55, h1: no, h2: fail }).reason, /budget cap/);
  assert.match(decide({ ...base, spentUsd: 50, nextBatchUsd: 6, h1: no, h2: fail }).reason, /next batch/);
});

test("spend counts ok rows and charges an errored run at the mean cost of an ok run", () => {
  const rows = [row("clinic", 1, "N", true, { cost_usd: 0.2 }), row("clinic", 1, "M", true, { cost_usd: 0.4 }), { status: "error", run_id: "x" }, { status: "error", run_id: "x" }];
  const s = spend(rows);
  near(s.ok, 0.6, 1e-12); assert.equal(s.errored, 1); near(totalSpend(rows), 0.9, 1e-12);
});

// ---------------------------------------------------------------------------------------------- the run itself, with a fake agent

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-evid-"));
const mk = (p) => { const x = { repeat: 0, harness: "claude", suite: "E", event: "restart", task: "clinic", seed: 1, ...p }; x.id = runId(x); return x; };

test("a suite E run uses the variant instance, a cold restart, and a capture rate over the planted decisions only", async () => {
  const spec = evidenceSpec("library", 1);
  assert.equal(spec.active.length, 8);
  const row1 = await executeCoding(mk({ task: "library", arm: "N" }), baseDeps({ invoke: fakeAgent({ opts: { variant: true } }), runsDir: tmp(), tiersFactory: createStubTiers }));
  assert.equal(row1.suite, "E");
  assert.equal(row1.event.fired, true); assert.equal(row1.event.kind, "restart"); assert.equal(row1.event.after_step, spec.eventAfter);
  assert.equal(row1.success, false);
  assert.ok(row1.broken.length >= 3 && row1.broken.every((d) => spec.active.includes(d)), JSON.stringify(row1.broken));
  const few = evidenceSpec("clinic", 1);
  const row2 = await executeCoding(mk({ task: "clinic", arm: "M" }), baseDeps({ invoke: fakeAgent({ opts: { variant: true } }), runsDir: tmp(), tiersFactory: createStubTiers }));
  assert.ok(row2.memory.decision_capture.rate >= 0 && row2.memory.decision_capture.rate <= 1);
  assert.ok(row2.broken.every((d) => few.active.includes(d)), "only planted decisions are reported broken");
});

test("the batch loop stops when the recorded spend reaches the cap", async () => {
  const out = tmp();
  const plans = batchPlans(1).slice(0, 6);
  const results = path.join(out, "results.jsonl");
  const deps = baseDeps({ invoke: fakeAgent({ opts: { variant: true } }), tiersFactory: createStubTiers });
  const r = await runBatch({ plans: plans.filter((p) => p.arm !== "T-rule"), outDir: out, deps, concurrency: 1, budget: { capUsd: 0.5, spent: () => totalSpend(readJsonl(results)) } });
  assert.equal(r.aborted?.kind, "budget");
  assert.ok(readJsonl(results).length >= 1 && readJsonl(results).length < 4);
});
