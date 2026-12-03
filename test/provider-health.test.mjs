// Two incidents from 2 Dec 2026: an agent_wait that outlived its timeout by hours, and a
// provider that retried failing API calls while agent_status just said "running".
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { AgentRun } from "../dist/agent-run.js";
import { startHub } from "./fixtures/hub-client.mjs";

const dispatch = (hub, name, prompt) => hub.call("agent_dispatch", { name, prompt });

/** An AgentRun that thinks a turn is in flight, with no adapter behind it. */
function runningRun() {
  const run = new AgentRun({
    provider: "fake",
    providerConfig: { command: "unused", args: [] },
    cwd: process.cwd(),
    permissionMode: "auto",
    maxEvents: 100,
  });
  run.state = "running";
  return run;
}

test("a wait times out on the wall clock, even if the machine slept through the monotonic timer", async (t) => {
  // Moving only Date forward is what a suspend looks like to this process: setTimeout's
  // monotonic clock stood still, the wall clock did not.
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  const run = runningRun();
  const started = performance.now();
  const waiting = run.wait(3600 * 1000);
  mock.timers.tick(3600 * 1000 + 9000 * 1000);
  const result = await Promise.race([
    waiting,
    new Promise((r) => setTimeout(() => r("still waiting"), 10_000)),
  ]);
  assert.equal(result, null, "the wait gave up at its deadline");
  assert.ok(performance.now() - started < 5000, "and did so within a timer tick of waking, not at the monotonic deadline");
});

test("mode any also gives up on the wall clock", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "stuck", "SLEEP:20000 stuck");
  const t0 = Date.now();
  const r = await hub.call("agent_wait", { agent_ids: ["stuck"], mode: "any", timeout_s: 1 });
  assert.equal(r.timed_out, true);
  assert.ok(Date.now() - t0 < 5000);
});

test("a quiet running agent is reported as stalled, with the adapter's stderr", async (t) => {
  process.env.AGENT_HUB_STALL_AFTER_MS = "400";
  t.after(() => delete process.env.AGENT_HUB_STALL_AFTER_MS);
  const hub = await startHub(t);
  await dispatch(hub, "quiet", "STDERR: SLEEP:20000 retrying");

  const early = await hub.call("agent_status", { agent_id: "quiet" });
  assert.equal(early.state, "running");
  assert.equal(early.stalled_since, undefined, "a turn that just started is not stalled");

  await new Promise((r) => setTimeout(r, 900));
  const status = await hub.call("agent_status", { agent_id: "quiet" });
  assert.equal(status.state, "running");
  assert.ok(status.stalled_since, "silence past the threshold is surfaced");
  assert.ok(status.quiet_for_s >= 0);
  assert.match(status.adapter_stderr, /ENOTFOUND/);

  // agent_wait carries the same fields when it times out, so a caller sees why.
  const waited = await hub.call("agent_wait", { agent_id: "quiet", timeout_s: 1 });
  assert.equal(waited.timed_out, true);
  assert.ok(waited.stalled_since);
  assert.match(waited.adapter_stderr, /ENOTFOUND/);
});

test("an agent that is not quiet shows none of the health fields", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "fine", "hello");
  const done = await hub.call("agent_wait", { agent_id: "fine" });
  assert.equal(done.timed_out, false);
  for (const key of ["stalled_since", "quiet_for_s", "last_error", "adapter_stderr"]) {
    assert.equal(done[key], undefined, key);
  }
});

test("an authentication failure fails the turn with a clear error and agent_wait returns", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "revoked", "AUTHFAIL: go");

  const r = await hub.call("agent_wait", { agent_id: "revoked", timeout_s: 20 });
  assert.equal(r.timed_out, false, "the wait returned because the turn failed, not because it ran out");
  assert.equal(r.state, "failed");
  assert.equal(r.stop_reason, "failed");
  assert.match(r.error, /provider "fake" rejected its credentials/);
  assert.match(r.error, /OAuth access token has been revoked/);
  assert.equal(r.last_error.kind, "auth_required");

  const status = await hub.call("agent_status", { agent_id: "revoked" });
  assert.equal(status.state, "failed");
  assert.equal(status.last_error.kind, "auth_required");
});

test("an ordinary provider error is a turn_failed last_error", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "broken", "FAIL: go");
  const r = await hub.call("agent_wait", { agent_id: "broken", timeout_s: 20 });
  assert.equal(r.last_error.kind, "turn_failed");
  assert.match(r.error, /fake provider failure/);
});
