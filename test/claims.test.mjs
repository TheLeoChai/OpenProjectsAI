import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { removeDir, startHub } from "./fixtures/hub-client.mjs";

const code = (r) => /^(\w+):/.exec(r.error ?? "")?.[1];
const claimsDir = (hub) => path.join(hub.dir, "runs", "claims");
const claimFiles = (hub) =>
  fs.existsSync(claimsDir(hub)) ? fs.readdirSync(claimsDir(hub)).filter((f) => f.endsWith(".claim")) : [];
const readClaims = (hub) => claimFiles(hub).map((f) => JSON.parse(fs.readFileSync(path.join(claimsDir(hub), f), "utf8")));
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** An agent that has finished turn 0 — where a pinned reviewer send starts from. */
async function reviewer(hub, extra = {}) {
  const d = await hub.call("agent_dispatch", { name: "rev", prompt: "turn zero", wait: true, ...extra });
  assert.equal(d.turns, 1);
  return d;
}

const pin = (d, completed, message) => ({
  agent_id: "rev",
  mode: "turn",
  message,
  expected_session_id: d.session_id,
  expected_completed_turns: completed,
});

test("a pinned send with the right session and count goes through and frees the session", async (t) => {
  const hub = await startHub(t);
  const d = await reviewer(hub);
  const r = await hub.call("agent_send", { ...pin(d, 1, "controls"), wait: true });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.turns, 2);
  assert.match(r.reply, /controls/);
  assert.deepEqual(claimFiles(hub), [], "a clean turn leaves no claim behind");
  assert.equal(hub.prompts().length, 2);
});

test("wrong session, stale count, busy and permission-wait each refuse with their own code and send nothing", async (t) => {
  const hub = await startHub(t);
  const d = await reviewer(hub, { permission_mode: "ask" });

  assert.equal(code(await hub.call("agent_send", { ...pin(d, 1, "x"), expected_session_id: "fake_other" })), "session_mismatch");
  assert.equal(code(await hub.call("agent_send", pin(d, 0, "x"))), "turn_mismatch");
  assert.equal(code(await hub.call("agent_send", pin(d, 2, "x"))), "turn_mismatch");
  assert.match((await hub.call("agent_send", { ...pin(d, 1, "x"), mode: "steer" })).error, /need mode: "turn"/);
  assert.equal(hub.prompts().length, 1, "no refused send reached the provider");

  await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: "TOOL:edit hold" });
  for (let i = 0; i < 50 && (await hub.call("agent_status", { agent_id: "rev" })).state !== "awaiting_permission"; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const parked = await hub.call("agent_status", { agent_id: "rev" });
  assert.equal(parked.state, "awaiting_permission");
  assert.equal(code(await hub.call("agent_send", pin(d, 2, "y"))), "busy");
  assert.equal(code(await hub.call("agent_ask", { agent: "rev", message: "y" })), "busy");
  assert.equal(hub.prompts().length, 2, "permission-wait is mid-turn: nothing new was sent");
});

test("two concurrent pinned callers in one hub send exactly one prompt", async (t) => {
  const hub = await startHub(t);
  const d = await reviewer(hub);
  const results = await Promise.all([
    hub.call("agent_send", pin(d, 1, "SLEEP:300 first")),
    hub.call("agent_send", pin(d, 1, "SLEEP:300 second")),
  ]);
  assert.equal(results.filter((r) => !r.error).length, 1, JSON.stringify(results));
  assert.equal(code(results.find((r) => r.error)), "busy");
  await hub.call("agent_wait", { agent_id: "rev" });
  assert.equal(hub.prompts().length, 2);
});

test("two hubs sharing a state dir: concurrent pinned callers send exactly one prompt", async (t) => {
  const one = await startHub(t);
  const d = await reviewer(one);
  const two = await startHub(t, { dir: one.dir });

  const results = await Promise.all([
    one.call("agent_send", pin(d, 1, "SLEEP:1500 from one")),
    two.call("agent_send", pin(d, 1, "SLEEP:1500 from two")),
  ]);
  const ok = results.filter((r) => !r.error);
  assert.equal(ok.length, 1, JSON.stringify(results));
  assert.ok(["busy", "turn_mismatch"].includes(code(results.find((r) => r.error))), JSON.stringify(results));
  await (results[0].error ? two : one).call("agent_wait", { agent_id: "rev" });
  assert.equal(one.prompts().filter((p) => /from (one|two)/.test(p.text)).length, 1);

  // The other hub's view was stale; it numbers on from the turn it did not take.
  const loser = results[0].error ? one : two;
  assert.equal(code(await loser.call("agent_send", pin(d, 1, "again"))), "turn_mismatch");
  const next = await loser.call("agent_send", { ...pin(d, 2, "turn two"), wait: true });
  assert.equal(next.error, undefined, next.error);
  assert.equal(next.turns, 3);
});

test("a claim that cannot be recorded sends nothing", async (t) => {
  const hub = await startHub(t);
  const d = await reviewer(hub);
  fs.rmSync(claimsDir(hub), { recursive: true, force: true });
  fs.writeFileSync(claimsDir(hub), "not a directory");
  assert.equal(code(await hub.call("agent_send", pin(d, 1, "x"))), "claim_failed");
  assert.equal(code(await hub.call("agent_ask", { agent: "rev", message: "x" })), "claim_failed");
  assert.equal(hub.prompts().length, 1);
});

test("an ambiguous provider failure leaves the claim pending, and no hub sends into the session", async (t) => {
  const one = await startHub(t);
  const d = await reviewer(one);
  const failed = await one.call("agent_send", { agent_id: "rev", mode: "turn", message: "FAIL: maybe", wait: true });
  assert.match(failed.error ?? failed.last_turn?.stop_reason ?? "", /failed|fake provider failure/);
  const [claim] = readClaims(one);
  assert.equal(claim.status, "unknown");
  assert.equal(claim.turn_index, 1);
  assert.match(claim.error, /fake provider failure/);
  await one.close();

  const two = await startHub(t, { dir: one.dir });
  const status = await two.call("agent_status", { agent_id: "rev" });
  assert.equal(status.pending_claim.claim_id, claim.claim_id);
  assert.equal(code(await two.call("agent_send", pin(d, 2, "retry"))), "claim_pending");
  assert.equal(code(await two.call("agent_ask", { agent: "rev", message: "retry" })), "claim_pending");
  assert.equal(two.prompts().length, 2, "turn zero and the failed turn; nothing after");
});

test("a restart with an unresolved claim prevents replay until it is released by hand", async (t) => {
  const one = await startHub(t);
  const d = await reviewer(one);
  await one.call("agent_send", pin(d, 1, "SLEEP:30000 controls"));
  const [held] = readClaims(one);
  assert.equal(held.status, "in_flight");
  await one.close();
  for (let i = 0; i < 100 && alive(held.pid); i++) await new Promise((r) => setTimeout(r, 50));

  const two = await startHub(t, { dir: one.dir });
  assert.equal(code(await two.call("agent_send", pin(d, 1, "controls"))), "claim_pending");
  assert.equal(code(await two.call("agent_send", pin(d, 2, "controls"))), "claim_pending");
  assert.equal(code(await two.call("agent_ask", { agent: "rev", message: "controls" })), "claim_pending");
  assert.equal(two.prompts().length, 2, "the interrupted send was not replayed");

  assert.match((await two.call("agent_release_claim", { agent_id: "rev", claim_id: "nope" })).error, /not nope/);
  const released = await two.call("agent_release_claim", { agent_id: "rev", claim_id: held.claim_id });
  assert.equal(released.released.claim_id, held.claim_id);
  assert.deepEqual(claimFiles(two), []);

  // The interrupted turn counts as sent: the pinned count it was sent under is now stale.
  assert.equal(code(await two.call("agent_send", pin(d, 1, "controls"))), "turn_mismatch");
  const r = await two.call("agent_send", { ...pin(d, 2, "after release"), wait: true });
  assert.equal(r.error, undefined, r.error);
});

test("a claim still running in a live hub cannot be released", async (t) => {
  const hub = await startHub(t);
  const d = await reviewer(hub);
  await hub.call("agent_send", pin(d, 1, "SLEEP:2000 working"));
  const [held] = readClaims(hub);
  assert.equal(code(await hub.call("agent_release_claim", { agent_id: "rev", claim_id: held.claim_id })), "busy");
  assert.equal((await hub.call("agent_status", { agent_id: "rev" })).pending_claim, undefined, "its own running turn is not news");
  await hub.call("agent_wait", { agent_id: "rev" });
  assert.deepEqual(claimFiles(hub), []);
});

test("processes racing for one session: exactly one acquires it", async (t) => {
  const { spawn } = await import("node:child_process");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claims-"));
  t.after(() => removeDir(dir));
  const claims = new URL("../dist/claims.js", import.meta.url).href;
  const startAt = Date.now() + 1500;
  // Each racer waits for a common instant, so the acquires genuinely overlap.
  const racer = `
    const { ClaimStore, TurnGate } = await import(${JSON.stringify(claims)});
    const gate = new TurnGate(new ClaimStore(${JSON.stringify(dir)}), () => 1);
    while (Date.now() < ${startAt}) {}
    try { gate.acquire("rev", "fake_shared", 1, 1); console.log("acquired"); }
    catch (e) { console.log(e.code); }
    setTimeout(() => {}, 300);`;
  const outcomes = await Promise.all(
    Array.from({ length: 8 }, () =>
      new Promise((resolve, reject) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", racer]);
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.on("error", reject);
        p.on("exit", () => resolve(out.trim()));
      }),
    ),
  );
  assert.equal(outcomes.filter((o) => o === "acquired").length, 1, outcomes.join(","));
  assert.ok(outcomes.every((o) => ["acquired", "busy", "claim_pending"].includes(o)), outcomes.join(","));
});

test("a second gate on the same session is refused while the first holds it, then sees its turn", async () => {
  const os = await import("node:os");
  const { ClaimStore, TurnGate } = await import("../dist/claims.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claims-"));
  try {
    const store = new ClaimStore(dir);
    const a = new TurnGate(store, () => 1);
    const b = new TurnGate(store, () => 1);
    assert.equal(a.acquire("rev", "s1", 1, 1), 1);
    assert.throws(() => b.acquire("rev", "s1", 1, 1), (e) => e.code === "busy");
    a.settle("s1", 2);
    assert.throws(() => b.acquire("rev", "s1", 1, 1), (e) => e.code === "turn_mismatch");
    assert.equal(b.acquire("rev", "s1", 1), 2, "an unpinned turn numbers on from the other gate's");
  } finally {
    removeDir(dir);
  }
});

test("a refusal that never reached the model releases the claim, so the follow-up send goes through", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  for (const [i, refusal] of [
    "ERRCODE:-32000:You've hit your usage limit. Try again at 5 pm.",
    "ERRCODE:-32602:Invalid params: prompt",
  ].entries()) {
    const refused = await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: refusal, wait: true });
    assert.match(refused.error ?? refused.last_turn?.stop_reason ?? "", /failed|limit|credentials|Invalid/, `refusal ${i}`);
    assert.deepEqual(claimFiles(hub), [], `refusal ${i} left a claim behind`);
    // The adapter is intact, so the agent takes the next turn in the same hub.
    assert.equal((await hub.call("agent_status", { agent_id: "rev" })).state, "idle", `refusal ${i}`);
    const retry = await hub.call("agent_ask", { agent: "rev", message: `retry ${i}` });
    assert.equal(retry.error, undefined, `refusal ${i}: ${retry.error}`);
    assert.match(retry.reply, new RegExp(`retry ${i}`));
  }
});

test("a credentials refusal releases the claim too, so a resumed agent is not blocked", async (t) => {
  const one = await startHub(t);
  await reviewer(one);
  await one.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "ERRCODE:-32000:Authentication required: OAuth access token has been revoked.",
    wait: true,
  });
  assert.equal((await one.call("agent_status", { agent_id: "rev" })).state, "failed");
  assert.deepEqual(claimFiles(one), []);
  await one.close();

  const two = await startHub(t, { dir: one.dir });
  const retry = await two.call("agent_ask", { agent: "rev", message: "after sign-in" });
  assert.equal(retry.error, undefined, retry.error);
  assert.match(retry.reply, /after sign-in/);
});

test("a limit error after the turn produced output is a mid-turn failure and keeps the claim pending", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "PARTIAL: ERRCODE:-32000:You've hit your usage limit.",
    wait: true,
  });
  const [claim] = readClaims(hub);
  assert.equal(claim.status, "unknown", "half a reply was produced, so the outcome is not known");
  await hub.close();
  const two = await startHub(t, { dir: hub.dir });
  assert.equal(code(await two.call("agent_ask", { agent: "rev", message: "retry" })), "claim_pending");
});

test("a -32000 that is neither auth nor a limit stays an unknown claim", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: "ERRCODE:-32000:internal hiccup", wait: true });
  assert.equal(readClaims(hub)[0]?.status, "unknown");
  await hub.close();
  const two = await startHub(t, { dir: hub.dir });
  assert.equal(code(await two.call("agent_ask", { agent: "rev", message: "retry" })), "claim_pending");
});
