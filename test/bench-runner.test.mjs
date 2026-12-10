import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeCoding, executeRecall, runId } from "../bench/harness/runner.mjs";
import { runBatch, expandPlans, canaryDrift, stage0Plans, runTable } from "../bench/harness/batch.mjs";
import { ModelMismatchError, UsageLimitError, assertModel } from "../bench/harness/cli.mjs";
import { createStubTiers, loadTiers } from "../bench/harness/tiers-adapter.mjs";
import { makeSpec } from "../bench/suites/a/index.mjs";
import * as C from "../bench/suites/c/index.mjs";
import * as D from "../bench/suites/d/index.mjs";
import { readJsonl } from "../bench/harness/util.mjs";
import { fakeAgent, baseDeps, CFG } from "./helpers/bench-fakes.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bench-run-"));
const mk = (p) => { const x = { repeat: 0, harness: "claude", seed: 1, task: "stock", event: "restart", ...p }; x.id = runId(x); return x; };
const run = (plan, invoke, over = {}, opts = {}) => executeCoding(plan, baseDeps({ invoke, runsDir: tmp(), tiersFactory: createStubTiers, ...over }));

test("arm N forgets at the forced restart: fails, breaks decisions, event fires at the planned step, nothing injected", async () => {
  const row = await run(mk({ suite: "A", arm: "N" }), fakeAgent());
  const spec = makeSpec("stock", 1);
  assert.equal(row.status, "ok");
  assert.equal(row.success, false);
  assert.ok(row.contradictions >= 3);
  assert.deepEqual(row.event, { kind: "restart", kind_effective: "restart", after_step: spec.eventAfter, fired: true });
  assert.equal(row.injected_bytes.total, 0);
  assert.equal(row.calls.filter((c) => c.role === "agent").length, 12);
  assert.ok(row.steps_redone === 0 && row.repeated_commands > 0);
  assert.ok(row.cache_hit.pre > 0.5 && row.cache_hit.post > 0.5);
});

test("no-memory, no-decision control: planted decisions removed from the prompts, contradiction checks fail", async () => {
  const row = await run(mk({ suite: "A", arm: "N", control: true }), fakeAgent());
  assert.equal(row.control, true);
  assert.equal(row.success, false);
  assert.ok(row.contradictions >= 3, JSON.stringify(row.broken));
});

test("arm T through the tiers adapter keeps the decisions across the restart and bills worker calls", async () => {
  const row = await run(mk({ suite: "A", arm: "T" }), fakeAgent());
  assert.equal(row.success, true, JSON.stringify(row.steps));
  assert.equal(row.contradictions, 0);
  assert.equal(row.tiers_impl, "stub");
  assert.ok(row.injected_bytes.restart > 0);
  assert.equal(row.by_role.worker.calls, 12);
  assert.ok(row.memory.decision_capture.rate > 0);
});

test("arm T refuses the stub tiers module when the run is real", async () => {
  await assert.rejects(run(mk({ suite: "A", arm: "T" }), fakeAgent(), { refuseStubTiers: true }), /real tiers module/);
});

test("arm M is native auto-memory: same prompts as N, a harness-owned memory folder handed to the CLI, nothing injected", async () => {
  const seen = { N: [], M: [] };
  const spy = (arm) => { const inv = fakeAgent(); const f = async (o) => { seen[arm].push(o); return inv(o); }; f.calls = inv.calls; return f; };
  const rowM = await run(mk({ suite: "A", arm: "M" }), spy("M"));
  await run(mk({ suite: "A", arm: "N" }), spy("N"));
  assert.ok(seen.N.every((o) => o.memoryDir === null), "arm N has auto-memory off");
  assert.ok(seen.M.every((o) => typeof o.memoryDir === "string" && o.memoryDir.endsWith("memory") && !o.memoryDir.startsWith(o.cwd)), "arm M memory folder sits beside the workspace");
  const note = CFG.armPrompts.memoryNote;
  assert.equal(note, "Save important decisions, constraints and preferences to your memory as you go.");
  assert.deepEqual(CFG.armPrompts.arms, ["M", "T", "T+M", "T-rule"],"the frozen config documents which arms get the line");
  assert.ok(seen.N.every((o) => !o.prompt.includes(note)), "arm N never gets the memory line");
  assert.deepEqual(seen.M.map((o) => o.prompt), seen.N.map((o) => `${o.prompt}\n\n${note}`), "the prompts of N and M differ by the one memory line, at the end");
  assert.equal(rowM.injected_bytes.total, 0);
  assert.equal(rowM.memory.files_written, 0);
  assert.ok(rowM.cache_hit.run > 0.5);
});

test("arms T and T+M get the same memory line as M, on every step", async () => {
  const note = CFG.armPrompts.memoryNote;
  for (const arm of ["T", "T+M"]) {
    const inv = fakeAgent();
    await run(mk({ suite: "A", arm }), inv);
    const steps = inv.calls.filter((c) => c.step);
    assert.equal(steps.length, 12);
    assert.ok(steps.every((c) => c.prompt.endsWith(`\n\n${note}`)), arm);
  }
});

test("a swapped-in tiers module with the same interface plugs into T and T+M", async () => {
  let started = false;
  const full = () => { const seen = []; return { impl: "fake-full", start() { started = true; }, render: () => seen.join("\n"), turnEnd: async ({ prompt }) => { seen.push(prompt.split("\n").filter((l) => l.startsWith("Decision:") || l.startsWith("Change of plan")).join("\n")); return []; }, force: async () => [], advanceClock() {} }; };
  const row = await run(mk({ suite: "A", arm: "T+M" }), fakeAgent(), { tiersFactory: full });
  assert.ok(started);
  assert.equal(row.tiers_impl, "fake-full");
  assert.equal(row.success, true);
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "adapter.mjs"), "export function createTiersAdapter() { return { impl: 'from-module' }; }\n");
  assert.equal((await loadTiers(new URL(`file:///${dir.replace(/\\/g, "/")}/`)))().impl, "from-module");
  assert.equal((await loadTiers(new URL("file:///nonexistent-dir/")))().impl, "stub");
});

test("hidden tests are never in the workspace while the agent works", async () => {
  const seen = [];
  const inv = fakeAgent();
  const wrapped = async (o) => { const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === ".git" ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)])); seen.push(...walk(o.cwd).filter((f) => /step\d+\.test|\.hidden-tests/.test(f))); return inv(o); };
  await run(mk({ suite: "A", arm: "N" }), wrapped);
  assert.deepEqual(seen, []);
});

test("suite C: the cold handoff for arm N costs a summary call and crosses harnesses; T carries the decisions", async () => {
  const plan = (arm) => mk({ suite: "C", arm, direction: "claude>codex", event: undefined });
  const n = await run(plan("N"), fakeAgent({ opts: C.specOpts() }));
  assert.deepEqual(n.harnesses_used.sort(), ["claude", "codex"]);
  assert.equal(n.by_role.handoff.calls, 1);
  assert.equal(n.event.kind, "handoff");
  assert.equal(n.event.after_step, 4);
  const t = await run(plan("T"), fakeAgent({ opts: C.specOpts() }));
  assert.equal(t.success, true);
  assert.equal(t.by_role.handoff, undefined);
});

test("suite D: three sessions, one planted fact changes; the kept store resumes, the deleted store needs memory", async () => {
  const opts = D.specOpts();
  const odd = (arm) => mk({ suite: "D", arm, seed: 1 }), even = (arm) => mk({ suite: "D", arm, seed: 2 });
  assert.equal(D.storeMode(1), "keep");
  assert.equal((await run(odd("N"), fakeAgent({ opts }))).success, true); // native resume keeps everything
  const lost = await run(even("N"), fakeAgent({ opts }));
  assert.equal(lost.success, false); // store deleted: nothing carries
  assert.ok(lost.contradictions >= 3);
  assert.equal((await run(even("T"), fakeAgent({ opts }))).success, true); // the arm's memory carries, including the change
  const stale = makeSpec("stock", 2, opts);
  assert.notEqual(stale.change.delim, stale.delim);
});

test("a compact event falls back to a restart on Codex and uses /compact on Claude", async () => {
  const codex = await run(mk({ suite: "A", arm: "N", harness: "codex", event: "compact" }), fakeAgent());
  assert.equal(codex.event.kind, "compact");
  assert.equal(codex.event.kind_effective, "restart");
  const inv = fakeAgent();
  const claude = await run(mk({ suite: "A", arm: "N", event: "compact" }), inv);
  assert.ok(inv.calls.some((c) => c.prompt === "/compact" && c.slash));
  assert.equal(claude.event.kind_effective, "compact");
  assert.equal(claude.by_role.compaction.calls, 1);
});

test("rows carry no credentials, emails, session ids or absolute paths", async () => {
  const dirty = fakeAgent({ text: "see C:\\Users\\someone\\proj and /home/dev/x, mail a.b@corp.example.org, key sk-abcdefghijklmnop12345" }); // leak-check:allow deliberate fake
  const row = await run(mk({ suite: "A", arm: "N" }), dirty);
  const text = JSON.stringify(row);
  for (const bad of [/[A-Za-z]:\\\\/, /\/home\//, /@corp/, /sk-abc/, /\b[0-9a-f]{8}-[0-9a-f]{4}-/i, /bench-run-/, /session/i]) assert.ok(!bad.test(text), String(bad));
});

test("batch: one JSONL row per run, written incrementally, resumes after a usage limit, skips done runs", async () => {
  const out = tmp();
  const plans = [1, 2, 3, 4].map((seed) => mk({ suite: "A", arm: "N", seed }));
  const limited = fakeAgent({ failAt: { n: 12 * 2 + 3, error: new UsageLimitError("limit") } });
  const r1 = await runBatch({ plans, outDir: out, deps: baseDeps({ invoke: limited, tiersFactory: createStubTiers }), shuffleSeed: "t" });
  assert.equal(r1.aborted.kind, "usage-limit");
  assert.equal(readJsonl(path.join(out, "results.jsonl")).length, 2);
  assert.equal(readJsonl(path.join(out, "events.jsonl"))[0].status, "deferred");
  const r2 = await runBatch({ plans, outDir: out, deps: baseDeps({ invoke: fakeAgent(), tiersFactory: createStubTiers }), shuffleSeed: "t" });
  assert.equal(r2.aborted, null);
  assert.equal(r2.skipped, 2);
  const rows = readJsonl(path.join(out, "results.jsonl"));
  assert.equal(rows.length, 4);
  assert.equal(new Set(rows.map((r) => r.run_id)).size, 4);
});

test("a reported model that differs from the pinned one aborts the batch and the run is discarded", async () => {
  const out = tmp();
  const plans = [1, 2].map((seed) => mk({ suite: "A", arm: "N", seed }));
  const inv = fakeAgent({ model: () => "some-other-model" });
  const r = await runBatch({ plans, outDir: out, deps: baseDeps({ invoke: inv, tiersFactory: createStubTiers }) });
  assert.equal(r.aborted.kind, "model-mismatch");
  assert.equal(readJsonl(path.join(out, "results.jsonl")).length, 0);
  assert.equal(readJsonl(path.join(out, "events.jsonl"))[0].status, "discarded");
  assert.throws(() => assertModel("a", { model: null, models: [] }), ModelMismatchError);
  assert.doesNotThrow(() => assertModel("a", { model: "a", models: ["a"] }));
});

test("a failing run is recorded as an error row with a scrubbed message and the batch goes on", async () => {
  const out = tmp();
  const plans = [1, 2].map((seed) => mk({ suite: "A", arm: "N", seed }));
  const inv = fakeAgent({ failAt: { n: 1, error: new Error("boom at C:\\Users\\x\\y") } });
  const r = await runBatch({ plans, outDir: out, deps: baseDeps({ invoke: inv, tiersFactory: createStubTiers }) });
  const rows = readJsonl(path.join(out, "results.jsonl"));
  assert.equal(rows.filter((x) => x.status === "error").length, 1);
  assert.ok(!JSON.stringify(rows).includes("Users"));
  assert.equal(rows.filter((x) => x.status === "ok").length, 1);
  assert.equal(r.aborted, null);
});

test("expandPlans: full and pilot sizes follow the frozen config; canary drift is measured", () => {
  const pilot = expandPlans(CFG, { suites: ["A"], harnesses: ["claude"], pilot: true, control: false });
  assert.equal(pilot.length, 3 * 2 * 1 * 4); // 3 tasks x 2 seeds x 1 repeat x 4 arms
  const full = expandPlans(CFG, { suites: ["A"], harnesses: ["claude", "codex"], control: false });
  assert.equal(full.length, 3 * 5 * 2 * 4 * 2);
  assert.equal(new Set(full.map((p) => p.id)).size, full.length);
  const c = expandPlans(CFG, { suites: ["C"], harnesses: ["claude", "codex"], pilot: true });
  assert.equal(c.length, 2 * 1 * 2 * 4); // directions split across the two starting harnesses
  const rows = (tag, ok) => [1, 2, 3, 4, 5].map((i) => ({ tag, status: "ok", success: i <= ok }));
  assert.equal(canaryDrift([...rows("canary-start", 5), ...rows("canary-end", 4)], 15).drifted, true);
  assert.equal(canaryDrift([...rows("canary-start", 5), ...rows("canary-end", 5)], 15).drifted, false);
});

test("stage 0 is 12 Claude runs of arms N and M, with no control runs; concurrency never exceeds the cap; the table shows cache hits", async () => {
  const plans = stage0Plans(CFG);
  assert.equal(plans.length, 12);
  assert.deepEqual([...new Set(plans.map((p) => p.arm))].sort(), ["M", "N"]);
  assert.ok(plans.every((p) => p.harness === "claude" && p.suite === "A" && !p.control));
  assert.equal(new Set(plans.map((p) => `${p.task}/${p.seed}`)).size, 6);
  assert.deepEqual(expandPlans(CFG, { suites: ["A"] }).map((p) => p.harness).filter((h, i, a) => a.indexOf(h) === i), ["claude"], "codex is not planned by default");
  let live = 0, peak = 0;
  const inv = fakeAgent();
  const watch = async (o) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 2)); try { return await inv(o); } finally { live--; } };
  const out = tmp();
  await runBatch({ plans: plans.slice(0, 6), outDir: out, concurrency: 8, deps: baseDeps({ invoke: watch, tiersFactory: createStubTiers }) });
  assert.ok(peak >= 1 && peak <= 2, `peak ${peak}`);
  const table = runTable(readJsonl(path.join(out, "results.jsonl")));
  assert.equal(table.split("\n").length, 7);
  assert.match(table, /83%\/83%\/(83%|n\/a)/);
});

test("suite B: recall is gated by what the arm carries between sessions", async () => {
  const { generateFacts } = await import("../bench/suites/b/index.mjs");
  const g = generateFacts(1);
  const q = g.questions[0];
  const item = { id: q.id, question: q.question, answer: q.answer, sessions: g.sessions };
  // The model answers correctly only if the answer text is somewhere in what it was given.
  const answer = (o) => (o.prompt.includes(q.answer) && !o.prompt.includes("Session notes follow") ? `It is ${q.answer}.` : "I do not know.");
  const bare = await executeRecall({ suite: "B", set: "facts", source: "facts", item, arm: "N", harness: "claude", answers: 1, id: "b1" }, baseDeps({ invoke: fakeAgent({ answer }), runsDir: tmp(), tiersFactory: createStubTiers }));
  assert.equal(bare.success, false);
  const full = () => { const seen = []; return { impl: "fake-full", start() {}, render: () => seen.join("\n"), turnEnd: async ({ prompt }) => { seen.push(prompt); return []; }, force: async () => [], advanceClock() {} }; };
  const mem = await executeRecall({ suite: "B", set: "facts", source: "facts", item, arm: "T", harness: "claude", answers: 1, id: "b2" }, baseDeps({ invoke: fakeAgent({ answer }), runsDir: tmp(), tiersFactory: full }));
  assert.equal(mem.success, true);
  assert.equal(mem.by_role.ingest.calls, 4);
  assert.ok(mem.injected_bytes.total > 0);
});
