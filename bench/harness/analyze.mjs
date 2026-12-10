// Analysis: paired cluster bootstrap, exact McNemar, Holm, paired Wilcoxon, per-task and cost-by-role tables, and
// the milestone 3 verdict table. Pure functions over result rows; no dependencies.
import { readJsonl, rng } from "./util.mjs";

export const RESAMPLES = 10_000;
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const pct = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))];

/**
 * Paired difference with a bootstrap 95% interval. `pairs`: [{ task, seed, d }]. Resamples tasks first, then
 * seeds inside each drawn task, so the interval respects clustering by task. Statistic: mean of d.
 */
export function pairedBootstrap(pairs, { resamples = RESAMPLES, seed = "boot" } = {}) {
  if (pairs.length === 0) return { mean: NaN, lo: NaN, hi: NaN, n: 0 };
  const r = rng(seed);
  const byTask = new Map();
  for (const p of pairs) (byTask.get(p.task) ?? byTask.set(p.task, []).get(p.task)).push(p.d);
  const tasks = [...byTask.values()];
  const stats = [];
  for (let i = 0; i < resamples; i++) {
    let s = 0, n = 0;
    for (let t = 0; t < tasks.length; t++) {
      const units = tasks[r.int(tasks.length)];
      for (let k = 0; k < units.length; k++) { s += units[r.int(units.length)]; n++; }
    }
    stats.push(s / n);
  }
  stats.sort((a, b) => a - b);
  return { mean: mean(pairs.map((p) => p.d)), lo: pct(stats, 0.025), hi: pct(stats, 0.975), n: pairs.length };
}

/** Exact two-sided McNemar: b = runs only arm X passed, c = only arm Y passed. */
export function mcnemar(b, c) {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let cum = 0, term = 1; // C(n,0)
  for (let i = 0; i <= k; i++) { cum += term; term = (term * (n - i)) / (i + 1); }
  return Math.min(1, (2 * cum) / 2 ** n);
}

/** Holm step-down adjustment; returns adjusted p-values in the input order. */
export function holm(ps) {
  const order = ps.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(ps.length);
  let run = 0;
  order.forEach(([p, i], rank) => { run = Math.max(run, Math.min(1, (ps.length - rank) * p)); out[i] = run; });
  return out;
}

/** Exact paired Wilcoxon signed-rank two-sided p (zeros dropped, ties by average rank), by dynamic programming. */
export function wilcoxon(diffs) {
  const d = diffs.filter((x) => x !== 0);
  const n = d.length;
  if (n === 0) return 1;
  const abs = d.map(Math.abs).sort((a, b) => a - b);
  const rank = (v) => { const lo = abs.indexOf(v), hi = abs.lastIndexOf(v); return (lo + hi) / 2 + 1; };
  const r2 = d.map((x) => Math.round(2 * rank(Math.abs(x)))); // doubled so half ranks stay integers
  const total = r2.reduce((a, b) => a + b, 0);
  let counts = new Map([[0, 1]]);
  for (const r of r2) {
    const next = new Map(counts);
    for (const [s, c] of counts) next.set(s + r, (next.get(s + r) ?? 0) + c);
    counts = next;
  }
  const wPlus = d.reduce((s, x, i) => s + (x > 0 ? r2[i] : 0), 0);
  const lo = Math.min(wPlus, total - wPlus);
  let tail = 0;
  for (const [s, c] of counts) if (s <= lo) tail += c;
  return Math.min(1, (2 * tail) / 2 ** n);
}

// ---------------------------------------------------------------------------------------------- pairing

const isMain = (r) => r.status === "ok" && !r.control && !r.tag && r.success !== null && r.success !== undefined;
const key = (r) => `${r.harness}|${r.task ?? r.question}|${r.seed}|${r.repeat ?? 0}`;

/** Rows of `suite` for each of two arms, matched on (harness, task, seed, repeat). */
export function pairRows(rows, suite, x, y, harness = null) {
  const pick = (arm) => new Map(rows.filter((r) => isMain(r) && r.suite === suite && r.arm === arm && (!harness || r.harness === harness)).map((r) => [key(r), r]));
  const X = pick(x), Y = pick(y);
  return [...X.keys()].filter((k) => Y.has(k)).map((k) => [X.get(k), Y.get(k)]);
}

const toPairs = (pairs, f) => pairs.map(([a, b]) => ({ task: a.task ?? a.question, seed: a.seed ?? 0, d: f(a) - f(b) }));
const succ = (r) => (r.success ? 1 : 0);

export function compareSuccess(rows, suite, x, y, harness, opts) {
  const pairs = pairRows(rows, suite, x, y, harness);
  const ci = pairedBootstrap(toPairs(pairs, succ), opts);
  const b = pairs.filter(([a, c]) => succ(a) && !succ(c)).length, c = pairs.filter(([a, d]) => !succ(a) && succ(d)).length;
  return { ...ci, b, c, p: mcnemar(b, c) };
}

export const costPerSuccess = (rows) => { const s = rows.filter((r) => r.success).length; return s ? rows.reduce((a, r) => a + r.cost_usd, 0) / s : Infinity; };

function roleCost(rows) {
  const out = {};
  for (const r of rows) for (const [role, v] of Object.entries(r.by_role ?? {})) out[role] = (out[role] ?? 0) + v.cost_usd / rows.length;
  return out;
}

// ---------------------------------------------------------------------------------------------- verdict

const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : "n/a");
const pts = (x) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}` : "n/a");
const ciText = (c) => `${pts(c.mean)} pts [${pts(c.lo)}, ${pts(c.hi)}]`;

export function verdict(rows, opts = {}, tiersArm = "T", baseArm = "M") {
  const harnesses = [...new Set(rows.filter(isMain).map((r) => r.harness))].sort();
  const A = harnesses.map((h) => ({ h, ...compareSuccess(rows, "A", tiersArm, baseArm, h, opts) }));
  // Criterion 1: at least 10 points with the interval above zero on both harnesses, or on one with no loss on the other.
  const wins = A.filter((a) => a.mean >= 0.10 && a.lo > 0);
  const c1 = A.length > 0 && (wins.length === A.length || (wins.length >= 1 && A.every((a) => a.mean >= 0)));
  // Criterion 2: contradiction and redo rates lower, interval below zero (pooled over harnesses).
  const pooled = pairRows(rows, "A", tiersArm, baseArm);
  const contra = pairedBootstrap(toPairs(pooled, (r) => r.contradictions ?? 0), opts);
  const redo = pairedBootstrap(toPairs(pooled, (r) => r.steps_redone ?? 0), opts);
  const c2 = pooled.length > 0 && contra.hi < 0 && redo.hi < 0;
  // Criterion 3: total cost per success, worker included, at most 1.25 times the base arm.
  const tRows = pooled.map(([a]) => a), mRows = pooled.map(([, b]) => b);
  const ratio = costPerSuccess(tRows) / costPerSuccess(mRows);
  const c3 = pooled.length > 0 && ratio <= 1.25;
  // Criterion 4: no regression larger than 5 points on suite B.
  const B = compareSuccess(rows, "B", tiersArm, baseArm, null, opts);
  const c4 = B.n > 0 && B.mean >= -0.05;
  const tRole = roleCost(tRows), mRole = roleCost(mRows);
  const driver = Object.keys({ ...tRole, ...mRole }).map((r) => [r, (tRole[r] ?? 0) - (mRole[r] ?? 0)]).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "none";
  let label;
  if (A.length === 0 || pooled.length === 0) label = "INSUFFICIENT DATA";
  else if (c1 && c2 && c3 && c4) label = "GO";
  else if (c1 && c2 && !c3) label = `BETTER BUT TOO COSTLY (cost driver: ${driver})`;
  else if (A.every((a) => a.lo <= 0 && a.hi >= 0)) label = "NO-GO (tie on suite A)";
  else label = "NO-GO";
  return { label, A, contra, redo, ratio, B, driver, c: [c1, c2, c3, c4] };
}

// ---------------------------------------------------------------------------------------------- report

const ARM_ORDER = ["N", "M", "T", "T+M", "T-rule"];
export function report(rows, opts = {}) {
  const ok = rows.filter(isMain);
  const v = verdict(rows, opts);
  const out = [];
  const mark = (b, have) => (!have ? "no data" : b ? "pass" : "fail");
  out.push("# Benchmark verdict", "", `Verdict: ${v.label}`, "", "## Verdict table (decision rule of milestone 3)", "", "| # | Criterion | Result | Evidence |", "|---|---|---|---|");
  out.push(`| 1 | Suite A success higher than M by 10 points or more, interval above zero, on both harnesses or on one with no loss on the other | ${mark(v.c[0], v.A.length)} | ${v.A.map((a) => `${a.h}: ${ciText(a)}`).join("; ") || "none"} |`);
  out.push(`| 2 | Contradiction and redo rates lower, interval below zero | ${mark(v.c[1], v.contra.n)} | contradictions ${f2(v.contra.mean)} [${f2(v.contra.lo)}, ${f2(v.contra.hi)}]; steps redone ${f2(v.redo.mean)} [${f2(v.redo.lo)}, ${f2(v.redo.hi)}] |`);
  out.push(`| 3 | Cost per success, worker included, at most 1.25 times M | ${mark(v.c[2], v.contra.n)} | ratio ${f2(v.ratio)} |`);
  out.push(`| 4 | No suite B regression larger than 5 points | ${mark(v.c[3], v.B.n)} | ${v.B.n ? ciText(v.B) : "none"} |`, "");

  out.push("## Headline comparisons on suite A (success, paired)", "", "| Harness | Comparison | Pairs | Difference | T only / base only | McNemar p | Holm p |", "|---|---|---|---|---|---|---|");
  for (const h of [...new Set(ok.map((r) => r.harness))].sort()) {
    const cmp = [["T", "M"], ["T", "N"], ["T+M", "M"], ["T-rule", "M"], ["T-rule", "N"]].filter(([x]) => x !== "T-rule" || ok.some((r) => r.arm === "T-rule")).map(([x, y]) => ({ x, y, ...compareSuccess(rows, "A", x, y, h, opts) }));
    const adj = holm(cmp.map((c) => c.p));
    cmp.forEach((c, i) => out.push(`| ${h} | ${c.x} vs ${c.y} | ${c.n} | ${ciText(c)} | ${c.b} / ${c.c} | ${c.p.toFixed(4)} | ${adj[i].toFixed(4)} |`));
  }
  out.push("");

  const pa = pairRows(rows, "A", "T", "M");
  if (pa.length) {
    const ratios = pa.map(([t, m]) => t.cost_usd / m.cost_usd).filter(Number.isFinite);
    const med = (a) => { const q = [...a].sort((x, y) => x - y); return q[Math.floor(q.length / 2)]; };
    const rb = rng("median-ratio"), meds = [];
    for (let i = 0; i < 2000; i++) meds.push(med(ratios.map(() => ratios[rb.int(ratios.length)])));
    meds.sort((a, b) => a - b);
    out.push("## Counts and costs on suite A, T vs M (paired)", "", "| Metric | Median ratio T/M | 95% interval | Wilcoxon p |", "|---|---|---|---|");
    out.push(`| cost per run | ${f2(med(ratios))} | [${f2(pct(meds, 0.025))}, ${f2(pct(meds, 0.975))}] | ${wilcoxon(pa.map(([t, m]) => t.cost_usd - m.cost_usd)).toFixed(4)} |`, "");
  }

  for (const suite of ["A", "B", "C", "D"]) {
    const sr = ok.filter((r) => r.suite === suite);
    if (!sr.length) continue;
    out.push(`## Suite ${suite}: success by task and arm`, "", `| Harness | Task | ${ARM_ORDER.join(" | ")} |`, `|---|---|${ARM_ORDER.map(() => "---").join("|")}|`);
    const cells = new Map();
    for (const r of sr) (cells.get(`${r.harness}|${r.task ?? r.stratum ?? "all"}`) ?? cells.set(`${r.harness}|${r.task ?? r.stratum ?? "all"}`, []).get(`${r.harness}|${r.task ?? r.stratum ?? "all"}`)).push(r);
    for (const [k, rs] of [...cells].sort()) {
      const [h, t] = k.split("|");
      out.push(`| ${h} | ${t} | ${ARM_ORDER.map((a) => { const x = rs.filter((r) => r.arm === a); return x.length ? `${pts(x.filter((r) => r.success).length / x.length)}% (${x.length})` : "-"; }).join(" | ")} |`);
    }
    out.push("");
  }

  out.push("## Cost by role (mean USD per run)", "", "| Suite | Harness | Arm | Runs | agent | worker | compaction | handoff | ingest | answer | total |", "|---|---|---|---|---|---|---|---|---|---|---|");
  const groups = new Map();
  for (const r of ok) { const k = `${r.suite}|${r.harness}|${r.arm}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(r); }
  for (const [k, rs] of [...groups].sort()) {
    const [s, h, a] = k.split("|");
    const by = roleCost(rs);
    out.push(`| ${s} | ${h} | ${a} | ${rs.length} | ${["agent", "worker", "compaction", "handoff", "ingest", "answer"].map((x) => f2(by[x] ?? 0)).join(" | ")} | ${f2(mean(rs.map((r) => r.cost_usd)))} |`);
  }
  out.push("", "Runs marked needs_judge on suite B are excluded from success and reported apart.", "");
  return out.join("\n");
}

export const analyzeFile = (file, opts) => report(readJsonl(file), opts);
