// Two incidents from 2 Dec 2026: an agent_wait that outlived its timeout by hours, and a
// provider that retried failing API calls while agent_status just said "running".
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { AgentRun } from "../dist/agent-run.js";
import { classifyProviderError, refusedBeforeRun } from "../dist/provider-errors.js";
import { redactSecrets, redactedTail } from "../dist/redact.js";
import { wallClockTimeout } from "../dist/wall-clock.js";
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

  // agent_wait carries the stall when it times out, but stderr only when asked for.
  const waited = await hub.call("agent_wait", { agent_id: "quiet", timeout_s: 1 });
  assert.equal(waited.timed_out, true);
  assert.ok(waited.stalled_since);
  assert.equal(waited.adapter_stderr, undefined, "stderr is not in agent_wait by default");
  const asked = await hub.call("agent_wait", { agent_id: "quiet", timeout_s: 1, include_adapter_stderr: true });
  assert.match(asked.adapter_stderr, /ENOTFOUND/);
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

const SECRETS = [/sk-ant-/, /SECRETSECRET/, /ENVENVENV/, /ghp_abcdef/, /COOKIEVALUE/];

test("adapter stderr is redacted before it leaves the hub, and absent from agent_wait unless asked for", async (t) => {
  process.env.AGENT_HUB_STALL_AFTER_MS = "300";
  t.after(() => delete process.env.AGENT_HUB_STALL_AFTER_MS);
  const hub = await startHub(t);
  await dispatch(hub, "leaky", "LEAK: SLEEP:20000 retrying");
  await new Promise((r) => setTimeout(r, 800));

  const status = await hub.call("agent_status", { agent_id: "leaky" });
  assert.ok(status.stalled_since);
  assert.match(status.adapter_stderr, /request failed/, "the useful lines are kept");
  assert.match(status.adapter_stderr, /\[redacted\]/);
  const asked = await hub.call("agent_wait", { agent_id: "leaky", timeout_s: 1, include_adapter_stderr: true });
  const plain = await hub.call("agent_wait", { agent_id: "leaky", timeout_s: 1 });
  const all = await hub.call("agent_wait", { agent_ids: ["leaky"], timeout_s: 1 });
  assert.equal(plain.adapter_stderr, undefined);
  assert.equal(all.results[0].adapter_stderr, undefined);
  for (const [where, text] of [
    ["agent_status", JSON.stringify(status)],
    ["agent_wait include_adapter_stderr", JSON.stringify(asked)],
    ["agent_wait", JSON.stringify(plain)],
    ["agent_wait agent_ids", JSON.stringify(all)],
  ]) {
    for (const secret of SECRETS) assert.doesNotMatch(text, secret, `${where} leaked ${secret}`);
  }
});

test("redactSecrets masks credentials by header, variable name and token shape, and nothing else", () => {
  const cases = [
    "Authorization: Bearer sk-ant-api03-abcdefghijkl",
    "authorization=Basic dXNlcjpwYXNz",
    "ANTHROPIC_API_KEY=sk-ant-oat01-abcdefghijkl",
    "OPENAI_API_KEY='sk-proj-abcdefghijkl'",
    '{"access_token": "abc123def456", "ok": true}',
    "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123",
    "MY_SECRET=hunter2hunter2",
    "DB_PASSWORD: correct-horse",
    "slack xoxb-1234567890-abcdefghij failed",
    "Cookie: session=abc; csrf=def",
    "Set-Cookie: sid=abc123; HttpOnly",
    "retry via https://user:p4ssw0rd@proxy.example:8080/",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
    "key AKIAABCDEFGHIJKLMNOP",
    "bearer abcdefghijklmnop",
  ];
  const leaked =
    /sk-ant|sk-proj|ghp_|hunter2|correct-horse|xoxb|p4ssw0rd|AKIAABC|eyJ|abc123def456|dXNlcjpwYXNz|session=abc|sid=abc123|abcdefghijklmnop/;
  for (const text of cases) {
    const out = redactSecrets(text);
    assert.match(out, /\[redacted\]/, text);
    assert.doesNotMatch(out, leaked, out);
  }
  assert.equal(redactSecrets(redactSecrets(cases[0])), redactSecrets(cases[0]), "idempotent");
  const benign = "getaddrinfo ENOTFOUND api.anthropic.com (attempt 5 of 10)";
  assert.equal(redactSecrets(benign), benign);
});

test("a stderr tail cut mid-token does not leak the rest of the token", () => {
  const text = "x".repeat(50) + "\nAuthorization: Bearer sk-ant-api03-SECRETSECRETSECRETSECRET\nlast line";
  // Every cut point: the half-token that survives a naive slice must not show.
  for (let max = 10; max < text.length; max++) {
    const out = redactedTail(text, max);
    assert.doesNotMatch(out, /SECRET|sk-ant/, `max=${max}: ${out}`);
  }
  assert.match(redactedTail(text, 1000), /last line/);
});

test("provider errors are classified from their text, not their JSON-RPC code", () => {
  const cases = [
    ["Authentication required: OAuth access token has been revoked.", "auth_required"],
    ['401 {"error":{"type":"authentication_error"}}', "auth_required"],
    ["Please log in again", "auth_required"],
    ["Invalid API key", "auth_required"],
    ["turn failed: rate limited", "rate_limited"],
    ["You've hit your usage limit", "rate_limited"],
    ["429 Too Many Requests", "rate_limited"],
    ["quota exceeded for this plan", "rate_limited"],
    ["usage limit reached for your account; sign in with another account", "rate_limited"],
    ["internal hiccup", "turn_failed"],
    ["context window exceeded: max tokens", "turn_failed"],
  ];
  for (const [message, kind] of cases) assert.equal(classifyProviderError(message), kind, message);
  assert.equal(classifyProviderError("failed", { reason: "rate_limit" }), "rate_limited", "data counts too");
  assert.equal(refusedBeforeRun("rate_limited", -32000, false), true);
  assert.equal(refusedBeforeRun("rate_limited", -32000, true), false, "after output it is a mid-turn failure");
  assert.equal(refusedBeforeRun("turn_failed", -32602, false), true, "invalid params is answered before the run");
  assert.equal(refusedBeforeRun("turn_failed", -32603, false), false);
});

test("a -32000 error is labelled by what it says: rate limit, auth, or neither", async (t) => {
  const hub = await startHub(t);
  const kinds = {};
  for (const [name, message] of [
    ["limited", "turn failed: rate limited"],
    ["other", "internal hiccup"],
    ["authed", "Authentication required"],
  ]) {
    await dispatch(hub, name, `ERRCODE:-32000:${message}`);
    const r = await hub.call("agent_wait", { agent_id: name, timeout_s: 20 });
    assert.equal(r.timed_out, false, name);
    kinds[name] = r.last_error.kind;
  }
  assert.deepEqual(kinds, { limited: "rate_limited", other: "turn_failed", authed: "auth_required" });
});

test("a wall clock stepped backwards does not stretch a wait", async (t) => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  const run = runningRun();
  const waiting = run.wait(1500);
  mock.timers.setTime(Date.now() - 3600 * 1000);
  const result = await Promise.race([waiting, new Promise((r) => setTimeout(() => r("still waiting"), 8000))]);
  assert.equal(result, null, "the monotonic deadline still ends the wait");
});

test("wallClockTimeout fires once, and a cancelled one never fires", async () => {
  let fired = 0;
  wallClockTimeout(50, () => (fired += 1), 10);
  const cancel = wallClockTimeout(50, () => (fired += 10), 10);
  cancel();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fired, 1);
});

test("a cancelled wait stops waiting and frees its waiter and timer", async () => {
  const run = runningRun();
  const abort = new AbortController();
  const waiting = run.wait(3600 * 1000, abort.signal);
  assert.equal(run.waiters.length, 1);
  abort.abort();
  assert.equal(await waiting, null);
  assert.equal(run.waiters.length, 0, "the waiter is dropped");
  assert.equal(await run.wait(3600 * 1000, abort.signal), null, "an already-cancelled call does not wait at all");
  assert.equal(run.waiters.length, 0);
});
