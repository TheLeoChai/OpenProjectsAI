// Plan expansion and the resumable batch loop. Results are appended one row at a time, so a killed or
// rate-limited batch loses at most the run in flight; running it again skips every run already marked ok.
import path from "node:path";
import { appendJsonl, readJsonl, rng } from "./util.mjs";
import { ModelMismatchError, UsageLimitError } from "./cli.mjs";
import { execute, runId } from "./runner.mjs";
import { TASKS } from "../suites/a/index.mjs";
import * as C from "../suites/c/index.mjs";
import * as D from "../suites/d/index.mjs";
import { scrubString } from "./util.mjs";

const withId = (p) => ({ ...p, id: runId(p) });

/**
 * Expand the frozen config into run plans. `pilot` uses the pilot sizes. `bItems` are suite B questions as
 * { source: "lme"|"facts", item } (built by the caller, because suite B data may need a download).
 */
export function expandPlans(cfg, { suites = ["A", "C", "D"], arms = cfg.arms, harnesses = cfg.activeHarnesses ?? ["claude"], pilot = false, bItems = [], control = true } = {}) {
  const plans = [];
  const sz = (suite) => (pilot ? cfg.pilot[suite] : {});
  for (const harness of harnesses) {
    if (suites.includes("A")) {
      const tasks = TASKS.slice(0, sz("A").tasks ?? TASKS.length);
      const seeds = cfg.seeds.content.slice(0, sz("A").seeds ?? cfg.seeds.content.length);
      for (const task of tasks) for (const seed of seeds) for (let repeat = 0; repeat < (sz("A").repeats ?? cfg.repeats.A); repeat++) {
        // Half of the seeds force a native compaction, half a kill and restart (Codex has no print-mode compaction and restarts).
        const event = seed % 2 ? "restart" : "compact";
        for (const arm of arms) plans.push(withId({ suite: "A", task, seed, repeat, arm, harness, event }));
        if (control && arms.includes("N")) plans.push(withId({ suite: "A", task, seed, repeat, arm: "N", harness, event, control: true }));
      }
    }
    if (suites.includes("B")) for (const b of bItems) for (const arm of arms) plans.push(withId({ suite: "B", set: b.source, source: b.source, item: b.item, arm, harness, answers: cfg.repeats.bAnswers }));
    if (suites.includes("C")) {
      const tasks = C.TASKS.slice(0, sz("C").tasks ?? C.TASKS.length);
      const seeds = cfg.seeds.content.slice(0, sz("C").seeds ?? cfg.seeds.content.length);
      for (const task of tasks) for (const seed of seeds) for (const direction of C.DIRECTIONS) for (const arm of arms) {
        if (direction.startsWith(harness)) plans.push(withId({ suite: "C", task, seed, repeat: 0, arm, harness, direction })); // the run starts on `harness`
      }
    }
    if (suites.includes("D")) {
      const tasks = D.TASKS.slice(0, sz("D").tasks ?? D.TASKS.length);
      const seeds = cfg.seeds.content.slice(0, sz("D").seeds ?? cfg.seeds.content.length);
      for (const task of tasks) for (const seed of seeds) for (let repeat = 0; repeat < (sz("D").repeats ?? cfg.repeats.D); repeat++) for (const arm of arms) plans.push(withId({ suite: "D", task, seed, repeat, arm, harness }));
    }
  }
  return plans;
}

/** Stage 0: arms N and M on suite A, Claude only, no control runs, no canary (3 tasks x 2 seeds x 2 arms = 12 runs). */
export function stage0Plans(cfg) {
  const s = cfg.stage0;
  const sized = { ...cfg, pilot: { ...cfg.pilot, [s.suite]: { tasks: s.tasks, seeds: s.seeds, repeats: s.repeats } } };
  return expandPlans(sized, { suites: [s.suite], arms: s.arms, harnesses: [s.harness], pilot: true, control: false });
}

/** Stage 1: arm T-rule on suite A, Claude only, no control runs (3 tasks x 2 seeds = 6 runs). Every run's event is the configured restart. */
export function stage1Plans(cfg) {
  const s = cfg.stage1;
  const sized = { ...cfg, pilot: { ...cfg.pilot, [s.suite]: { tasks: s.tasks, seeds: s.seeds, repeats: s.repeats } } };
  return expandPlans(sized, { suites: [s.suite], arms: s.arms, harnesses: [s.harness], pilot: true, control: false }).map((p) => withId({ ...p, event: s.event }));
}

/** Stage 0 rows of the reused arms, read from another run's results file (read only), skipping runs already in `have`. */
export function reusedRows(cfg, rows, have = []) {
  const s = cfg.stage1, seen = new Set(have.map((r) => r.run_id));
  return rows.filter((r) => r.status === "ok" && s.reuseArms.includes(r.arm) && r.suite === s.suite && r.harness === s.harness && !r.control && !seen.has(r.run_id));
}

/** One line per run: outcome, cost and the cache-hit rate of the run's agent calls (the 5-minute cache must stay warm). */
export function runTable(rows) {
  const pct = (x) => (typeof x === "number" ? `${Math.round(x * 100)}%` : "n/a");
  const head = "arm  task     seed status success contradictions cost_usd cache_hit(run/pre/post) memory_files";
  // A run that errored and was run again has two rows; the table shows the latest one (the file keeps both).
  const latest = [...new Map(rows.map((r) => [r.run_id, r])).values()];
  const body = latest.map((r) => [String(r.arm).padEnd(3), String(r.task).padEnd(8), r.seed, r.status, r.success ?? "-", r.contradictions ?? "-", r.cost_usd?.toFixed?.(3) ?? "-",
    `${pct(r.cache_hit?.run)}/${pct(r.cache_hit?.pre)}/${pct(r.cache_hit?.post)}`, r.memory?.files_written ?? "-"].join("  "));
  return [head, ...body].join("\n");
}

export const canaryPlans =(cfg, harness, tag) => cfg.canary.seeds.map((seed) => withId({ suite: cfg.canary.suite, task: cfg.canary.task, seed, repeat: 0, arm: cfg.canary.arm, harness, event: "restart", tag }));

/** Canary success rate moved by more than the drift threshold between the start and the end of a batch. */
export function canaryDrift(rows, threshold) {
  const rate = (tag) => { const r = rows.filter((x) => x.tag === tag && x.status === "ok"); return r.length ? r.filter((x) => x.success).length / r.length : null; };
  const a = rate("canary-start"), b = rate("canary-end");
  if (a === null || b === null) return { drifted: false, start: a, end: b };
  return { drifted: Math.abs(a - b) * 100 > threshold, start: a, end: b };
}

/** `budget` is { capUsd, spent() }: no run starts once the recorded spend has reached the cap, and the batch reports `budget`. */
export async function runBatch({ plans, outDir, deps, concurrency = 1, shuffleSeed = "batch", canary = null, budget = null }) {
  const results = path.join(outDir, "results.jsonl");
  const events = path.join(outDir, "events.jsonl");
  const done = new Set(readJsonl(results).filter((r) => r.status === "ok").map((r) => r.run_id));
  const runsDir = path.join(outDir, "runs");
  const todo = (list) => list.filter((p) => !done.has(p.id));
  let aborted = null, ran = 0, remaining = 0;
  const phase = async (list, width) => {
    const queue = todo(list);
    const worker = async () => {
      while (!aborted && queue.length) {
        if (budget && budget.spent() >= budget.capUsd) { aborted = { kind: "budget", message: `spend reached the ${budget.capUsd} USD cap` }; break; }
        const plan = queue.shift();
        try {
          appendJsonl(results, await execute(plan, { ...deps, runsDir }));
          ran++;
        } catch (e) {
          if (e instanceof ModelMismatchError) { appendJsonl(events, { run_id: plan.id, status: "discarded", reason: scrubString(e.message) }); aborted = { kind: "model-mismatch", message: scrubString(e.message) }; }
          else if (e instanceof UsageLimitError) { appendJsonl(events, { run_id: plan.id, status: "deferred", reason: "usage-limit" }); aborted = { kind: "usage-limit", message: "usage limit reached; run again later to resume" }; }
          else appendJsonl(results, { schema: 1, run_id: plan.id, suite: plan.suite, task: plan.task ?? null, seed: plan.seed ?? null, arm: plan.arm, harness: plan.harness, tag: plan.tag ?? null, status: "error", error: scrubString(e.message).slice(0, 300) });
        }
      }
      remaining += queue.length;
    };
    const cap = deps.cfg.caps.maxConcurrency ?? width; // the 5-minute cache stays warm only if few runs compete
    await Promise.all(Array.from({ length: Math.max(1, Math.min(width, cap)) }, worker));
  };
  // Canary runs go first and last, one at a time; the shuffled middle runs in a pool.
  await phase(canary?.start ?? [], 1);
  await phase(rng(shuffleSeed).shuffle(plans), concurrency);
  if (!aborted) await phase(canary?.end ?? [], 1);
  const rows = readJsonl(results);
  return { ran, skipped: plans.filter((p) => done.has(p.id)).length, aborted, remaining, canary: canary ? canaryDrift(rows, deps.cfg.caps.driftCanaryPoints) : null };
}
