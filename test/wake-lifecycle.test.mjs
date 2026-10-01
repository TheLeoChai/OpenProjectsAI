import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EventBus } from "../dist/events.js";

const SESSION = "ses_life";
const turnEnd = (n) => ({
  type: "turn_end",
  agent_id: "sol-defect-detector",
  turn_index: n,
  stop_reason: "end_turn",
  preview: "done",
});

/**
 * Stand-in for `opencode serve`: answers GET /session/:id for the one session it holds
 * (that probe is how a moved server is identified) and records prompt injections.
 */
async function fakeOpenCode(t) {
  const received = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET") {
      return req.url === `/session/${SESSION}`
        ? res.writeHead(200).end("{}")
        : res.writeHead(404).end("{}");
    }
    received.push(req.url);
    res.writeHead(204).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const close = () => new Promise((r) => server.close(r));
  t.after(close);
  return { received, close, url: `http://127.0.0.1:${server.address().port}` };
}

function stateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-lifecycle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "wake-targets.json");
}

async function startBus(t, file, opts) {
  const bus = new EventBus(0, "127.0.0.1", undefined, file, { baseDelayMs: 1, ...opts });
  await bus.start();
  t.after(() => bus.stop());
  return bus;
}

const until = async (predicate) => {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(predicate(), "timed out waiting for the wake to be delivered");
};

test("a registration survives a hub restart and follows OpenCode to its new port", async (t) => {
  const file = stateDir(t);
  const before = await fakeOpenCode(t);

  const first = await startBus(t, file, { discover: async () => [] });
  first.registerWake("default", {
    kind: "opencode",
    url: before.url,
    sessionId: SESSION,
    registeredAt: new Date().toISOString(),
  });
  await first.stop();

  // Both restart: the hub comes back, and OpenCode comes back on a different port.
  await before.close();
  const after = await fakeOpenCode(t);
  assert.notEqual(after.url, before.url);

  const second = await startBus(t, file, { discover: async () => [after.url] });
  assert.equal(second.listWake().length, 1, "restart must not clear targets");
  await second.recoverWake();
  assert.deepEqual(
    second.listWake().map((w) => [w.id, w.target.url, w.target.sessionId]),
    [["default", after.url, SESSION]],
    "the persisted target is reattached to the live OpenCode endpoint, same session",
  );

  second.publish(turnEnd(1));
  await until(() => after.received.length === 1);
  assert.deepEqual(after.received, [`/session/${SESSION}/prompt_async`], "woken once, in the same session");
  // The server has the request before the bus has recorded the response.
  await until(() => second.listWake()[0].last);
  assert.match(second.listWake()[0].last, /^ok 204 /);
  assert.equal(second.listWake()[0].queued, 0);
});

test("a delivery that fails is queued, diagnosable, and retried until it lands", async (t) => {
  const file = stateDir(t);
  const dead = "http://127.0.0.1:1"; // nothing listens here

  const first = await startBus(t, file, { attempts: 2, discover: async () => [] });
  first.registerWake("default", {
    kind: "opencode",
    url: dead,
    sessionId: SESSION,
    registeredAt: new Date().toISOString(),
  });
  await first.deliver("default", first.listWake()[0].target, { ...turnEnd(1), seq: 4, ts: "t" });

  const failed = first.listWake()[0];
  assert.match(failed.last, /^FAILED after 2 attempts: fetch failed, 1 queued for retry$/);
  assert.equal(failed.queued, 1, "a lost wake stays queued rather than being dropped");
  await first.stop();

  // The queue outlives the hub, so the turn is still delivered after a restart.
  const opencode = await fakeOpenCode(t);
  const second = await startBus(t, file, { discover: async () => [opencode.url] });
  await second.recoverWake();
  await until(() => opencode.received.length === 1);
  assert.deepEqual(opencode.received, [`/session/${SESSION}/prompt_async`]);
  assert.equal(second.listWake()[0].queued, 0, "a delivered wake leaves the queue");

  // And it is delivered once: a second flush has nothing left to send.
  await second.flushQueued();
  assert.equal(opencode.received.length, 1);
});

test("a published turn end is durable before the first delivery attempt, not after the last", async (t) => {
  const file = stateDir(t);
  const bus = await startBus(t, file, { attempts: 1, discover: async () => [] });
  bus.registerWake("default", {
    kind: "opencode",
    url: "http://127.0.0.1:1",
    sessionId: SESSION,
    registeredAt: new Date().toISOString(),
  });

  bus.publish(turnEnd(1)); // the hub could be restarted at any point from here on
  const queued = JSON.parse(fs.readFileSync(file, "utf8")).targets.default.pending;
  assert.equal(queued.length, 1, "queued on disk before the first attempt, so a restart cannot lose it");
  assert.equal(queued[0].event.agent_id, "sol-defect-detector");
  assert.equal(queued[0].owner, process.pid);
});

test("hubs sharing a state directory do not erase each other's registrations", async (t) => {
  const file = stateDir(t);
  const target = (url) => ({ kind: "webhook", url, registeredAt: new Date().toISOString() });

  const a = await startBus(t, file);
  const b = await startBus(t, file);

  a.registerWake("from-a", target("http://127.0.0.1:1/a"));
  b.registerWake("from-b", target("http://127.0.0.1:1/b"));

  assert.deepEqual(a.listWake().map((w) => w.id).sort(), ["from-a", "from-b"]);
  assert.deepEqual(b.listWake().map((w) => w.id).sort(), ["from-a", "from-b"]);

  assert.equal(b.unregisterWake("from-b"), true);
  assert.deepEqual(a.listWake().map((w) => w.id), ["from-a"], "only the target that was unregistered goes");
});

test("a wake-targets file from the previous format is loaded, not discarded", async (t) => {
  const file = stateDir(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      default: { kind: "opencode", url: "http://127.0.0.1:43185", sessionId: SESSION, registeredAt: "2026-09-24T00:00:00Z" },
    }),
  );

  const bus = await startBus(t, file, { discover: async () => [] });
  assert.deepEqual(
    bus.listWake().map((w) => [w.id, w.target.url, w.queued]),
    [["default", "http://127.0.0.1:43185", 0]],
  );
});

test("an unreadable wake-targets file is kept aside instead of being overwritten", async (t) => {
  const file = stateDir(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ this is not json");

  const bus = await startBus(t, file, { discover: async () => [] });
  assert.deepEqual(bus.listWake(), []);
  await until(() => fs.existsSync(`${file}.corrupt`));
  assert.equal(fs.readFileSync(`${file}.corrupt`, "utf8"), "{ this is not json");
});
