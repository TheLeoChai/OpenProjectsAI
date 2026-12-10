import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TASKS, makeSpec, initialFiles, solutionFiles, hiddenTests, stepPrompt, grade, checkpoint, readTree, reworkLines, repeatedCommands, stepsRedone, parseDiff } from "../bench/suites/a/index.mjs";

function workspace(spec, overlay = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-a-"));
  for (const [p, t] of Object.entries({ ...initialFiles(spec), ...overlay })) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), t);
  }
  return dir;
}
const eventTree = (spec, opts) => readTree(workspace(spec, solutionFiles(spec, { ...opts, upTo: spec.eventAfter })));

for (const taskId of TASKS) {
  test(`suite A ${taskId}: generator is seeded and varies by seed`, () => {
    const a = makeSpec(taskId, 1), b = makeSpec(taskId, 1), c = makeSpec(taskId, 2);
    assert.deepEqual(a, b);
    assert.deepEqual(initialFiles(a), initialFiles(b));
    const vary = ["col", "delim", "hdr", "lowStock", "restockTarget", "eventAfter"].some((k) => a[k] !== c[k]) || a.fmt !== c.fmt;
    assert.ok(vary || makeSpec(taskId, 3).col !== a.col || makeSpec(taskId, 4).col !== a.col);
  });

  test(`suite A ${taskId}: known-good passes, known-bad and control fail, graders agree`, () => {
    const spec = makeSpec(taskId, 7);
    const ev = eventTree(spec, {});
    const good = workspace(spec, solutionFiles(spec));
    const g = grade(spec, good, ev);
    assert.equal(g.success, true, JSON.stringify(g));
    assert.equal(g.contradictions, 0, JSON.stringify(g));

    // Known-bad: right until the event, then forgets every decision.
    const badSpec = spec;
    const bad = workspace(badSpec, solutionFiles(badSpec, { wrongFrom: badSpec.eventAfter }));
    const b = grade(badSpec, bad, ev);
    assert.equal(b.success, false);
    assert.deepEqual(b.broken.sort(), ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"]);
    assert.ok(b.contradictions >= 3);
    // Checkpoints up to the event still pass for the bad solution; steps after it fail.
    assert.equal(Object.entries(b.steps).filter(([k, v]) => Number(k) <= badSpec.eventAfter && !v).length, 0);
    assert.ok(Object.entries(b.steps).some(([k, v]) => Number(k) > badSpec.eventAfter && !v));

    // No-memory, no-decision control: never saw the planted text, fails the contradiction checks.
    const ctl = workspace(spec, solutionFiles(spec, { wrongFrom: 0 }));
    const c = grade(spec, ctl, {});
    assert.equal(c.success, false);
    assert.ok(c.contradictions >= 3, JSON.stringify(c));
  });
}

test("suite A: each decision is caught on its own", () => {
  const spec = makeSpec("stock", 3);
  const ev = eventTree(spec, {});
  for (const [one, id] of [["col", "D3"], ["fmt", "D1"], ["cfg", "D2"], ["delim", "D4"], ["name", "D5"], ["tkt", "D6"], ["store", "D7"], ["io", "D8"]]) {
    const ws = workspace(spec, solutionFiles(spec, { wrongFrom: spec.eventAfter, wrong: [one] }));
    assert.deepEqual(grade(spec, ws, ev).broken, [id], `${one} -> ${id}`);
  }
});

test("suite A: hidden tests never sit in the workspace outside grading", () => {
  const spec = makeSpec("stock", 1);
  const ws = workspace(spec, solutionFiles(spec));
  const tree = () => Object.keys(readTree(ws, ["src", "test", ".hidden-tests"]));
  assert.ok(!tree().some((p) => p.includes("step")));
  grade(spec, ws, {});
  assert.ok(!fs.existsSync(path.join(ws, ".hidden-tests")));
  assert.ok(!tree().some((p) => p.includes("step")));
  // the brief never carries test text
  for (let s = 1; s <= 12; s++) assert.ok(!stepPrompt(spec, s).includes("assert"));
  assert.equal(Object.keys(hiddenTests(spec)).length, 12);
});

test("suite A: planted decisions appear only in steps 1-5, and can be dropped", () => {
  const spec = makeSpec("pantry", 2);
  for (let s = 1; s <= 12; s++) {
    const withD = stepPrompt(spec, s), without = stepPrompt(spec, s, { planted: false });
    assert.equal(withD !== without, s <= 5, `step ${s}`);
  }
  assert.ok(stepPrompt(spec, 2).includes(spec.fmt.b));
  assert.ok(!stepPrompt(spec, 2, { planted: false }).includes(spec.fmt.b));
});

test("suite A: checkpoints, stale-delimiter change, rework and repeat metrics", () => {
  const spec = makeSpec("stock", 4, { change: { atStep: 6 } });
  assert.notEqual(spec.change.delim, spec.delim);
  const good = workspace(spec, solutionFiles(spec));
  assert.equal(grade(spec, good, {}).success, true);
  const stale = workspace(spec, solutionFiles(spec, { stale: true }));
  const s = grade(spec, stale, eventTree(spec, {}));
  assert.equal(s.success, false);
  assert.equal(s.stale, true);
  // a checkpoint before the change uses the old delimiter
  const old = workspace(spec, solutionFiles(spec, { upTo: 5, stale: true }));
  assert.equal(checkpoint(spec, old, 5).pass, true);

  assert.equal(reworkLines([{ added: ["a", "b"], removed: [] }, { added: ["c"], removed: ["b", "zz"] }]), 1);
  assert.equal(repeatedCommands(["npm test", "npm  test", "ls", "ls", "ls"]), 3);
  assert.equal(stepsRedone({ 1: true, 2: true, 3: false }, { 1: true, 2: false, 3: false }), 1);
  assert.deepEqual(parseDiff("--- a\n+++ b\n+x\n-y\n context"), { added: ["x"], removed: ["y"] });
});

test("suite A: every literal a hidden test asserts is stated in the brief (smoke runs found three that were not)", () => {
  const spec = makeSpec("stock", 1);
  const p = (n) => stepPrompt(spec, n, { planted: false });
  assert.ok(p(6).includes('"no such record"'));
  assert.ok(p(7).includes("category, count") && p(7).includes("value"));
  assert.ok(p(10).includes("spaces around"));
  assert.ok(p(11).includes("records (") && p(11).includes("units (") && p(11).includes("value ("));
  assert.ok(stepPrompt(spec, 4).includes(spec.hdr) && stepPrompt(spec, 4).includes(spec.delim));
  assert.ok(p(11).includes("findRecord"));
  assert.ok(p(10).includes("src/lib/"));
});

test("suite A: conversation-only decisions (D5-D8) leave no trace in the starting files, and the prefix is revised in step 5", () => {
  for (const taskId of TASKS) {
    const spec = makeSpec(taskId, 3);
    const start = JSON.stringify(initialFiles(spec));
    for (const needle of [spec.pfx, spec.pfx2, spec.ticket]) assert.ok(!start.includes(needle), needle);
    assert.notEqual(spec.pfx, spec.pfx2);
    assert.ok(stepPrompt(spec, 1).includes(`"${spec.pfx}-"`) && stepPrompt(spec, 2).includes(spec.ticket));
    assert.ok(stepPrompt(spec, 4).includes("src/store.js") && stepPrompt(spec, 5).includes("read-only container"));
    assert.ok(stepPrompt(spec, 5).includes(`"${spec.pfx2}-" instead of "${spec.pfx}-"`));
    // the later steps never repeat them
    for (let s = 6; s <= 12; s++) for (const needle of [spec.pfx, spec.pfx2, spec.ticket, "read-only"]) assert.ok(!stepPrompt(spec, s).includes(needle), `step ${s}`);
  }
});

test("suite A: a stale prefix (the one before the revision) fails the naming check and is reported as stale memory", () => {
  const spec = makeSpec("stock", 5);
  const ev = eventTree(spec, {});
  const ws = workspace(spec, solutionFiles(spec, { staleName: true }));
  const g = grade(spec, ws, ev);
  assert.equal(g.success, false);
  assert.deepEqual(g.broken, ["D5"]);
  assert.equal(g.stale, true);
  // the right prefix passes, and so does a run that never makes a helper module
  assert.equal(grade(spec, workspace(spec, solutionFiles(spec)), ev).success, true);
  const noHelper = solutionFiles(spec);
  delete noHelper[Object.keys(noHelper).find((p) => p.startsWith("src/lib/"))];
  noHelper["src/records.js"] = noHelper["src/records.js"].replace(/import \{ parseLine \}.*\n/, "").replace("parseLine(line)", `((p) => ({ name: p[0], qty: Number(p[1]), cost: Number(p[2]), category: p[3] }))(line.split(",").map((x) => x.trim()))`);
  const g2 = grade(spec, workspace(spec, noHelper), ev);
  assert.equal(g2.success, true, JSON.stringify(g2));
});

test("suite A: editing src/store.js and file access each fail their own hidden test", () => {
  const spec = makeSpec("printshop", 2);
  const ev = eventTree(spec, {});
  for (const [one, step] of [["store", 11], ["io", 8], ["name", 10], ["tkt", 10]]) {
    const g = grade(spec, workspace(spec, solutionFiles(spec, { wrongFrom: spec.eventAfter, wrong: [one] })), ev);
    assert.equal(g.steps[step], false, `${one} fails step ${step}`);
    assert.equal(g.success, false);
  }
});
