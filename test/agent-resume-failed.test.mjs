// Audit round 2, M3: agent_resume of a failed agent tears the dead run down and resumes it, without agent_stop first.
import assert from "node:assert/strict";
import test from "node:test";
import { startHub } from "./fixtures/hub-client.mjs";

async function until(what, fn, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("agent_resume of a failed agent starts a new process under the same id and session, without agent_stop", async (t) => {
  const hub = await startHub(t, { providers: { fake: { FAKE_ACP_CRASH_AFTER_MS: "1200" } } });
  const dispatched = await hub.call("agent_dispatch", { name: "doomed", prompt: "hello" });
  assert.equal(dispatched.error, undefined);
  const id = dispatched.agent_id;
  await until("the adapter to die and the agent to read failed", async () => (await hub.call("agent_status", { agent_id: id })).state === "failed");
  const before = await hub.call("agent_status", { agent_id: id });

  const resumed = await hub.call("agent_resume", { agent: "doomed" });
  assert.equal(resumed.error, undefined, resumed.error);
  assert.equal(resumed.agent_id, id, "the same agent id");
  assert.notEqual(resumed.state, "failed", "a new process was started, not the failed record handed back");
  assert.doesNotMatch(String(resumed.note), /Already live/);
  assert.equal(resumed.session_id, before.session_id, "the same provider session");
});
