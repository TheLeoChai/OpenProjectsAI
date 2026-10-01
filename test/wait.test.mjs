import assert from "node:assert/strict";
import test from "node:test";
import { startHub } from "./fixtures/hub-client.mjs";

const dispatch = (hub, name, prompt) => hub.call("agent_dispatch", { name, prompt });

test("agent_wait(agent_ids) returns every result once the slowest finishes", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "slow", "SLEEP:900 slow");
  await dispatch(hub, "fast", "SLEEP:50 fast");
  await dispatch(hub, "mid", "SLEEP:300 mid");

  const started = Date.now();
  const r = await hub.call("agent_wait", { agent_ids: ["slow", "fast", "mid"], timeout_s: 20 });
  assert.ok(Date.now() - started >= 700, "it waited for the slowest");
  assert.equal(r.mode, "all");
  assert.equal(r.done, 3);
  assert.equal(r.timed_out, false);
  assert.deepEqual(r.results.map((x) => [x.name, x.timed_out, x.state]), [
    ["slow", false, "idle"],
    ["fast", false, "idle"],
    ["mid", false, "idle"],
  ]);
  assert.match(r.results[0].reply, /SLEEP:900 slow$/);
  const single = await hub.call("agent_wait", { agent_id: "fast" });
  assert.deepEqual(Object.keys(r.results[1]).sort(), Object.keys(single).sort(), "each result has the single-agent shape");
});

test("mode any returns the first to finish and the ids still running", async (t) => {
  const hub = await startHub(t);
  const slow = await dispatch(hub, "slow", "SLEEP:1500 slow");
  const fast = await dispatch(hub, "fast", "SLEEP:100 fast");
  const mid = await dispatch(hub, "mid", "SLEEP:1000 mid");

  const r = await hub.call("agent_wait", { agent_ids: ["slow", "fast", "mid"], mode: "any", timeout_s: 20 });
  assert.equal(r.mode, "any");
  assert.equal(r.timed_out, false);
  assert.equal(r.result.agent_id, fast.agent_id);
  assert.match(r.result.reply, /fast$/);
  assert.deepEqual(r.still_running.sort(), [slow.agent_id, mid.agent_id].sort());

  // Already-finished agents count as finished straight away.
  const again = await hub.call("agent_wait", { agent_ids: ["slow", "fast"], mode: "any", timeout_s: 20 });
  assert.equal(again.result.agent_id, fast.agent_id);
});

test("a timeout returns partial results, flagging each agent still running", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "quick", "quick");
  await dispatch(hub, "stuck", "SLEEP:5000 stuck");

  const all = await hub.call("agent_wait", { agent_ids: ["quick", "stuck"], timeout_s: 1 });
  assert.equal(all.timed_out, true);
  assert.equal(all.done, 1);
  assert.deepEqual(all.results.map((x) => [x.name, x.timed_out]), [["quick", false], ["stuck", true]]);
  assert.equal(all.results[1].state, "running");

  const any = await hub.call("agent_wait", { agent_ids: ["stuck"], mode: "any", timeout_s: 1 });
  assert.equal(any.timed_out, true);
  assert.equal(any.result, null);
  assert.equal(any.still_running.length, 1);
});

test("unknown ids are named; agent_id and agent_ids are exclusive; one agent_id is unchanged", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "real", "hello");

  const unknown = await hub.call("agent_wait", { agent_ids: ["real", "ghost"] });
  assert.match(unknown.error, /agent_ids: unknown agent "ghost"/);
  assert.match((await hub.call("agent_wait", { agent_id: "real", agent_ids: ["real"] })).error, /exactly one of/);
  assert.match((await hub.call("agent_wait", {})).error, /exactly one of/);

  const single = await hub.call("agent_wait", { agent_id: "real", timeout_s: 10 });
  assert.equal(single.name, "real");
  assert.equal(single.timed_out, false);
  assert.match(single.reply, /^heard 1: hello$/);
  assert.equal(single.mode, undefined, "the single-agent shape is today's, not the batch one");
});
