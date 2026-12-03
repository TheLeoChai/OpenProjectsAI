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
    ["invalid x-api-key", "auth_required"],
    ["Please run /login", "auth_required"],
    ["Credit balance is too low", "rate_limited"],
    ["You've hit your limit · resets 3am", "rate_limited"],
    ["internal hiccup", "turn_failed"],
    ["context window exceeded: max tokens", "turn_failed"],
    ["Request failed: context limit exceeded", "turn_failed"],
    ["network error ECONNRESET", "turn_failed"],
  ];
  for (const [message, kind] of cases) assert.equal(classifyProviderError(message), kind, message);
  assert.equal(classifyProviderError("failed", { reason: "rate_limit" }), "rate_limited", "data counts too");
  // Whether a turn provably never ran is decided by structure, never by the message.
  assert.equal(refusedBeforeRun(-32602, undefined, false), true, "invalid params, before any activity");
  assert.equal(refusedBeforeRun(-32600, undefined, false), true, "invalid request, before any activity");
  assert.equal(refusedBeforeRun(-32602, undefined, true), false, "after activity it proves nothing");
  assert.equal(refusedBeforeRun(-32000, { reason: "claude_subscription_not_supported" }, false), true);
  assert.equal(refusedBeforeRun(-32000, { reason: "claude_subscription_not_supported" }, true), false);
  assert.equal(refusedBeforeRun(-32000, { reason: "unknown" }, false), false, "only documented reasons count");
  assert.equal(refusedBeforeRun(-32000, undefined, false), false, "a plain authRequired is also raised mid-turn");
  assert.equal(refusedBeforeRun(-32603, undefined, false), false);
  assert.equal(refusedBeforeRun(undefined, undefined, false), false);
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

/** [rule, text, fragments that must not survive]: one row per redaction rule, as gitleaks tests its rules. */
const PEM_BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nabcdEFGHijklMNOPqrstUVWXyz0123456789";
const B64 = "dGhpcyBpcyBhIHZlcnkgbG9uZyBiYXNlNjQgc2VjcmV0IHZhbHVlIHRoYXQgc2hvdWxkIG5vdCBsZWFr";
const RULE_CASES = [
  ["pem multi-line", `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`, ["MIIEvQ", "abcdEFGH"]],
  ["pem joined on one line", `-----BEGIN PRIVATE KEY----- ${PEM_BODY.replace("\n", " ")} -----END PRIVATE KEY-----`, ["MIIEvQ", "abcdEFGH"]],
  ["pem rsa", `-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY}\n-----END RSA PRIVATE KEY-----`, ["MIIEvQ"]],
  ["pem openssh", `-----BEGIN OPENSSH PRIVATE KEY-----\n${PEM_BODY}\n-----END OPENSSH PRIVATE KEY-----`, ["MIIEvQ"]],
  ["pem certificate", `-----BEGIN CERTIFICATE-----\n${PEM_BODY}\n-----END CERTIFICATE-----`, ["MIIEvQ"]],
  ["pem in gcp json, escaped newlines", `{"private_key": "-----BEGIN PRIVATE KEY-----\\nMIIEvQ\\nabcdEFGH\\n-----END PRIVATE KEY-----\\n"}`, ["MIIEvQ", "abcdEFGH"]],
  ["pem with no end (cut off)", `before\n-----BEGIN PRIVATE KEY-----\n${PEM_BODY}`, ["MIIEvQ", "abcdEFGH"]],
  ["pem with no begin (tail of a buffer)", `${PEM_BODY}\n-----END PRIVATE KEY-----\nafter`, ["MIIEvQ", "abcdEFGH"]],
  ["pem body lines alone", `${"A1b2C3d4E5f6G7h8".repeat(4)}\n${"Z9y8X7w6V5u4T3s2".repeat(4)}`, ["A1b2C3d4E5f6G7h8A1b2"]],
  ["authorization header", "Authorization: Bearer sk-ant-api03-abcdefghijkl", ["sk-ant", "abcdefghijkl"]],
  ["authorization basic", "authorization=Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
  ["authorization in json", '{"headers":{"authorization":"Bearer abcdef123456"},"x":1}', ["abcdef123456"]],
  ["authorization with a space before the colon", "Authorization : Bearer abc123def", ["abc123def"]],
  ["x-api-key header", "headers: {x-api-key: abc123SECRETxyz, other: 1}", ["abc123SECRETxyz"]],
  ["cookie", "Cookie: sid=abc; other=2\nnext line", ["sid=abc"]],
  ["set-cookie", "Set-Cookie: sid=abc123; HttpOnly", ["abc123"]],
  ["env api key", "ANTHROPIC_API_KEY=sk-ant-oat01-abcdefghijkl", ["sk-ant", "abcdefghijkl"]],
  ["quoted env api key with a space", 'OPENAI_API_KEY = "sk_thing with space"', ["sk_thing", "with space"]],
  ["json api_key", '{"api_key":"abc123SECRETxyz"}', ["abc123SECRETxyz"]],
  ["json apiKey", '{"apiKey": "abc123SECRETxyz"}', ["abc123SECRETxyz"]],
  ["json access_token", '{"access_token": "abc123def456", "ok": true}', ["abc123def456"]],
  ["refresh token", 'refresh_token":"1//0gabcdef"', ["0gabcdef"]],
  ["spaced name", "API KEY: abc123xyz", ["abc123xyz"]],
  ["aws secret assignment", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", ["wJalrXUtnFEMI"]],
  ["bare secret then base64", "secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", ["wJalrXUtnFEMI"]],
  ["Token then quoted base64", `Token "${B64}"`, [B64.slice(0, 30)]],
  ["token=base64", `token=${B64}==`, [B64.slice(0, 30)]],
  ["password", "password=hunter2 user=bob", ["hunter2"]],
  ["quoted password with a space", 'password="hun ter2" x', ["hun ter2"]],
  ["url password", "postgres://u:p%40ss@host/db", ["p%40ss"]],
  ["url password containing a slash", "postgres://u:p/ss@host/db", ["p/ss"]],
  ["url password with a colon in the user part", "https://user:p4ssw0rd@proxy.example:8080/", ["p4ssw0rd"]],
  ["query api_key", "GET /v1?api_key=abc123&x=1", ["abc123"]],
  ["query access_token", "GET /v1?access_token=abc123&x=1", ["abc123"]],
  ["query key", "GET /v1?key=AbCdEf123456&x=1", ["AbCdEf123456"]],
  ["sas signature", "GET /blob?sv=2020&sig=abcDEF%2Bghi123&se=x", ["abcDEF%2Bghi123"]],
  ["bare sig", "sig=abcDEF%2Bghi", ["abcDEF%2Bghi"]],
  ["azure account key", "AccountKey=abcdefg+hij/klm==;EndpointSuffix=x", ["abcdefg+hij"]],
  ["url password with an empty user", "redis://:pw0rdSecret@cache.internal:6379/0", ["pw0rdSecret"]],
  ["gitlab runner token", "glrt-abcdefghij1234567890", ["abcdefghij1234567890"]],
  ["gitlab ci build token", "glcbt-abcdefghij1234567890", ["abcdefghij1234567890"]],
  ["slack app-level token", "xapp-1-A0123BCDEFG-1234567890123-abcdef0123456789", ["A0123BCDEFG", "abcdef0123456789"]],
  ["slack refresh token", "xoxe-1-My0xLXByb2Qtb2F1dGg4ZXhhbXBsZQ", ["My0xLXByb2Qtb2F1dGg4"]],
  ["slack rotating user token", "xoxe.xoxp-1-My0xLXByb2Qtb2F1dGg4ZXhhbXBsZQ", ["My0xLXByb2Qtb2F1dGg4"]],
  ["stripe webhook secret", "whsec_abcdefghijklmnop1234", ["abcdefghijklmnop"]],
  ["twilio api key", "SK0123456789abcdef0123456789abcdef", ["0123456789abcdef0123456789abcdef"]],
  ["anthropic", "sk-ant-api03-AbCdEf-ghIJ_kl", ["AbCdEf"]],
  ["openai project", "key sk-proj-abcDEF123_456-ghiJKL789", ["abcDEF123"]],
  ["stripe live", "sk_live_abcdefghijklmnop1234", ["abcdefghijklmnop"]],
  ["stripe restricted", "rk_live_abcdefghijklmnop1234", ["abcdefghijklmnop"]],
  ["github pat", "ghp_abcdefghijklmnopqrstuvwxyz0123", ["abcdefghijklmnop"]],
  ["github fine-grained", "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz", ["abcdefghijkl"]],
  ["gitlab", "glpat-abcdefghij1234567890", ["abcdefghij1234567890"]],
  ["hugging face", "hf_abcdefghijklmnopqrstuvwxyz0123", ["abcdefghijklmnop"]],
  ["npm", "npm_abcdefghijklmnopqrstuvwxyz0123456789", ["abcdefghijklmnop"]],
  ["pypi", `pypi-AgEIcHlwaS5vcmc${"abcdEFGH0123".repeat(5)}`, ["abcdEFGH0123"]],
  ["slack bot", "slack xoxb-1234567890-abcdefghij failed", ["1234567890-abcdefghij"]],
  ["slack webhook", "https://hooks.slack.com/services/T0123ABCD/B0123ABCD/abcdefGHIJKLmnop", ["abcdefGHIJKLmnop"]],
  ["aws access key id", "id AKIAIOSFODNN7EXAMPLE", ["AKIAIOSFODNN7EXAMPLE"]],
  ["google api key", "AIzaSyA-1234567890abcdefghijklmnopqrstuv", ["1234567890abcdef"]],
  ["google oauth token", "ya29.a0AfH6SMBabcdefghijklmnop12345", ["a0AfH6SMB"]],
  ["sendgrid", "SG.abcdefghijklmnop1234.abcdefghijklmnop1234567", ["abcdefghijklmnop"]],
  ["jwt", "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", ["eyJhbGci", "abcdefghijklmnop"]],
  ["bare bearer", "retry with bearer abcdefghijklmnop", ["abcdefghijklmnop"]],
];

test("every redaction rule masks its sample, and masking is idempotent", () => {
  for (const [rule, text, forbidden] of RULE_CASES) {
    const out = redactSecrets(text);
    assert.notEqual(out, text, `${rule}: unchanged`);
    for (const f of forbidden) assert.ok(!out.includes(f), `${rule}: "${f}" survived in ${JSON.stringify(out)}`);
    assert.equal(redactSecrets(out), out, `${rule}: not idempotent`);
  }
});

test("ordinary log text is left alone", () => {
  for (const text of [
    "getaddrinfo ENOTFOUND api.anthropic.com (attempt 5 of 10)",
    "request failed with status 502 after 3 retries",
    "design signal author monkey keyboard",
    "see /usr/local/lib/node_modules/@agentclientprotocol/claude-agent-acp/dist/acp-agent.js:3199",
    "token budget exceeded; session started at 2026-12-03T04:12:07Z",
    "exit code=1 signal=SIGTERM",
    "session_id: 3f2504e0-4f89-11d3-9a0c-0305e82c3301",
    "sessionId=3f2504e0-4f89-11d3-9a0c-0305e82c3301 resumed",
    '{"session id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301"}',
    "GET http://localhost:3000/@vite/client 200",
    "fetching https://registry.npmjs.org:443/@scope/pkg failed",
    '{"max_tokens": 4096, "input_tokens": 1200}',
    "max_tokens: 4096",
    "POST /v1/messages?max_tokens=4096",
  ]) {
    assert.equal(redactSecrets(text), text);
  }
});

test("redaction is linear: 1 MB of adversarial input takes under 200 ms, and cut input is marked", () => {
  const inputs = {
    dashes: "-".repeat(1 << 20),
    "dashes and a name": "-".repeat(1 << 20) + "token",
    "name affixes": "a-token-".repeat(1 << 17),
    "url starts": "://x:".repeat(1 << 18),
    "ampersand names": "&a-key".repeat(1 << 17),
    "key prefixes": "-----BEGIN A-----".repeat(1 << 16),
    spaces: "secret" + " ".repeat(1 << 20),
    "jwt starts": " eyJ".repeat(1 << 18),
    "jwt starts, dashed": "-eyJ".repeat(1 << 18),
    "words and spaces": "ab cd ".repeat(1 << 18),
  };
  for (const [what, text] of Object.entries(inputs)) {
    const started = performance.now();
    const out = redactSecrets(text);
    const ms = performance.now() - started;
    assert.ok(ms < 200, `${what}: ${ms.toFixed(0)} ms`);
    assert.match(out, /\[\d+ more characters not shown\]$/, what);
  }
  const started = performance.now();
  redactedTail("-".repeat(1 << 20), 800);
  assert.ok(performance.now() - started < 200, "redactedTail too");
});

test("a secret split by the 16 KB cap shows none of its kept half", () => {
  const CAP = 16 * 1024;
  // Not a run of one character: a long base64-looking line is itself masked.
  const filler = "ab ".repeat(CAP);
  const jwt = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${"abcdEFGH0123".repeat(5)}`;
  const tokens = {
    "postgres url": "postgres://user:Xk9mQ2vL8pR4tW7yZ1nB@h",
    "redis url, empty user": "redis://:Xk9mQ2vL8pR4tW7yZ1nB@h",
    github: "ghp_abcdefghijklmnopqrstuvwxyz0123",
    gitlab: "glpat-abcdefghij1234567890",
    "stripe webhook": "whsec_abcdefghijklmnop1234",
    jwt,
  };
  for (const [kind, token] of Object.entries(tokens)) {
    // `kept` characters of the token fall inside the cap, the rest outside it.
    for (let kept = 0; kept < token.length; kept++) {
      const out = redactSecrets(`${filler.slice(0, CAP - 1 - kept)} ${token}`);
      const [shown] = out.split("\n[");
      assert.match(shown, /^[ab ]+$/, `${kind}, ${kept} kept: ${JSON.stringify(shown.slice(-40))}`);
    }
    // Whole inside the cap, it is masked like any other.
    const whole = redactSecrets(`${filler.slice(0, CAP - 1 - token.length)} ${token} tail`);
    assert.ok(!whole.includes(token.slice(6, 20)), `${kind}: whole token survived`);
  }
});

test("a secret inside the first 16 KB of a long message is still masked, and nothing past it is shown", () => {
  const out = redactSecrets(`password=hunter2 ${"x".repeat(40_000)} ghp_abcdefghijklmnopqrstuvwxyz0123`);
  assert.doesNotMatch(out, /hunter2|ghp_/);
  assert.ok(out.length < 17_000);
});

test("a stderr tail cut anywhere inside a private key shows none of its body", () => {
  const pem = `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`;
  const text = `earlier line\n${pem}\nlater line`;
  for (let from = 0; from < pem.length + 12; from++) {
    // What a rolling buffer holds once its start has moved `from` characters into the key.
    for (const max of [30, 80, 600]) {
      const out = redactedTail(text.slice(from), max);
      assert.doesNotMatch(out, /MIIEvQ|abcdEFGH|ijklMNOP|qrstUVWX|0123456789/, `from=${from} max=${max}: ${out}`);
    }
  }
});

test("a private key in adapter stderr never reaches agent_status or agent_wait", async (t) => {
  process.env.AGENT_HUB_STALL_AFTER_MS = "300";
  t.after(() => delete process.env.AGENT_HUB_STALL_AFTER_MS);
  const hub = await startHub(t);
  await dispatch(hub, "keyed", "PEM: SLEEP:20000 loading");
  await new Promise((r) => setTimeout(r, 800));
  const status = await hub.call("agent_status", { agent_id: "keyed" });
  const asked = await hub.call("agent_wait", { agent_id: "keyed", timeout_s: 1, include_adapter_stderr: true });
  assert.match(status.adapter_stderr, /key loaded/, "the useful lines are kept");
  for (const text of [JSON.stringify(status), JSON.stringify(asked)]) {
    assert.doesNotMatch(text, /PEMBODY|GCPBODY|MIIEvQ|BEGIN PRIVATE/);
  }
});

test("a later successful turn clears last_error and the stderr kept for it", async (t) => {
  const hub = await startHub(t);
  await dispatch(hub, "mends", "hello");
  await hub.call("agent_wait", { agent_id: "mends" });
  const failed = await hub.call("agent_send", {
    agent_id: "mends",
    mode: "turn",
    message: "STDERR: ERRCODE:-32602:Invalid params",
    wait: true,
  });
  assert.ok(failed.error || failed.last_turn?.stop_reason === "failed");
  const bad = await hub.call("agent_status", { agent_id: "mends" });
  assert.equal(bad.last_error.kind, "turn_failed");
  assert.match(bad.adapter_stderr, /ENOTFOUND/);

  const ok = await hub.call("agent_ask", { agent: "mends", message: "fine now" });
  assert.equal(ok.error, undefined, ok.error);
  const good = await hub.call("agent_status", { agent_id: "mends" });
  assert.equal(good.last_error, undefined);
  assert.equal(good.adapter_stderr, undefined);
});
