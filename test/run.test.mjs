import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgentStore } from "../dist/store.js";
import { startHub } from "./fixtures/hub-client.mjs";

const SCHEMA = {
  type: "object",
  properties: { verdict: { enum: ["ship", "block"] } },
  required: ["verdict"],
};
const fenced = (v) => "```json\n" + JSON.stringify(v) + "\n```";
const script = (...replies) => `REPLIES:${JSON.stringify(replies)}`;
const byName = (run) => Object.fromEntries(run.agents.map((a) => [a.name, a]));

test("a run's agents are listed together with their last replies, after a restart and when stopped", async (t) => {
  const first = await startHub(t);
  await first.call("agent_dispatch", { name: "planner", run_id: "r1", prompt: "plan alpha", wait: true });
  await first.call("agent_ask", { agent: "critic", run_id: "r1", message: "critique beta" });
  await first.call("agent_stop", { agent_id: "critic" });
  await first.call("agent_dispatch", { name: "builder", run_id: "r1", prompt: "SLEEP:30000 build" });
  await first.call("agent_dispatch", { name: "other", run_id: "r2", prompt: "elsewhere", wait: true });
  await first.call("agent_dispatch", { name: "untagged", prompt: "no run", wait: true });

  const before = byName(await first.call("agent_status", { run_id: "r1" }));
  assert.deepEqual(Object.keys(before), ["planner", "critic", "builder"], "only r1, in dispatch order");
  assert.equal(before.planner.state, "idle");
  assert.equal(before.planner.live, true);
  assert.equal(before.builder.state, "running");
  assert.equal(before.builder.last_turn, null, "no turn has finished yet");
  assert.equal(before.critic.state, "stopped");
  await first.close(); // a crash: nothing was stopped deliberately except the critic

  const second = await startHub(t, { dir: first.dir });
  const run = await second.call("agent_status", { run_id: "r1" });
  const after = byName(run);
  assert.deepEqual(Object.keys(after), ["planner", "critic", "builder"]);
  assert.deepEqual(
    run.agents.map((a) => [a.name, a.state, a.live]),
    [["planner", "resumable", false], ["critic", "stopped", false], ["builder", "resumable", false]],
  );
  assert.match(after.planner.last_turn.reply, /^heard 1: plan alpha$/);
  assert.equal(after.planner.last_turn.stop_reason, "end_turn");
  assert.equal(after.planner.last_turn.error, null);
  assert.match(after.critic.last_turn.reply, /critique beta/, "a stopped agent's result is still reported");
  // A hub that exits cleanly records the interrupted turn as failed; a hard kill records nothing.
  assert.ok(after.builder.last_turn === null || after.builder.last_turn.stop_reason === "failed", "never a finished reply");
  assert.equal(after.planner.turns, 1);

  const resumes = second.providerCalls().filter((c) => c.method === "session/resume" || c.method === "session/load");
  assert.equal(resumes.length, 0, "nothing was resumed to answer");
  assert.equal((await second.call("agent_status")).agents.length, 0, "no adapter was spawned");

  const empty = await second.call("agent_status", { run_id: "nope" });
  assert.deepEqual(empty.agents, []);
  assert.match(empty.note, /no agents are tagged/);
  assert.match((await second.call("agent_status", { run_id: "r1", agent_id: "planner" })).error, /not both/);

  // Resuming keeps the tag.
  await second.call("agent_ask", { agent: "planner", run_id: "r1", message: "and gamma" });
  const resumed = byName(await second.call("agent_status", { run_id: "r1" })).planner;
  assert.equal(resumed.live, true);
  assert.match(resumed.last_turn.reply, /^heard 2: plan alpha \| and gamma$/);
  assert.equal((await second.call("agent_status", { agent_id: "planner" })).run_id, "r1");
});

test("structured results are recorded in the turn files and reported for the run", async (t) => {
  const hub = await startHub(t);
  await hub.call("agent_ask", {
    agent: "ok",
    run_id: "r",
    message: `review ${script(`Fine.\n${fenced({ verdict: "ship" })}`)}`,
    output_schema: SCHEMA,
  });
  await hub.call("agent_ask", {
    agent: "fixed",
    run_id: "r",
    message: `review ${script("no json", fenced({ verdict: "block" }))}`,
    output_schema: SCHEMA,
  });
  await hub.call("agent_ask", { agent: "plain", run_id: "r", message: "hello" });
  await hub.close();

  const after = byName(await (await startHub(t, { dir: hub.dir })).call("agent_status", { run_id: "r" }));
  assert.deepEqual(after.ok.last_turn.structured, { verdict: "ship" });
  assert.equal(after.ok.last_turn.structured_error, null);
  assert.equal(after.fixed.last_turn.reply, "no json", "reply is the answer to what was asked");
  assert.equal(after.fixed.last_turn.correction_reply, fenced({ verdict: "block" }));
  assert.equal(after.fixed.last_turn.corrections, 1);
  assert.deepEqual(after.fixed.last_turn.structured, { verdict: "block" });
  assert.equal("structured" in after.plain.last_turn, false, "turns without output_schema are unchanged");

  const marker = JSON.parse(fs.readFileSync(path.join(hub.dir, "runs", after.ok.agent_id, "latest.json"), "utf8"));
  assert.deepEqual(marker.structured, { verdict: "ship" });
  assert.equal(marker.run_id, "r");
});

test("agent_ask with a run_id does not continue a same-named agent from another run", async (t) => {
  const hub = await startHub(t);
  const old = await hub.call("agent_ask", { agent: "rev", run_id: "r6", message: "old" });
  const fresh = await hub.call("agent_ask", { agent: "rev", run_id: "r7", message: "new" });
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.agent_id, old.agent_id);
  assert.equal(fresh.reply, "heard 1: new");
  const again = await hub.call("agent_ask", { agent: "rev", run_id: "r6", message: "more" });
  assert.equal(again.agent_id, old.agent_id);
  assert.equal(again.reply, "heard 2: old | more");
});

test("callers that pass no run_id see no change", async (t) => {
  const hub = await startHub(t);
  const d = await hub.call("agent_dispatch", { name: "a", prompt: "x", wait: true });
  assert.equal("run_id" in d, false);
  const first = await hub.call("agent_ask", { agent: "b", message: "one" });
  const second = await hub.call("agent_ask", { agent: "b", message: "two" });
  assert.equal(second.agent_id, first.agent_id);
  const status = await hub.call("agent_status");
  assert.equal(status.agents.some((a) => "run_id" in a), false);
  const stored = JSON.parse(fs.readFileSync(path.join(hub.dir, "runs", "agents.json"), "utf8")).agents;
  assert.equal(stored.some((r) => "run_id" in r), false);
});

test("hubs sharing a state directory do not erase each other's agents", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "agents.json");
  const now = new Date().toISOString();
  const record = (id, run_id) => ({
    agent_id: id, session_id: `s-${id}`, provider: "fake", cwd: dir, permission_mode: "auto",
    created_at: now, updated_at: now, run_id,
  });
  const a = new AgentStore(file);
  const b = new AgentStore(file);
  a.upsert(record("one", "r"));
  b.upsert(record("two", "r"));
  a.markStopped("one");
  assert.deepEqual(new AgentStore(file).list().map((r) => [r.agent_id, Boolean(r.stopped_at)]).sort(), [
    ["one", true],
    ["two", false],
  ]);
  assert.deepEqual(a.byRun("r").map((r) => r.agent_id).sort(), ["one", "two"], "byRun reads what the other hub wrote");
});
