// Intent tests for communication between every link: Claude Code (both accounts), Codex and
// Antigravity. The plain-words scenarios (COM-01 to COM-08) and the per-provider status table are
// in docs/testing/intent-tests.md, "Communication intent". example's priority is that these work
// before templates, memory or dreaming do.
//
// What runs here is the hub's side of each link, against fake providers named after the four
// real ones (the hub treats a provider key the same whatever is behind it, so a pass here proves
// the hub logic is provider-neutral, not that the real CLI cooperates). The real CLIs are
// checked by the live scripts named in the doc.
//
//   * Guards that pass today cover what is already built: cold start, resume of a stopped agent,
//     delivery to a running agent, and no second agent from any of them.
//   * `todo` placeholders are the links that are not built or not verified yet (cloud, waking an
//     idle interactive session, waking an agent that is off). Each names what is missing.
import assert from "node:assert/strict";
import test from "node:test";
import { startHub } from "./fixtures/hub-client.mjs";

/** One fake per real link. claude is the main account, example the second. */
const LINKS = ["claude", "example", "codex", "antigravity"];
const providers = () => Object.fromEntries(LINKS.map((l) => [l, {}]));
const agentsOf = async (hub) => (await hub.call("agent_status", {})).agents;

test("COM-01 cold start: every link starts a new local session on request and answers", async (t) => {
  const hub = await startHub(t, { providers: providers() });
  for (const link of LINKS) {
    const r = await hub.call("agent_dispatch", { name: `cold-${link}`, provider: link, prompt: "hello", wait: true });
    assert.equal(r.error, undefined, `${link}: ${r.error}`);
    assert.equal(r.provider, link);
    assert.match(r.reply, /^heard 1: hello$/, `${link} did not answer its first prompt`);
  }
  assert.equal((await agentsOf(hub)).length, LINKS.length, "one agent per start, no extras");
});

test("COM-03 resume: a stopped agent comes back under the same agent id and keeps its history", async (t) => {
  const hub = await startHub(t, { providers: providers() });
  for (const link of LINKS) {
    const first = await hub.call("agent_dispatch", { name: `res-${link}`, provider: link, prompt: "one", wait: true });
    await hub.call("agent_stop", { agent_id: first.agent_id });
    const back = await hub.call("agent_resume", { agent: first.agent_id });
    assert.equal(back.error, undefined, `${link}: ${back.error}`);
    assert.equal(back.agent_id, first.agent_id, `${link} came back as a different agent`);
    const second = await hub.call("agent_send", { agent_id: first.agent_id, message: "two", mode: "turn" });
    assert.equal(second.error, undefined, `${link}: ${second.error}`);
    const done = await hub.call("agent_wait", { agent_id: first.agent_id, timeout_s: 20 });
    assert.match(done.reply, /^heard 2: one \| two$/, `${link} lost its history across the resume`);
  }
  const names = (await agentsOf(hub)).map((a) => a.name).sort();
  assert.deepEqual(names, LINKS.map((l) => `res-${l}`).sort(), "resuming made no second agent");
});

test("COM-05 a message to a running agent is delivered to that agent, never to a new one", async (t) => {
  const hub = await startHub(t, { providers: providers() });
  for (const link of LINKS) {
    const started = await hub.call("agent_dispatch", { name: `run-${link}`, provider: link, prompt: "SLEEP:700 working" });
    const sent = await hub.call("agent_send", { agent_id: started.agent_id, message: "also do this", mode: "steer" });
    assert.equal(sent.error, undefined, `${link}: ${sent.error}`);
    const done = await hub.call("agent_wait", { agent_id: started.agent_id, timeout_s: 20 });
    assert.equal(done.timed_out, false, `${link} never finished`);
  }
  assert.equal((await agentsOf(hub)).length, LINKS.length, "delivery to a running agent made no copies");
});

test("COM-07 no duplicate sessions: starting, resuming and sending never produce a second agent or session id", async (t) => {
  const hub = await startHub(t, { providers: providers() });
  const a = await hub.call("agent_dispatch", { name: "solo", provider: "codex", prompt: "SLEEP:600 busy" });
  for (let i = 0; i < 3; i++) await hub.call("agent_send", { agent_id: a.agent_id, message: `nudge ${i}`, mode: "steer" });
  await hub.call("agent_resume", { agent: a.agent_id }); // already live: must be a no-op
  await hub.call("agent_wait", { agent_id: a.agent_id, timeout_s: 20 });
  const agents = await agentsOf(hub);
  assert.equal(agents.length, 1, "one agent after three nudges and a resume of a live agent");
  const status = await hub.call("agent_status", { agent_id: a.agent_id });
  assert.equal(status.agent_id, a.agent_id);
});

// ---- Links that are not built or not verified: each names what is missing -------------------

for (const link of ["claude", "example", "codex", "antigravity"]) {
  test(`COM-02 [${link}] summon a cloud session and get its result back as a message`, {
    todo: link === "claude" || link === "example"
      ? "M7: the hub has no cloud provider yet (`claude --cloud` is verified by hand, design section 6)"
      : "M7: `codex cloud` / Antigravity Remote Agents callback is UNVERIFIED; webhook relay not built",
  });
  test(`COM-04 [${link}] wake an idle session that is waiting for input, without starting a second one`, {
    todo: link === "codex"
      ? "M3: `codex queue` waking an already idle thread is UNVERIFIED"
      : link === "antigravity"
        ? "M3: agy is not installed here; ACP session/load and Stop-hook reliability UNVERIFIED"
        : "M3: inbox-socket delivery is verified by hand but not built into the daemon (wake channels today are opencode_http and webhook only)",
  });
  test(`COM-06 [${link}] agent to agent: the recipient is woken, and the sender is told when it replies or finishes`, {
    todo: "M3: parent_message and the daemon inbox exist, but waking an off recipient and notifying the sender on completion are not built",
  });
  test(`COM-08 [${link}] completion reaches the waiter by push: zero status polls, zero timers`, {
    todo: "M3: needs the daemon wake path plus a call counter on agent_status and the hub's own timers",
  });
}
