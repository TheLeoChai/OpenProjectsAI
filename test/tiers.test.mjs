// Tiers prototype (bench/tiers): renderer, cap truncation, compaction fold, logger, resume. A stub worker and a
// stub CLI caller stand in for the models.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emptyStore, enforceCaps, saveStore, loadStore, truncateBytes, byteLength, HIGH_CAP, MID_CAP, lowTokens } from "../bench/tiers/store.mjs";
import { render } from "../bench/tiers/render.mjs";
import { compact } from "../bench/tiers/compact.mjs";
import { createLogger, readRows, ROW_FIELDS } from "../bench/tiers/logger.mjs";
import { makeCliWorker, ruleWorker, parseWorkerOutput } from "../bench/tiers/worker.mjs";
import { parseClaude, parseCodex } from "../bench/tiers/cli.mjs";
import { runTask } from "../bench/tiers/driver.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tiers-"));
const turn = (n, tokens = 100) => ({ n, prompt: `p${n}`, reply: `r${n}`, tokens });
const filled = (harness) => {
  const s = emptyStore("a", harness);
  s.high = "goal: ship\nrule: never mutate config";
  s.mid = "done: step 1\nnext: step 2";
  s.turns = [turn(1), turn(2), turn(3)];
  s.session = harness === "claude" ? "sess-c" : "sess-x";
  return s;
};

test("renderer is byte-identical across harnesses and across renders", () => {
  const a = render(filled("claude"));
  assert.equal(a, render(filled("codex")));
  assert.equal(a, render(filled("claude")));
  assert.match(a, /^# Memory: high\ngoal: ship/);
  assert.ok(a.indexOf("# Memory: mid") < a.indexOf("# Recent turns"));
});

test("renderer keeps the newest turns that fit, oldest first, and skips compacted ones", () => {
  const s = filled("claude");
  const full = render(s);
  const tight = render(s, { budget: byteLength(render({ ...s, turns: [] })) + 60 });
  assert.ok(tight.includes("[turn 3]") && !tight.includes("[turn 1]"));
  assert.ok(byteLength(tight) < byteLength(full));
  s.compacted_through = 2;
  assert.ok(!render(s).includes("[turn 2]") && render(s).includes("[turn 3]"));
});

test("cap truncation is byte-based and character-safe", () => {
  assert.equal(truncateBytes("abc", 10), "abc");
  const t = truncateBytes("é".repeat(50), 11); // 2 bytes each
  assert.ok(byteLength(t) <= 11 && t === "é".repeat(5));
  const s = emptyStore("a", "claude");
  s.high = "h".repeat(HIGH_CAP + 500);
  s.mid = "m".repeat(MID_CAP + 500);
  enforceCaps(s);
  assert.equal(byteLength(s.high), HIGH_CAP);
  assert.equal(byteLength(s.mid), MID_CAP);
});

test("saveStore enforces caps on disk", () => {
  const f = path.join(tmp(), "s.json");
  const s = emptyStore("a", "claude");
  s.high = "x".repeat(HIGH_CAP * 2);
  saveStore(f, s);
  assert.ok(byteLength(loadStore(f).high) <= HIGH_CAP);
});

test("compaction folds the oldest turns through the worker and moves the marker", async () => {
  const s = emptyStore("a", "claude");
  s.turns = [1, 2, 3, 4, 5, 6].map((n) => turn(n, 100));
  s.session = "old";
  const seen = [];
  const worker = async (input) => { seen.push(input); return { high: "H", mid: "M", ok: true }; };
  await compact(s, worker, { cap: 500 }); // 600 live, keep 250: fold 1..4
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].turns.map((t) => t.n), [1, 2, 3, 4]);
  assert.equal(seen[0].role, "compaction");
  assert.equal(s.compacted_through, 4);
  assert.equal(s.session, null);
  assert.equal(s.high, "H");
  assert.equal(lowTokens(s), 200);
});

test("a failed worker leaves the tiers unchanged but still advances compaction", async () => {
  const s = emptyStore("a", "claude");
  s.high = "keep";
  s.turns = [1, 2, 3].map((n) => turn(n, 100));
  await compact(s, async () => ({ high: "x", mid: "x", ok: false }), { cap: 100 });
  assert.equal(s.high, "keep");
  assert.ok(s.compacted_through >= 1);
});

test("model worker retries once on bad output, then gives up with tiers unchanged", async () => {
  let calls = 0;
  const flaky = makeCliWorker(async () => ({ text: ++calls === 1 ? "not json" : '{"high":"a","mid":"b"}' }));
  assert.deepEqual(await flaky({ high: "h", mid: "m", turns: [turn(1)] }), { high: "a", mid: "b", ok: true });
  assert.equal(calls, 2);
  const dead = makeCliWorker(async () => { throw new Error("down"); });
  assert.deepEqual(await dead({ high: "h", mid: "m", turns: [turn(1)] }), { high: "h", mid: "m", ok: false });
  assert.equal(parseWorkerOutput('x {"high":"a","mid":"b"} y').mid, "b");
  assert.equal(parseWorkerOutput('{"high":1}'), null);
});

test("rule worker appends decision lines once and respects the mid cap", async () => {
  const t = { n: 1, prompt: "Decision: use ndjson\nother", reply: "- decision: use ndjson", tokens: 1 };
  const a = await ruleWorker({ high: "H", mid: "", turns: [t] });
  assert.equal(a.mid, "decision: use ndjson");
  const long = { n: 2, prompt: "decision: " + "z".repeat(MID_CAP), reply: "", tokens: 1 };
  const b = await ruleWorker({ high: "H", mid: a.mid, turns: [long] });
  assert.ok(byteLength(b.mid) <= MID_CAP + 10);
});

test("CLI output parsers normalise tokens", () => {
  const c = parseClaude(JSON.stringify({ result: "ok", session_id: "s", total_cost_usd: 0.5, usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 10, cache_creation_input_tokens: 20 } }));
  assert.deepEqual(c.usage, { input_tokens: 2, output_tokens: 4, cache_read_tokens: 10, cache_write_tokens: 20, cost_usd: 0.5 });
  const x = parseCodex([
    '{"type":"thread.started","thread_id":"t1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
    '{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":60,"cache_write_input_tokens":0,"output_tokens":5}}',
  ].join("\n"));
  assert.equal(x.text, "ok");
  assert.equal(x.sessionId, "t1");
  assert.deepEqual(x.usage, { input_tokens: 40, output_tokens: 5, cache_read_tokens: 60, cache_write_tokens: 0, cost_usd: null });
});

// A stub caller that logs through the real logger, like makeCaller does.
const stubCaller = (logger, { dieAtStep } = {}) => async ({ role, prompt, injectedBytes = 0, step = null, resume = null }) => {
  if (role === "agent" && step === dieAtStep) throw new Error("killed");
  logger.log({ step, role, harness: "claude", model: "stub", cli_version: "0", injected_bytes: injectedBytes, ok: true,
    input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0, wall_ms: 1 });
  return { text: role === "restore" ? "OK" : `did ${prompt}`, sessionId: resume ?? `s${step}` };
};

test("driver: caps hold after every turn, compaction fires, logger rows are complete, run resumes", async () => {
  const dir = tmp();
  const storeFile = path.join(dir, "store.json");
  const logger = createLogger(path.join(dir, "calls.jsonl"), { run_id: "t" });
  const steps = Array.from({ length: 8 }, (_, i) => `step ${i + 1} ` + "w".repeat(380)); // about 100 tokens each
  const worker = async () => ({ high: "h".repeat(5000), mid: "m".repeat(20000), ok: true }); // always over cap
  const caps = { high: HIGH_CAP, mid: MID_CAP };
  const sizes = [];
  const common = { storeFile, agent: "a", harness: "claude", steps, worker, compactCap: 350, caps, onStep: () => {
    const s = loadStore(storeFile);
    sizes.push([byteLength(s.high), byteLength(s.mid)]);
  } };
  await assert.rejects(runTask({ ...common, call: stubCaller(logger, { dieAtStep: 5 }) }), /killed/);
  assert.equal(loadStore(storeFile).turns.length, 4); // partial output survived
  const final = await runTask({ ...common, call: stubCaller(logger) });
  assert.equal(final.turns.length, 8);
  assert.deepEqual(final.turns.map((t) => t.n), [1, 2, 3, 4, 5, 6, 7, 8]); // no step redone
  assert.ok(final.compacted_through > 0, "compaction fired");
  for (const [h, m] of sizes) assert.ok(h <= HIGH_CAP && m <= MID_CAP);
  const rows = readRows(path.join(dir, "calls.jsonl"));
  for (const r of rows) for (const f of ROW_FIELDS) assert.ok(f in r, `row has ${f}`);
  assert.ok(rows.some((r) => r.role === "restore" && r.injected_bytes > 0));
  assert.equal(rows.filter((r) => r.role === "agent" && r.ok).length, 8);
});

test("logger rejects an unknown role", () => {
  assert.throws(() => createLogger(path.join(tmp(), "l.jsonl")).log({ role: "x" }), /unknown role/);
});
