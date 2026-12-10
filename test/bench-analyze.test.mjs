import test from "node:test";
import assert from "node:assert/strict";
import { pairedBootstrap, mcnemar, holm, wilcoxon, compareSuccess, report, verdict } from "../bench/harness/analyze.mjs";

const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test("McNemar exact: hand-computed values", () => {
  close(mcnemar(2, 0), 0.5); // 2 * (1/4)
  close(mcnemar(1, 7), 2 * (1 + 8) / 256); // 0.0703125
  close(mcnemar(3, 3), 1); // capped at 1
  close(mcnemar(0, 0), 1);
});

test("Holm: hand-computed adjustment", () => {
  // sorted 0.01, 0.03, 0.04 -> 3*0.01, max(.03, 2*0.03), max(.06, 0.04) = 0.03, 0.06, 0.06
  const adj = holm([0.01, 0.04, 0.03]);
  close(adj[0], 0.03); close(adj[1], 0.06); close(adj[2], 0.06);
});

test("Wilcoxon exact: all positive, n=5 gives 2/32", () => {
  close(wilcoxon([1, 2, 3, 4, 5]), 2 / 32);
  close(wilcoxon([0, 0]), 1);
  close(wilcoxon([1, -1]), 1);
});

test("paired bootstrap: point estimate, degenerate interval, and determinism", () => {
  const same = [1, 2, 3].flatMap((s) => ["a", "b"].map((task) => ({ task, seed: s, d: 1 })));
  const r = pairedBootstrap(same, { resamples: 500 });
  assert.deepEqual([r.mean, r.lo, r.hi], [1, 1, 1]);
  const mixed = [{ task: "a", seed: 1, d: 1 }, { task: "a", seed: 2, d: 1 }, { task: "b", seed: 1, d: 0 }, { task: "b", seed: 2, d: 0 }];
  const x = pairedBootstrap(mixed, { resamples: 2000, seed: "s" }), y = pairedBootstrap(mixed, { resamples: 2000, seed: "s" });
  assert.equal(x.mean, 0.5);
  assert.deepEqual(x, y);
  assert.ok(x.lo >= 0 && x.hi <= 1 && x.lo < x.hi);
});

const row = (o) => ({ schema: 1, status: "ok", suite: "A", harness: "claude", repeat: 0, control: false, tag: null, cost_usd: 1, by_role: { agent: { cost_usd: 1 } }, contradictions: 0, steps_redone: 0, ...o });

test("compareSuccess reproduces a hand-computed example (4 pairs)", () => {
  // M passes seed 3 only; T passes seeds 1, 2, 3. Differences 1, 1, 0, 0.
  const rows = [];
  [[1, 0, 1], [2, 0, 1], [3, 1, 1], [4, 0, 0]].forEach(([seed, m, t]) => {
    rows.push(row({ task: "t", seed, arm: "M", success: !!m }), row({ task: "t", seed, arm: "T", success: !!t }));
  });
  const c = compareSuccess(rows, "A", "T", "M", "claude", { resamples: 500 });
  assert.equal(c.n, 4);
  assert.equal(c.mean, 0.5);
  assert.deepEqual([c.b, c.c], [2, 0]);
  close(c.p, 0.5);
});

// A synthetic study: T clearly better than M on suite A, cheaper contradictions, equal suite B.
function study({ tCost = 1.2, tSuccessRate = 0.8 } = {}) {
  const rows = [];
  for (const harness of ["claude", "codex"]) for (const task of ["x", "y", "z"]) for (let seed = 1; seed <= 10; seed++) {
    const m = seed <= 4, t = seed <= Math.round(10 * tSuccessRate);
    rows.push(row({ harness, task, seed, arm: "M", success: m, contradictions: 2, steps_redone: 2, cost_usd: 1 }));
    rows.push(row({ harness, task, seed, arm: "T", success: t, contradictions: 0, steps_redone: 0, cost_usd: tCost, by_role: { agent: { cost_usd: 1 }, worker: { cost_usd: tCost - 1 } } }));
    rows.push(row({ harness, task, seed, arm: "N", success: false }));
  }
  for (let q = 0; q < 20; q++) for (const arm of ["M", "T"]) rows.push(row({ suite: "B", harness: "claude", task: null, question: `q${q}`, seed: 0, arm, success: q < 10 }));
  return rows;
}

test("verdict table: go, better-but-too-costly, and no-go", () => {
  const opts = { resamples: 800 };
  assert.equal(verdict(study(), opts).label, "GO");
  const costly = verdict(study({ tCost: 3 }), opts);
  assert.match(costly.label, /^BETTER BUT TOO COSTLY \(cost driver: worker\)$/);
  assert.match(verdict(study({ tSuccessRate: 0.4 }), opts).label, /^NO-GO/);
  assert.equal(verdict([], opts).label, "INSUFFICIENT DATA");
});

test("report prints the verdict table, headline comparisons with Holm, per-task and cost-by-role tables", () => {
  const text = report(study(), { resamples: 300 });
  for (const needle of ["Verdict: GO", "## Verdict table (decision rule of milestone 3)", "| 1 | Suite A success", "| 4 | No suite B regression", "T vs M", "T+M vs M", "Holm p", "## Suite A: success by task and arm", "## Cost by role", "## Counts and costs on suite A", "Wilcoxon p"]) assert.ok(text.includes(needle), needle);
});
