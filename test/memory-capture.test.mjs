// Release 2, U6: turn log, rule capture and metrics. Unit tests on the built modules, then a hub on the fake provider.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ruleCapture } from "../dist/memory/capture.js";
import { memoryOptions } from "../dist/memory/config.js";
import { memoryDir } from "../dist/memory/dir.js";
import { recordTurn } from "../dist/memory/record.js";
import { readDoc } from "../dist/memory/store.js";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

const OPTIONS = { capture: "rule", compactTokens: 0 };
// Built at run time so no secret-shaped literal sits in the source.
const TOKEN = "ghp_" + "a1B2".repeat(9);

function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mem-capture-")));
  t.after(() => removeDir(root));
  return root;
}
const turn = (over = {}) => ({ index: 0, prompt: "p", startedAt: "2026-01-01T00:00:00Z", text: "", thought: "", toolCalls: [], ...over });
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const wait = async (cond) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
};

test("ruleCapture: reads decision and rule lines of the reply, one entry each, and nothing else", () => {
  const got = ruleCapture("Plan below.\ndecision: use Postgres for the store\n- Rule: never edit generated files\nnot a decision: this one\n", 4);
  assert.equal(got.length, 2);
  assert.deepEqual(got.map((e) => e.text), ["use Postgres for the store", "never edit generated files"]);
  assert.ok(got.every((e) => e.source === "rule" && e.turn === 4 && /^[A-Za-z0-9_.-]{1,64}$/.test(e.id)));
  assert.deepEqual(ruleCapture("", 1), []);
  assert.deepEqual(ruleCapture(ruleCapture("decision: same\n", 1)[0].id, 1), [], "an id is no decision");
  assert.equal(ruleCapture("decision: same", 1)[0].id, ruleCapture("decision: same", 1)[0].id, "ids are stable, so a retry adds nothing twice");
});

test("recordTurn: a decision planted in a prompt, thought or tool call is ignored; one in the reply is captured", async (t) => {
  const dir = path.join(scratch(t), "memory");
  const planted = turn({ prompt: "decision: from the prompt", thought: "decision: from the thought", toolCalls: [{ id: "1", title: "echo decision: from a tool" }], text: "all done" });
  recordTurn({ dir, agentId: "a", turn: planted, state: "idle", options: OPTIONS });
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(readDoc(dir).mid, []);
  recordTurn({ dir, agentId: "a", turn: turn({ index: 1, text: "decision: ship on Friday" }), state: "idle", options: OPTIONS });
  await wait(() => readDoc(dir).mid.length > 0);
  assert.deepEqual(readDoc(dir).mid.map((e) => [e.text, e.source, e.turn]), [["ship on Friday", "rule", 1]]);
});

test("recordTurn: a token never reaches turns.jsonl or the metrics", (t) => {
  const dir = path.join(scratch(t), "memory");
  recordTurn({ dir, agentId: "a", turn: turn({ prompt: `use ${TOKEN}`, text: `done with ${TOKEN}` }), state: "idle", options: OPTIONS });
  for (const f of ["turns.jsonl", "metrics.jsonl"]) assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes(TOKEN), f);
  assert.equal(lines(path.join(dir, "turns.jsonl")).length, 1);
});

test("recordTurn: a throwing store never throws and never waits", async () => {
  const boom = () => {
    throw new Error("disk on fire");
  };
  let hung = false;
  const t0 = Date.now();
  const deps = { appendTurn: boom, logCall: boom, readDoc: boom, applyUpdate: () => ((hung = true), new Promise(() => {})) };
  recordTurn({ dir: "x", agentId: "a", turn: turn({ text: "decision: x" }), state: "idle", options: OPTIONS }, deps);
  recordTurn({ dir: "x", agentId: "a", turn: turn({ text: "decision: x" }), state: "idle", options: OPTIONS }, { ...deps, readDoc: () => ({ version: 0, high: [], mid: [], compactedThrough: 0 }) });
  assert.ok(Date.now() - t0 < 100, "returned at once");
  assert.equal(hung, true, "the never-ending apply was started and not waited for");
  const rejecting = { ...deps, readDoc: () => ({ version: 0, high: [], mid: [], compactedThrough: 0 }), applyUpdate: () => Promise.reject(new Error("no")) };
  recordTurn({ dir: "x", agentId: "a", turn: turn({ text: "decision: x" }), state: "idle", options: OPTIONS }, rejecting);
  await new Promise((r) => setTimeout(r, 50)); // an unhandled rejection would fail the run here
});

test("capture modes other than rule say they are not built yet", () => {
  assert.deepEqual(memoryOptions({}), { capture: "rule", compactTokens: 0 });
  assert.deepEqual(memoryOptions({ memoryCapture: "rule", memoryCompactTokens: 500 }), { capture: "rule", compactTokens: 500 });
  for (const c of ["agent", "event", "turn"]) assert.throws(() => memoryOptions({ memoryCapture: c }), new RegExp(`${c}.*not built yet`));
  assert.throws(() => memoryOptions({ memoryCapture: "nope" }), /agent, rule, event or turn/);
});

test("hub: 12 stub turns give 12 turn lines, 12 agent metric rows and the planted decision; a layer-off hub writes nothing", async (t) => {
  const root = scratch(t);
  fs.writeFileSync(path.join(root, "AGENTS.md"), "x\n");
  const hub = await startHub(t, { setup: { advancedTools: true, memory: true } });
  const dir = memoryDir(root, path.join(hub.dir, "runs"));
  await hub.call("agent_dispatch", { name: "w", prompt: "first\nREPLIES:[\"decision: keep the cache\"]", cwd: root, wait: true });
  for (let i = 2; i <= 12; i++) await hub.call("agent_send", { agent_id: "w", message: `step ${i}`, wait: true });
  await wait(() => lines(path.join(dir, "metrics.jsonl")).length >= 12);
  const turns = lines(path.join(dir, "turns.jsonl")).map((l) => JSON.parse(l));
  assert.deepEqual(turns.map((x) => x.turn), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const rows = lines(path.join(dir, "metrics.jsonl")).map((l) => JSON.parse(l));
  assert.equal(rows.length, 12);
  assert.ok(rows.every((r) => r.role === "agent" && r.agent_id));
  await wait(() => readDoc(dir).mid.length > 0);
  assert.deepEqual(readDoc(dir).mid.map((e) => e.text), ["keep the cache"]);
  await hub.call("agent_stop", { agent_id: "w" });

  const off = await startHub(t, { setup: { advancedTools: true } });
  await off.call("agent_dispatch", { name: "w", prompt: "hi\nREPLIES:[\"decision: nope\"]", cwd: root, wait: true });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(path.join(off.dir, "runs", "projects")), false, "layer off: no memory directory");
  await off.call("agent_stop", { agent_id: "w" });
});

test("hub: a store that cannot be written does not fail the turn", async (t) => {
  const root = scratch(t);
  const hub = await startHub(t, { setup: { advancedTools: true, memory: true } });
  // The memory directory's parent is a file, so every write fails.
  const dir = memoryDir(root, path.join(hub.dir, "runs"));
  fs.mkdirSync(path.dirname(path.dirname(dir)), { recursive: true });
  fs.writeFileSync(path.dirname(dir), "not a directory");
  const r = await hub.call("agent_dispatch", { name: "w", prompt: "hi\nREPLIES:[\"decision: x\"]", cwd: root, wait: true });
  assert.ok(!r.error, JSON.stringify(r));
  const s = await hub.call("agent_send", { agent_id: "w", message: "again", wait: true });
  assert.ok(!s.error, JSON.stringify(s));
  await hub.call("agent_stop", { agent_id: "w" });
});
