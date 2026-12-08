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

test("a malformed-request refusal before any activity proves the turn never ran, so the claim is released", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  const refused = await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "ERRCODE:-32602:Invalid params: prompt",
    wait: true,
  });
  assert.match(refused.error ?? refused.last_turn?.stop_reason ?? "", /failed|Invalid/);
  assert.deepEqual(claimFiles(hub), [], "nothing ran, so no claim is left behind");
  assert.equal((await hub.call("agent_status", { agent_id: "rev" })).state, "idle");
  const retry = await hub.call("agent_ask", { agent: "rev", message: "retry" });
  assert.equal(retry.error, undefined, retry.error);
  assert.match(retry.reply, /retry/);
});

test("an adapter's documented pre-turn refusal (data.reason) is released; the same code without it is not", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: 'ERRDATA:{"reason":"claude_subscription_not_supported"} ERRCODE:-32000:This integration does not support subscriptions.',
    wait: true,
  });
  assert.deepEqual(claimFiles(hub), [], "a documented reason proves the refusal came before the turn");

  await hub.call("agent_ask", { agent: "rev", message: "fine" });
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: 'ERRDATA:{"reason":"something_else"} ERRCODE:-32000:blocked',
    wait: true,
  });
  assert.equal(readClaims(hub)[0]?.status, "unknown", "an undocumented reason proves nothing");
});

test("a usage-limit error is never released by its text, however immediate; the refusal says why and how to release", async (t) => {
  const hub = await startHub(t);
  const d = await reviewer(hub);
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "ERRCODE:-32000:You've hit your usage limit. Try again at 5 pm.",
    wait: true,
  });
  const [claim] = readClaims(hub);
  assert.equal(claim.status, "unknown");
  assert.equal(claim.error_kind, "rate_limited");
  // The limit left the adapter intact, so the agent is rate_limited (not failed) and the next send reaches the claim,
  // which a limit read only from the error text keeps (a structured one releases it: turn-end-and-rate-limit.test.mjs).
  const status = await hub.call("agent_status", { agent_id: "rev" });
  assert.equal(status.state, "rate_limited");
  assert.equal(status.rate_limited.source, "text");
  assert.match(status.rate_limited.how_to_continue, /claim is kept/);

  const refused = await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: "again", wait: true });
  assert.equal(code(refused), "claim_pending");
  assert.match(refused.error, /usage or rate limit/);
  const call = `agent_release_claim(${JSON.stringify({ agent_id: d.agent_id, claim_id: claim.claim_id })})`;
  assert.ok(refused.error.includes(call), `the refusal carries the exact call ${call}\n${refused.error}`);
  assert.equal(hub.prompts().length, 2, "nothing was sent after the limit error");

  const released = await hub.call("agent_release_claim", { agent_id: d.agent_id, claim_id: claim.claim_id });
  assert.equal(released.released.claim_id, claim.claim_id);
  const next = await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: "after the limit", wait: true });
  assert.equal(next.error, undefined, next.error);
  assert.match(next.reply, /after the limit/);
});

test("a turn that ran silently and then hit a limit error keeps its claim", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "SLEEP:1500 ERRCODE:-32000:usage limit reached",
    wait: true,
  });
  assert.equal(readClaims(hub)[0]?.status, "unknown", "no output is not evidence the model never ran");
  const again = await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: "resend", wait: true });
  assert.equal(code(again), "claim_pending");
  assert.equal(hub.prompts().length, 2, "the resend was not accepted");
});

test("an error that merely echoes limit wording keeps its claim", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "ERRCODE:-32603:Internal error while handling your request about rate limit docs",
    wait: true,
  });
  assert.equal(readClaims(hub)[0]?.status, "unknown");
});

test("a malformed-request error on a correction turn keeps the claim when the first turn replied", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: `go ERRAFTER:-32602:Invalid params\nREPLIES:${JSON.stringify(["no json here"])}`,
    output_schema: schema,
    wait: true,
  });
  const turns = (await hub.call("agent_transcript", { agent_id: "rev", mode: "turns" })).turns;
  assert.match(turns.at(-1).prompt, /did not end with JSON matching/, "the correction turn ran");
  assert.equal(readClaims(hub)[0]?.status, "unknown", "the first turn replied, so the claim stays");
});

test("a malformed-request error after the turn produced output keeps its claim", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "PARTIAL: ERRCODE:-32602:Invalid params",
    wait: true,
  });
  assert.equal(readClaims(hub)[0]?.status, "unknown", "half a reply was produced");
});

test("a credentials error is not released either; the refusal after a restart names it", async (t) => {
  const one = await startHub(t);
  const d = await reviewer(one);
  await one.call("agent_send", {
    agent_id: "rev",
    mode: "turn",
    message: "ERRCODE:-32000:Authentication required: OAuth access token has been revoked.",
    wait: true,
  });
  assert.equal((await one.call("agent_status", { agent_id: "rev" })).state, "failed");
  const [claim] = readClaims(one);
  assert.equal(claim.status, "unknown");
  assert.equal(claim.error_kind, "auth_required");
  await one.close();

  const two = await startHub(t, { dir: one.dir });
  const refused = await two.call("agent_ask", { agent: "rev", message: "after sign-in" });
  assert.equal(code(refused), "claim_pending");
  assert.match(refused.error, /authentication failure/);
  assert.ok(refused.error.includes(`agent_release_claim(${JSON.stringify({ agent_id: d.agent_id, claim_id: claim.claim_id })})`));
});

test("an unrelated -32000 stays an unknown claim with no guess about its cause", async (t) => {
  const hub = await startHub(t);
  await reviewer(hub);
  await hub.call("agent_send", { agent_id: "rev", mode: "turn", message: "ERRCODE:-32000:internal hiccup", wait: true });
  const [claim] = readClaims(hub);
  assert.equal(claim.status, "unknown");
  assert.equal(claim.error_kind, undefined);
});
