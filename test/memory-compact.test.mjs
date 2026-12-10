// Release 2, U9: forced compaction by session replacement, with capture "rule" and no model call. Fake provider.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { foldMemory, ruleFold } from "../dist/memory/compact.js";
import { memoryDir } from "../dist/memory/dir.js";
import { contextTokens } from "../dist/memory/metrics.js";
import { applyUpdate, readDoc } from "../dist/memory/store.js";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mem-compact-")));
  t.after(() => removeDir(root));
  return root;
}
const lines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const wait = async (cond) => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
};
const USED = { fake: { FAKE_ACP_USED_PER_TURN: "100" } };

test("contextTokens: the provider's used figure, else the total, else the input counts", () => {
  assert.equal(contextTokens({ used: 900, size: 2000, totalTokens: 5 }), 900);
  assert.equal(contextTokens({ totalTokens: 70 }), 70);
  assert.equal(contextTokens({ inputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 5 }), 35);
  assert.equal(contextTokens(undefined), 0);
});

test("foldMemory: keeps rule and user notes, drops agent notes, moves compactedThrough, and accepts another fold", async (t) => {
  const dir = path.join(scratch(t), "memory");
  await applyUpdate(dir, { add: [
    { id: "r1", text: "decided", source: "rule", turn: 1 },
    { id: "u1", text: "written by a person", source: "user", turn: 0, tier: "high" },
    { id: "a1", text: "unconfirmed scratch", source: "agent", turn: 2 },
  ], drop: [] }, 0);
  const r = await foldMemory(dir, 7);
  assert.equal(r.ok, true);
  const doc = readDoc(dir);
  assert.deepEqual([...doc.high, ...doc.mid].map((e) => e.id).sort(), ["r1", "u1"]);
  assert.equal(doc.compactedThrough, 7);
  assert.equal((await foldMemory(dir, 3)).ok, true);
  assert.equal(readDoc(dir).compactedThrough, 7, "the mark never moves back");
  const before = readDoc(dir).version;
  await foldMemory(dir, 9, async () => ({ add: [{ id: "w1", text: "from a worker", source: "worker", turn: 9 }], drop: ["r1"], compactedThrough: 9 }));
  const after = readDoc(dir);
  assert.equal(after.version, before + 1);
  assert.deepEqual(after.mid.map((e) => e.id), ["w1"]);
  assert.equal(typeof ruleFold, "function");
});

test("the cap is not reached: nothing is replaced", async (t) => {
  const root = scratch(t);
  const hub = await startHub(t, { providers: USED, setup: { advancedTools: true, memory: true, memoryCompactTokens: 100000 } });
  await hub.call("agent_dispatch", { name: "w", prompt: "s1\nREPLIES:[\"decision: keep going\"]", cwd: root, wait: true });
  for (const m of ["s2", "s3", "s4"]) await hub.call("agent_send", { agent_id: "w", message: m, wait: true });
  assert.equal(hub.prompts().at(-1).text, "s4");
  assert.equal(readDoc(memoryDir(root, path.join(hub.dir, "runs"))).compactedThrough, 0);
  await hub.call("agent_stop", { agent_id: "w" });
});

test("fires at the configured count, moves compactedThrough, seeds the new session from the block, and survives a kill and restart", async (t) => {
  const root = scratch(t);
  const hub = await startHub(t, { providers: USED, setup: { advancedTools: true, memory: true, memoryCompactTokens: 250 } });
  const state = path.join(hub.dir, "runs");
  const dir = memoryDir(root, state);
  await hub.call("agent_dispatch", { name: "w", prompt: "step 1\nREPLIES:[\"decision: we use Postgres\"]", cwd: root, wait: true });
  await hub.call("agent_send", { agent_id: "w", message: "step 2", wait: true }); // 200 tokens: under the cap
  assert.equal(hub.prompts().at(-1).text, "step 2");
  const sessionBefore = (await hub.call("agent_status", { agent_id: "w" })).session_id;
  await hub.call("agent_send", { agent_id: "w", message: "step 3", wait: true }); // 300 tokens: over the cap, so the session is replaced after this turn

  const r = await hub.call("agent_send", { agent_id: "w", message: "step 4", wait: true });
  assert.ok(!r.error, JSON.stringify(r));
  const sent = hub.prompts().at(-1).text;
  assert.ok(sent.startsWith("## Project memory"), sent.slice(0, 80));
  assert.ok(sent.includes("we use Postgres") && sent.endsWith("step 4"));
  assert.match(r.text ?? r.reply ?? JSON.stringify(r), /heard 1:/, "a new provider session: its history has one prompt");
  const st = await hub.call("agent_status", { agent_id: "w" });
  assert.notEqual(st.session_id, sessionBefore);
  assert.equal(st.memory.at, "compact");
  assert.equal(readDoc(dir).compactedThrough, 2, "folded through the turn that crossed the cap");
  const row = lines(path.join(dir, "metrics.jsonl")).find((x) => x.role === "compaction");
  assert.equal(row.turn, 2);
  assert.equal(row.context_tokens, 300);
  assert.equal(lines(path.join(dir, "turns.jsonl")).at(-1).turn, 3, "the agent's turn numbering goes on");
  assert.equal((await hub.call("agent_send", { agent_id: "w", message: "step 5", wait: true })).error, undefined);
  assert.equal(hub.prompts().at(-1).text, "step 5", "the block went in once");
  await hub.close();

  const again = await startHub(t, { providers: USED, dir: hub.dir, setup: { advancedTools: true, memory: true, memoryCompactTokens: 250 } });
  await wait(() => true);
  await again.call("agent_send", { agent_id: "w", message: "step 6", wait: true });
  const resumed = again.prompts().at(-1).text;
  assert.ok(resumed.includes("we use Postgres") && resumed.endsWith("step 6"));
  // The resumed session is at 300 tokens again (three prompts), so step 6 crossed the cap and folded once more.
  assert.equal(readDoc(dir).compactedThrough, 5);
  assert.deepEqual(readDoc(dir).mid.map((e) => e.text), ["we use Postgres"], "the decision survives every fold");
  await again.call("agent_stop", { agent_id: "w" });
});

test("a kill right after a compaction, before the new session had a prompt: the restart starts fresh from the block", async (t) => {
  const root = scratch(t);
  const setup = { advancedTools: true, memory: true, memoryCompactTokens: 250 };
  const hub = await startHub(t, { providers: USED, setup });
  await hub.call("agent_dispatch", { name: "w", prompt: "step 1\nREPLIES:[\"decision: we use Postgres\"]", cwd: root, wait: true });
  for (const m of ["step 2", "step 3"]) await hub.call("agent_send", { agent_id: "w", message: m, wait: true });
  await hub.call("agent_status", { agent_id: "w" }); // waits for the replacement
  const records = JSON.parse(fs.readFileSync(path.join(hub.dir, "runs", "agents.json"), "utf8"));
  assert.equal(Object.values(records.agents ?? records).find((r) => r.name === "w").unprimed, true);
  await hub.close();
  const again = await startHub(t, { providers: USED, dir: hub.dir, setup });
  await again.call("agent_send", { agent_id: "w", message: "step 4", wait: true });
  const sent = again.prompts().at(-1).text;
  assert.ok(sent.includes("we use Postgres") && sent.endsWith("step 4"));
  await again.call("agent_stop", { agent_id: "w" });
});

test("a send queued behind the turn that crosses the cap is answered by the old session; compaction waits for the next idle turn end", async (t) => {
  const root = scratch(t);
  const hub = await startHub(t, {
    providers: { fake: { FAKE_ACP_USED_PER_TURN: "100", FAKE_ACP_HUB_SLEEP_MS: "1500" } },
    setup: { advancedTools: true, memory: true, memoryCompactTokens: 250, backgroundJobsFollowUp: true },
  });
  const dir = memoryDir(root, path.join(hub.dir, "runs"));
  await hub.call("agent_dispatch", { name: "w", prompt: "serve TOOLRUNNING:npm run dev", cwd: root });
  // Turn 1 is the dispatch (100 tokens); turn 2 is the hub's follow-up (200); the queued send is turn 3 (300, over the cap).
  for (let i = 0; i < 200; i++) {
    const s = await hub.call("agent_status", { agent_id: "w" });
    if (s.turns === 2 && s.state === "running") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const sessionBefore = (await hub.call("agent_status", { agent_id: "w" })).session_id;
  // Two queued sends: the first one's turn (3) crosses the cap while the second is still waiting.
  const one = await hub.call("agent_send", { agent_id: "w", mode: "turn", message: "QUEUED-ONE" });
  const two = await hub.call("agent_send", { agent_id: "w", mode: "turn", message: "QUEUED-TWO" });
  assert.deepEqual([one.outcome, two.outcome], ["queued", "queued"], JSON.stringify([one, two]));
  const w = await hub.call("agent_wait", { agent_id: "w", timeout_s: 30 });
  assert.match(w.reply, /QUEUED-TWO/, JSON.stringify(w));
  assert.equal(w.undelivered_sends, undefined, "no queued send was lost");
  const sent = hub.prompts().map((p) => p.text);
  assert.ok(sent.includes("QUEUED-ONE") && sent.includes("QUEUED-TWO"), JSON.stringify(sent));
  assert.ok(!sent.slice(-2).some((x) => x.startsWith("## Project memory")), "both queued sends ran on the old session");
  // QUEUED-ONE (turn index 2, 300 tokens) crossed the cap with QUEUED-TWO queued: no compaction then. QUEUED-TWO (index 3) ended idle: now.
  const st = await hub.call("agent_status", { agent_id: "w" });
  assert.notEqual(st.session_id, sessionBefore, "compaction fired at the idle turn end");
  assert.equal(readDoc(dir).compactedThrough, 3, "folded through QUEUED-TWO, the turn that ended idle");
  await hub.call("agent_stop", { agent_id: "w" });
});

test("layer off: a cap set in the config does nothing", async (t) => {
  const root = scratch(t);
  const hub = await startHub(t, { providers: USED, setup: { advancedTools: true, memoryCompactTokens: 50 } });
  await hub.call("agent_dispatch", { name: "w", prompt: "a\nREPLIES:[\"decision: x\"]", cwd: root, wait: true });
  for (const m of ["b", "c"]) await hub.call("agent_send", { agent_id: "w", message: m, wait: true });
  assert.equal(hub.prompts().at(-1).text, "c");
  assert.equal(fs.existsSync(path.join(hub.dir, "runs", "projects")), false);
  await hub.call("agent_stop", { agent_id: "w" });
});
