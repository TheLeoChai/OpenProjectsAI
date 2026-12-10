// The evidence run (bench/reports/evidence-plan.md): the pre-registered pair list, the plans of a batch, the grader self-test
// of every instance, the distinct-instance check, the look-by-look analysis and the stopping rule. Claude Code only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "./util.mjs";
import {
  EVIDENCE_TASKS, makeSpec, initialFiles, stepPrompt, solutionFiles, hiddenTests, readTree, grade, isActive,
} from "../suites/a/index.mjs";
import { runId } from "./runner.mjs";
import { conditionalExactInterval, mcnemarOneSided, tangoInterval, normInv, pocockNominalOneSided } from "./sequential.mjs";

/** The pre-registered design. Changing any value changes the frozen config hash. */
export const EVIDENCE = {
  suite: "E",
  arms: ["N", "M", "T-rule"],
  event: "restart",
  batchSize: 20,
  maxPairs: 60,
  looks: 3,
  budgetUsd: 55,
  concurrency: 2,
  margin: -0.10, // H2: T-rule is not worse than M by more than 10 points
  claimPoints: 0.20, // descriptive: is a 20-point gap supported or rejected
  alphaH1OneSided: 0.025, // overall, so the two-sided 95% interval of H1 clears zero
  alphaH2OneSided: 0.05, // overall, a one-sided 95% bound
  nRange: [0.20, 0.85], // validity check on arm N
  model: "claude-haiku-5-5", // the default; the calibration may replace it by `fallbackModel` (recorded in the frozen config)
  fallbackModel: "claude-sonnet-5-5",
  calibrationSeeds: [9, 10], // two N runs on instances that are not in the pair list
  smokeSeed: 11, // one T-rule run to check the hub path on the cheap model (not in the pair list)
  hubAliases: { "claude-haiku-5-5": "haiku", "claude-sonnet-5-5": "sonnet" },
  // USD per million tokens, used only where a call reports no cost (arm T-rule through the hub). Filled in after the
  // calibration from the cost the CLI reports for arm N (see the plan); null until then.
  prices: null,
};

/** The config a run of this study uses: the frozen config with the study's model and prices in place of the pilot's. */
export function evidenceConfig(cfg, { allowUnpriced = false } = {}) {
  const e = cfg.evidence;
  if (!e?.prices && !allowUnpriced) throw new Error("the frozen config has no evidence prices yet: run the calibration and write the frozen config first");
  // Without fitted prices (the calibration itself) the pilot's list prices stand in for the one priced run, which is recosted afterwards.
  return { ...cfg, harnesses: { ...cfg.harnesses, claude: { ...cfg.harnesses.claude, model: e.model } }, prices: { ...cfg.prices, claude: e.prices ?? cfg.prices.claude }, caps: { ...cfg.caps, maxConcurrency: e.concurrency } };
}

/** Pair i: domain i mod 8, content seed floor(i / 8) + 1. The first 20 pairs cover each domain two or three times. */
export const pairList = (n = EVIDENCE.maxPairs) => Array.from({ length: n }, (_, i) => ({ index: i, task: EVIDENCE_TASKS[i % EVIDENCE_TASKS.length], seed: Math.floor(i / EVIDENCE_TASKS.length) + 1 }));
export const pairKey = (p) => `${p.task}/${p.seed}`;

const withId = (p) => ({ ...p, id: runId(p) });
const plan = (p, arm, extra = {}) => withId({ suite: "E", task: p.task, seed: p.seed, repeat: 0, arm, harness: "claude", event: EVIDENCE.event, ...extra });

/** Plans of batch `k` (1-based): every arm of every pair in it. */
export const batchPlans = (k, size = EVIDENCE.batchSize) => pairList().slice((k - 1) * size, k * size).flatMap((p) => EVIDENCE.arms.map((arm) => plan(p, arm)));
/** Calibration (arm N on two instances outside the pair list) and the hub smoke (arm T-rule on one). All carry a tag, so no analysis counts them. */
export const calibrationPlans = () => [
  ...EVIDENCE.calibrationSeeds.map((seed, i) => plan({ task: EVIDENCE_TASKS[i], seed }, "N", { tag: "calibration" })),
  plan({ task: EVIDENCE_TASKS[2], seed: EVIDENCE.smokeSeed }, "T-rule", { tag: "smoke" }),
];

export const evidenceSpec = (task, seed) => makeSpec(task, seed, { variant: true });

/** One hash for everything an agent or a grader sees of an instance: the twelve step prompts, the starting files and the hidden tests. */
export function instanceHash(task, seed) {
  const spec = evidenceSpec(task, seed);
  const prompts = Array.from({ length: spec.nSteps }, (_, i) => stepPrompt(spec, i + 1));
  return sha256(JSON.stringify([prompts, initialFiles(spec), hiddenTests(spec)]));
}
/** The briefs alone (what the agent sees); two instances can differ in tests only, and this counts those apart. */
export const briefHash = (task, seed) => { const spec = evidenceSpec(task, seed); return sha256(JSON.stringify([Array.from({ length: spec.nSteps }, (_, i) => stepPrompt(spec, i + 1)), initialFiles(spec)])); };

/** Distinct instances among `pairs`, counted three ways. */
export function distinctInstances(pairs = pairList()) {
  const uniq = (f) => new Set(pairs.map((p) => f(p.task, p.seed))).size;
  return { pairs: pairs.length, instances: uniq(instanceHash), briefs: uniq(briefHash), tasks: new Set(pairs.map((p) => p.task)).size };
}
/** One digest of the whole pair list, written into the plan. */
export const pairListHash = (pairs = pairList()) => sha256(JSON.stringify(pairs.map((p) => [p.task, p.seed, instanceHash(p.task, p.seed)])));

/** How an instance differs from the others: its planted decisions and whether step 10 needs a helper. */
export const instanceKind = (task, seed) => { const s = evidenceSpec(task, seed); return { active: s.active.filter((d) => ["D5", "D6", "D7", "D8"].includes(d)), helperRequired: s.helperRequired, eventAfter: s.eventAfter }; };

// ---------------------------------------------------------------------------------------------- grader self-test

function workspace(spec, overlay = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-e-"));
  for (const [p, t] of Object.entries({ ...initialFiles(spec), ...overlay })) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), t);
  }
  return dir;
}
const KEY_OF = { D1: "fmt", D2: "cfg", D3: "col", D4: "delim", D5: "name", D6: "tkt", D7: "store", D8: "io" };

/**
 * Grader self-test of one instance: the known-good solution passes with no contradictions; the solution that forgets every
 * decision after the event fails and breaks exactly the planted decisions; with `each`, forgetting one decision breaks exactly
 * that one (or nothing, and still passes, when the instance never planted it).
 */
export function selfTestInstance(task, seed, { each = false } = {}) {
  const spec = evidenceSpec(task, seed);
  const errors = [];
  const rm = (ws) => fs.rmSync(ws, { recursive: true, force: true });
  const eventTree = () => { const ws = workspace(spec, solutionFiles(spec, { upTo: spec.eventAfter })); const t = readTree(ws); rm(ws); return t; };
  const ev = eventTree();
  const planted = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"].filter((d) => isActive(spec, d));
  let ws = workspace(spec, solutionFiles(spec));
  const good = grade(spec, ws, ev); rm(ws);
  if (!good.success || good.contradictions !== 0) errors.push(`known-good: ${JSON.stringify(good)}`);
  ws = workspace(spec, solutionFiles(spec, { wrongFrom: spec.eventAfter }));
  const bad = grade(spec, ws, ev); rm(ws);
  if (bad.success || JSON.stringify(bad.broken) !== JSON.stringify(planted)) errors.push(`known-bad: expected ${planted.join(",")}, got ${JSON.stringify(bad)}`);
  if (each) {
    for (const id of Object.keys(KEY_OF)) {
      ws = workspace(spec, solutionFiles(spec, { wrongFrom: spec.eventAfter, wrong: [KEY_OF[id]] }));
      const g = grade(spec, ws, ev); rm(ws);
      const want = planted.includes(id) ? [id] : [];
      if (JSON.stringify(g.broken) !== JSON.stringify(want)) errors.push(`${id} alone: expected ${want.join(",") || "none"}, got ${g.broken.join(",") || "none"}`);
      if (!planted.includes(id) && !g.success) errors.push(`${id} is not planted but the run failed: ${JSON.stringify(g.steps)}`);
    }
  }
  return { task, seed, planted, errors };
}

// ---------------------------------------------------------------------------------------------- analysis

const isEvidenceRow = (r) => r.status === "ok" && r.suite === EVIDENCE.suite && !r.control && !r.tag && r.harness === "claude" && EVIDENCE.arms.includes(r.arm);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

/** Latest ok row of every (pair, arm) among the first `n` pairs, and the pairs that have all three arms. */
export function completePairs(rows, n = EVIDENCE.maxPairs) {
  const by = new Map();
  for (const r of rows.filter(isEvidenceRow)) by.set(`${r.task}/${r.seed}/${r.arm}`, r);
  const pairs = pairList().slice(0, n).filter((p) => EVIDENCE.arms.every((a) => by.has(`${pairKey(p)}/${a}`)));
  return pairs.map((p) => ({ ...p, rows: Object.fromEntries(EVIDENCE.arms.map((a) => [a, by.get(`${pairKey(p)}/${a}`)])) }));
}

/** Counts of a paired comparison of the success of arm `x` against arm `y`. */
export function contingency(pairs, x, y) {
  const t = { a: 0, b: 0, c: 0, d: 0 };
  for (const p of pairs) { const sx = !!p.rows[x].success, sy = !!p.rows[y].success; if (sx && sy) t.a++; else if (sx) t.b++; else if (sy) t.c++; else t.d++; }
  return { ...t, n: pairs.length };
}

/** Nominal one-sided levels per look (Pocock, equally spaced looks). Computed once: the recursion is exact enough and slow. */
let nominalCache = null;
export function nominalLevels() {
  nominalCache ??= { h1: pocockNominalOneSided(EVIDENCE.looks, EVIDENCE.alphaH1OneSided), h2: pocockNominalOneSided(EVIDENCE.looks, EVIDENCE.alphaH2OneSided) };
  return nominalCache;
}

/** H1 (T-rule beats N) and H2 (T-rule not worse than M by more than 10 points) on the complete pairs at one look. */
export function evaluateLook(pairs, nominal = nominalLevels()) {
  const h1t = contingency(pairs, "T-rule", "N");
  const h2t = contingency(pairs, "T-rule", "M");
  const p1 = mcnemarOneSided(h1t.b, h1t.c);
  const h1 = {
    ...h1t, estimate: (h1t.b - h1t.c) / (h1t.n || 1), p: p1, alpha: nominal.h1,
    exact: conditionalExactInterval(h1t.b, h1t.c, h1t.n, nominal.h1), // per-side tail = nominal level
    exact95: conditionalExactInterval(h1t.b, h1t.c, h1t.n, EVIDENCE.alphaH1OneSided),
    tango: tangoInterval(h1t.b, h1t.c, h1t.n, normInv(1 - nominal.h1)),
    reject: h1t.n > 0 && p1 < nominal.h1,
  };
  const t2 = tangoInterval(h2t.b, h2t.c, h2t.n, normInv(1 - nominal.h2));
  const h2 = { ...h2t, estimate: (h2t.b - h2t.c) / (h2t.n || 1), alpha: nominal.h2, lower: t2.lo, lower95: tangoInterval(h2t.b, h2t.c, h2t.n, normInv(1 - EVIDENCE.alphaH2OneSided)).lo, pass: h2t.n > 0 && t2.lo > EVIDENCE.margin };
  const t20 = h1.tango;
  const claim = h1t.n === 0 ? "no data" : t20.lo >= EVIDENCE.claimPoints ? "supported" : t20.hi < EVIDENCE.claimPoints ? "rejected" : "inconclusive";
  return { n: pairs.length, h1, h2, claim20: { lo: t20.lo, hi: t20.hi, verdict: claim }, nominal };
}

/** The batch rule: stop on success, at the pair cap, or when the budget cannot cover another batch. */
export function decide({ look, n, h1, h2, spentUsd, budgetUsd = EVIDENCE.budgetUsd, nextBatchUsd }) {
  if (h1.reject && h2.pass) return { stop: true, reason: "both hypotheses cleared at this look" };
  if (n >= EVIDENCE.maxPairs || look >= EVIDENCE.looks) return { stop: true, reason: `pair cap reached (${n} pairs)` };
  if (spentUsd >= budgetUsd) return { stop: true, reason: `budget cap reached (${spentUsd.toFixed(2)} of ${budgetUsd} USD)` };
  if (spentUsd + nextBatchUsd > budgetUsd) return { stop: true, reason: `the next batch would pass the budget cap (${spentUsd.toFixed(2)} spent, ${nextBatchUsd.toFixed(2)} projected, ${budgetUsd} USD cap)` };
  return { stop: false, reason: "continue to the next batch" };
}

/** Recorded spend: every ok row, plus each errored row at the mean cost of an ok row (its model calls were not recorded). */
export function spend(rows) {
  const ok = rows.filter((r) => r.status === "ok"), mu = mean(ok.map((r) => r.cost_usd ?? 0));
  const finished = new Set(ok.map((r) => r.run_id));
  const lost = new Set(rows.filter((r) => r.status === "error" && !finished.has(r.run_id)).map((r) => r.run_id)).size;
  return { ok: ok.reduce((s, r) => s + (r.cost_usd ?? 0), 0), errored: lost, estimatedLost: Number.isFinite(mu) ? lost * mu : 0 };
}
export const totalSpend = (rows) => { const s = spend(rows); return s.ok + s.estimatedLost; };

const pct = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}` : "n/a");
const f3 = (x) => (Number.isFinite(x) ? x.toFixed(3) : "n/a");

/** Secondary metric and cost tables for the complete pairs. */
export function secondary(pairs) {
  const out = {};
  for (const arm of EVIDENCE.arms) {
    const rs = pairs.map((p) => p.rows[arm]);
    out[arm] = {
      n: rs.length, success: rs.filter((r) => r.success).length, rate: rs.length ? rs.filter((r) => r.success).length / rs.length : NaN,
      brokenMean: mean(rs.map((r) => r.contradictions ?? 0)), costMean: mean(rs.map((r) => r.cost_usd ?? 0)), costTotal: rs.reduce((s, r) => s + (r.cost_usd ?? 0), 0),
      costPerSuccess: rs.filter((r) => r.success).length ? rs.reduce((s, r) => s + (r.cost_usd ?? 0), 0) / rs.filter((r) => r.success).length : NaN,
      byDecision: Object.fromEntries(["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"].map((d) => { const planted = pairs.filter((p) => isActive(evidenceSpec(p.task, p.seed), d)); return [d, { planted: planted.length, broken: planted.filter((p) => (p.rows[arm].broken ?? []).includes(d)).length }]; })),
      eventFired: rs.filter((r) => r.event?.fired).length,
    };
  }
  return out;
}

/** The markdown block of one look. */
export function lookReport(rows, look) {
  const n = look * EVIDENCE.batchSize;
  const pairs = completePairs(rows, n);
  const ev = evaluateLook(pairs);
  const sec = secondary(pairs);
  const { h1, h2 } = ev;
  const lines = [];
  lines.push(`### Look ${look} (${pairs.length} complete pairs of ${n})`, "");
  lines.push("| Arm | Runs | Successes | Success rate % | Mean broken decisions | Mean cost USD | Cost per success USD |", "|---|---|---|---|---|---|---|");
  for (const a of EVIDENCE.arms) lines.push(`| ${a} | ${sec[a].n} | ${sec[a].success} | ${pct(sec[a].rate)} | ${f3(sec[a].brokenMean)} | ${f3(sec[a].costMean)} | ${f3(sec[a].costPerSuccess)} |`);
  lines.push("", `Nominal one-sided level per look (Pocock, ${EVIDENCE.looks} looks): H1 ${h1.alpha.toFixed(4)}, H2 ${h2.alpha.toFixed(4)}.`, "");
  lines.push("| Hypothesis | Both succeed | Only first | Only second | Neither | Estimate (points) | Adjusted bound or interval (points) | Unadjusted (points) | Result |", "|---|---|---|---|---|---|---|---|---|");
  lines.push(`| H1 T-rule vs N | ${h1.a} | ${h1.b} | ${h1.c} | ${h1.d} | ${pct(h1.estimate)} | exact [${pct(h1.exact.lo)}, ${pct(h1.exact.hi)}], score [${pct(h1.tango.lo)}, ${pct(h1.tango.hi)}] | exact 95% [${pct(h1.exact95.lo)}, ${pct(h1.exact95.hi)}], one-sided exact McNemar p ${h1.p.toFixed(4)} | ${h1.reject ? "cleared" : "not cleared"} |`);
  lines.push(`| H2 T-rule vs M | ${h2.a} | ${h2.b} | ${h2.c} | ${h2.d} | ${pct(h2.estimate)} | lower bound ${pct(h2.lower)} (needs above ${pct(EVIDENCE.margin)}) | one-sided 95% lower bound ${pct(h2.lower95)} | ${h2.pass ? "cleared" : "not cleared"} |`, "");
  lines.push(`Twenty-point reading of T-rule minus N (adjusted score interval [${pct(ev.claim20.lo)}, ${pct(ev.claim20.hi)}]): ${ev.claim20.verdict}.`, "");
  lines.push("| Decision | Planted pairs | Broken in N | Broken in M | Broken in T-rule |", "|---|---|---|---|---|");
  for (const d of ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"]) lines.push(`| ${d} | ${sec.N.byDecision[d].planted} | ${sec.N.byDecision[d].broken} | ${sec.M.byDecision[d].broken} | ${sec["T-rule"].byDecision[d].broken} |`);
  lines.push("");
  const nRate = sec.N.rate;
  const validity = { nInRange: nRate >= EVIDENCE.nRange[0] && nRate <= EVIDENCE.nRange[1], eventFired: EVIDENCE.arms.every((a) => sec[a].eventFired === sec[a].n) };
  lines.push(`Checks: N success ${pct(nRate)}% (needs ${EVIDENCE.nRange[0] * 100} to ${EVIDENCE.nRange[1] * 100}): ${validity.nInRange ? "pass" : "FAIL"}; forced event fired in every run: ${validity.eventFired ? "pass" : "FAIL"}.`, "");
  return { text: lines.join("\n"), ev, sec, validity, n: pairs.length };
}
