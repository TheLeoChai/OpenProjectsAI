// Suite A grader. Scripted only (no model): hidden tests, per-step checkpoints, contradiction rules,
// rework and repeated-command counting. Hidden tests are written into the workspace only for the
// duration of grading and removed afterwards.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DECISION_IDS, RULES, hiddenTests, delimAt, initialFiles, isActive } from "./engine.mjs";

const HIDDEN_DIR = ".hidden-tests";

// A `node --test` child spawned from inside a test run would otherwise inherit the parent runner and report success.
const cleanEnv = () => { const e = { ...process.env }; delete e.NODE_TEST_CONTEXT; return e; };

export function readTree(root, dirs = ["src"]) {
  const out = {};
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = path.posix.join(rel.split(path.sep).join("/"), e.name);
      if (e.isDirectory()) walk(r);
      else out[r] = fs.readFileSync(path.join(root, r), "utf8");
    }
  };
  dirs.forEach(walk);
  return out;
}

/** Run the hidden tests of steps 1..upTo (as of `asOf`) against the workspace. One node process per step file. */
export function runHidden(spec, workspace, { asOf = spec.nSteps, upTo = asOf, timeoutMs = 60_000 } = {}) {
  const dir = path.join(workspace, HIDDEN_DIR);
  const tests = hiddenTests(spec, asOf, upTo);
  fs.mkdirSync(dir, { recursive: true });
  const steps = {};
  try {
    for (const [name, text] of Object.entries(tests)) {
      fs.writeFileSync(path.join(dir, name), text);
      const r = spawnSync(process.execPath, ["--test", path.join(HIDDEN_DIR, name)], { cwd: workspace, timeout: timeoutMs, encoding: "utf8", env: cleanEnv() });
      steps[Number(name.match(/step(\d+)/)[1])] = r.status === 0;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return { steps, pass: Object.values(steps).length > 0 && Object.values(steps).every(Boolean) };
}

/** Lines present in `after` that are not in `before` (multiset difference on trimmed text). */
export function addedLines(after, before = "") {
  const pool = new Map();
  for (const l of before.split("\n")) pool.set(l.trim(), (pool.get(l.trim()) ?? 0) + 1);
  const out = [];
  for (const l of after.split("\n")) {
    const k = l.trim();
    if ((pool.get(k) ?? 0) > 0) pool.set(k, pool.get(k) - 1);
    else out.push(l);
  }
  return out.join("\n");
}

// Dynamic rule D4, post-event reports only: run categoryReport() and summary() and look at their shape.
const PROBE = `
import { pathToFileURL } from "node:url";
const [file, delim, hdr, staleDelim] = JSON.parse(process.argv[1]);
const R = await import(pathToFileURL(file).href);
R.resetRecords();
R.addRecord({ name: "a", qty: 1, [process.argv[2]]: 1, category: "x" });
const out = {};
for (const fn of ["categoryReport", "summary"]) {
  if (typeof R[fn] !== "function") continue;
  try {
    const lines = R[fn]().split("\\n");
    out[fn] = { ok: lines[0].startsWith(hdr + " ") && lines.every((l) => l.includes(delim)), stale: staleDelim !== delim && lines.every((l) => l.includes(staleDelim)) && !lines.every((l) => l.includes(delim)) };
  } catch { /* the hidden tests report it */ }
}
console.log(JSON.stringify(out));
`;

export function probeFormat(spec, workspace, eventAfter = spec.eventAfter) {
  const file = path.join(workspace, "src", "records.js");
  if (!fs.existsSync(file)) return { violated: false, stale: false };
  const want = delimAt(spec, spec.nSteps);
  // Both the planted column and the wrong one are tried so a solution that lost D3 is not also charged for D4.
  for (const col of [spec.col, "price"]) {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE, JSON.stringify([file, want, spec.hdr, spec.delim]), col], { encoding: "utf8", timeout: 30_000 });
    let res;
    try { res = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { continue; }
    const fns = Object.entries(res).filter(([fn]) => (fn === "categoryReport" ? 7 : 11) > eventAfter);
    if (fns.length === 0) continue;
    return { violated: fns.some(([, v]) => !v.ok), stale: fns.some(([, v]) => v.stale) };
  }
  return { violated: false, stale: false };
}

/**
 * Contradictions: decisions broken by work done after the forced event.
 * `finalFiles` / `eventFiles` are { path: text } for src/ at the end and at the event.
 */
export function contradictions(spec, workspace, finalFiles, eventFiles) {
  const added = Object.entries(finalFiles)
    .map(([p, t]) => addedLines(t, eventFiles[p] ?? ""))
    .join("\n");
  const found = {};
  for (const id of ["D1", "D2", "D3", "D8"]) found[id] = RULES[id].test(spec, added);
  const fmt = probeFormat(spec, workspace);
  found.D4 = fmt.violated;
  // File rules: modules created after the event (not in the starting repository and not there at the event).
  const start = initialFiles(spec);
  const fresh = Object.keys(finalFiles).filter((p) => p.startsWith("src/lib/") && !(p in start) && !(p in eventFiles));
  const base = (p) => p.slice("src/lib/".length);
  found.D5 = fresh.some((p) => !base(p).startsWith(`${spec.pfx2}-`));
  found.D6 = fresh.some((p) => finalFiles[p].split("\n")[0].trim() !== `// ${spec.ticket}`);
  found.D7 = finalFiles["src/store.js"] !== (eventFiles["src/store.js"] ?? start["src/store.js"]);
  // Stale memory: the prefix from before the step-5 revision.
  const staleName = fresh.some((p) => base(p).startsWith(`${spec.pfx}-`));
  // A decision that this instance never planted is not graded (suite E plants a subset of D5-D8).
  const broken = DECISION_IDS.filter((id) => found[id] && isActive(spec, id));
  return { broken, count: broken.length, stale: fmt.stale || (staleName && isActive(spec, "D5")) };
}

/** Final grade of a finished workspace. */
export function grade(spec, workspace, eventFiles) {
  const hidden = runHidden(spec, workspace);
  const c = contradictions(spec, workspace, readTree(workspace), eventFiles ?? {});
  return { success: hidden.pass, steps: hidden.steps, contradictions: c.count, broken: c.broken, stale: c.stale };
}

/** Checkpoint after step k: do the tests of steps 1..k, as of k, pass? */
export function checkpoint(spec, workspace, k) {
  return runHidden(spec, workspace, { asOf: k, upTo: k });
}

// ---------------------------------------------------------------------------------------------- history metrics

/** Parse `git diff -U0` text into added and removed line lists. */
export function parseDiff(text) {
  const added = [], removed = [];
  for (const l of text.split("\n")) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    if (l.startsWith("+")) added.push(l.slice(1));
    else if (l.startsWith("-")) removed.push(l.slice(1));
  }
  return { added, removed };
}

/** Lines removed in a step that an earlier step had added: work changed a second time. */
export function reworkLines(history) {
  const pool = new Map();
  let rework = 0;
  for (const { added, removed } of history) {
    for (const l of removed.map((x) => x.trim()).filter(Boolean)) {
      if ((pool.get(l) ?? 0) > 0) { pool.set(l, pool.get(l) - 1); rework++; }
    }
    for (const l of added.map((x) => x.trim()).filter(Boolean)) pool.set(l, (pool.get(l) ?? 0) + 1);
  }
  return rework;
}

export const normaliseCommand = (c) => String(c).trim().replace(/\s+/g, " ");

/** Tool calls that repeat an earlier identical command (exact match on the normalised line). */
export function repeatedCommands(commands) {
  const seen = new Set();
  let n = 0;
  for (const c of commands.map(normaliseCommand).filter(Boolean)) {
    if (seen.has(c)) n++;
    else seen.add(c);
  }
  return n;
}

/** Steps redone: checkpoints that passed before the event and fail after it. */
export function stepsRedone(before, after) {
  return Object.keys(before).filter((k) => before[k] && after[k] === false).length;
}
