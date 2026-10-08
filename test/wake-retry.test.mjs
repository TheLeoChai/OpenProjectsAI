import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventBus } from "../dist/events.js";
import { deliverWakeWithRetry, discoverOpenCodePorts } from "../dist/wake.js";

const event = { type: "turn_end", agent_id: "worker", turn_index: 0, stop_reason: "end_turn", preview: "done" };
const opencode = (url) => ({ kind: "opencode", url, sessionId: "ses_x", registeredAt: "2026-09-24T00:00:00Z" });

test("transient failures are retried with visible exponential backoff", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls < 3) return new Response("busy", { status: 503 });
    return new Response(null, { status: 204 });
  });
  const progress = [];
  const r = await deliverWakeWithRetry(opencode("http://127.0.0.1:1"), event, {
    baseDelayMs: 5,
    onProgress: (m) => progress.push(m),
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
  assert.deepEqual(progress, [
    "RETRYING (attempt 2/5 in 5ms): busy",
    "RETRYING (attempt 3/5 in 10ms): busy",
  ]);
});

test("a rejected request (4xx) is not retried", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("invalid messageID", { status: 400 }));
  const r = await deliverWakeWithRetry(opencode("http://127.0.0.1:1"), event, { baseDelayMs: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 1);
  assert.equal(r.status, 400);
});

test("gives up after the configured attempts and reports why", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  const r = await deliverWakeWithRetry(opencode("http://127.0.0.1:1"), event, {
    attempts: 3,
    baseDelayMs: 1,
    discover: async () => [],
  });
  assert.deepEqual({ ok: r.ok, attempts: r.attempts, detail: r.detail }, { ok: false, attempts: 3, detail: "fetch failed" });
});

test("a restarted OpenCode server is found on its new port and the target follows it", async (t) => {
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    if (url.startsWith("http://127.0.0.1:37865/")) throw new TypeError("fetch failed");
    // A second, unrelated OpenCode instance must not be adopted.
    if (url.startsWith("http://127.0.0.1:4114/")) return new Response("not found", { status: 404 });
    if (url === "http://127.0.0.1:43185/session/ses_x" && !options.method) return new Response("{}", { status: 200 });
    posts.push(url);
    return new Response(null, { status: 204 });
  });
  const target = opencode("http://127.0.0.1:37865");
  const progress = [];
  const moved = [];
  const r = await deliverWakeWithRetry(target, event, {
    baseDelayMs: 1,
    discover: async () => ["http://127.0.0.1:4114", "http://127.0.0.1:43185"],
    onProgress: (m) => progress.push(m),
    onRediscovered: (from, to) => moved.push([from, to]),
  });
  assert.equal(r.ok, true);
  assert.equal(r.rediscovered, "http://127.0.0.1:43185");
  assert.equal(target.url, "http://127.0.0.1:43185", "later deliveries go to the new port");
  assert.deepEqual(posts, ["http://127.0.0.1:43185/session/ses_x/prompt_async"]);
  assert.deepEqual(moved, [["http://127.0.0.1:37865", "http://127.0.0.1:43185"]]);
  assert.match(progress[0], /rediscovered OpenCode server: .*37865 -> .*43185/);
});

test("discoverOpenCodePorts finds the listening port of a process named opencode", { skip: process.platform !== "linux" && "port discovery currently requires Linux /proc" }, async (t) => {
  const child = spawn(
    process.execPath,
    ["-e", "require('http').createServer().listen(0,'127.0.0.1',function(){console.log(this.address().port)})", "opencode", "serve"],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  t.after(() => child.kill());
  const port = await new Promise((resolve) => child.stdout.once("data", (d) => resolve(Number(String(d).trim()))));
  assert.ok((await discoverOpenCodePorts()).includes(port));
});

test("wake targets persist across an event-bus restart, including a rediscovered URL", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-wake-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "wake-targets.json");

  // Stand-in for the OpenCode server after its restart.
  const received = [];
  const live = http.createServer((req, res) => {
    if (req.method === "GET") return res.writeHead(200).end("{}");
    received.push(req.url);
    res.writeHead(204).end();
  });
  await new Promise((r) => live.listen(0, "127.0.0.1", r));
  t.after(() => live.close());
  const liveUrl = `http://127.0.0.1:${live.address().port}`;

  const bus = new EventBus(0, "127.0.0.1", undefined, file, {
    baseDelayMs: 1,
    discover: async () => [liveUrl],
  });
  bus.registerWake("orchestrator", opencode("http://127.0.0.1:1")); // nothing listens on port 1
  await bus.deliver("orchestrator", bus.listWake()[0].target, { ...event, seq: 7, ts: "t" });
  assert.deepEqual(received, ["/session/ses_x/prompt_async"]);
  assert.match(bus.listWake()[0].last, /^ok 204 at t after 2 attempts, url rediscovered -> /);

  const reloaded = new EventBus(0, "127.0.0.1", undefined, file);
  assert.deepEqual(
    reloaded.listWake().map((w) => [w.id, w.target.url, w.target.sessionId]),
    [["orchestrator", liveUrl, "ses_x"]],
  );
  reloaded.unregisterWake("orchestrator");
  assert.deepEqual(new EventBus(0, "127.0.0.1", undefined, file).listWake(), []);
});
