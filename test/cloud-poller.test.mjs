// The no-tunnel reply path for Claude cloud lanes (src/cloud/poller.ts). Claude's session API is replaced by a local
// HTTP server; the daemon is real (comms on), so a delivered turn is the same notice a hook or relay would cause.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { CloudPoller, cloudPollEnabled } from "../dist/cloud/poller.js";
import { lastAssistantText, parseSession, ShapeError } from "../dist/cloud/claude-sessions-api.js";

const TOKEN = "cloud-poller-daemon-token-123456";
const CLOUD = "session_01EXAMPLE";
// Anchored to the real clock, not a fixed instant: the daemon stamps a lane's `created_at` with the real time, and the
// poller counts a lane's quiet time from it (with the injected `now`). A fixed ENDED_AT put the fake clock behind the
// daemon's once the real time passed it, so a lane never looked idle and the idle-interval test failed from then on.
const ENDED_AT = Date.now() - 5_000;

/** Claude's session API, as seen for real (audit cloud-verify), with whatever `state` says right now. */
async function fakeApi(t) {
  const state = {
    session: completedSession(ENDED_AT),
    events: eventsWith("PONG"),
    raw: null, // a literal body for the session route, to send malformed JSON
    wrap: false, // the live API (3 Dec 2026, 21:21Z) wrapped the resource as {response_shape: {...}}
    unauthorizedOnce: false,
    hits: [],
    beforeEvents: null, // runs while the events list is being read (a lane stopped mid-pass)
  };
  const server = http.createServer(async (req, res) => {
    const auth = req.headers.authorization ?? "";
    state.hits.push({ url: req.url, auth, org: req.headers["x-organization-uuid"] ?? null });
    if (state.unauthorizedOnce && auth === "Bearer old-token") {
      res.writeHead(401).end('{"error":"expired"}');
      return;
    }
    if (req.url === `/v1/code/sessions/${CLOUD}`) {
      res.writeHead(200, { "content-type": "application/json" }).end(state.raw ?? JSON.stringify(state.wrap ? { response_shape: state.session } : state.session));
    } else if (req.url === `/v1/code/sessions/${CLOUD}/teleport-events`) {
      if (state.beforeEvents) await state.beforeEvents();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(state.events));
    } else {
      res.writeHead(404).end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { state, base: `http://127.0.0.1:${server.address().port}` };
}

function completedSession(endedAt, extra = {}) {
  return {
    worker_status: "idle",
    status_bucket: "completed",
    status: "active",
    external_metadata: { turn: { ended_at: endedAt } },
    post_turn_summary: { status_category: "completed", status_detail: "replied PONG as requested; no tools run", needs_action: "" },
    requires_action_details_list: [],
    last_event_at: new Date(endedAt).toISOString(),
    ...extra,
  };
}

/** The events list as seen live: each turn is a user event, assistant events, then a closing stop_hook_summary. */
function turnEvents(text, endedAt) {
  const iso = (ms) => new Date(ms).toISOString();
  return [
    { created_at: iso(endedAt - 3000), payload: { type: "user", message: { role: "user", content: "Reply with " + text } } },
    { created_at: iso(endedAt - 1500), payload: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } } },
    { created_at: iso(endedAt - 60), payload: { type: "system", subtype: "stop_hook_summary" } },
  ];
}

function eventsWith(text, endedAt = ENDED_AT) {
  return { data: turnEvents(text, endedAt) };
}

async function setup(t, { token = "good-token" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-poller-"));
  const acct = path.join(dir, ".claude-example");
  fs.mkdirSync(acct);
  const writeToken = (tok) => fs.writeFileSync(path.join(acct, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: tok } }));
  writeToken(token);
  fs.writeFileSync(path.join(acct, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-1" } }));
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir });
  await d.start();
  const c = new SessionClient(d.address, TOKEN);
  const api = await fakeApi(t);
  const warnings = [];
  let now = ENDED_AT + 5_000;
  const poller = new CloudPoller({ client: c, accountDirs: () => ({ example: acct }), baseUrl: api.base, now: () => now, warn: (m) => warnings.push(m) });
  t.after(async () => {
    await poller.stop();
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await c.registerSession({ session_id: "parent", cli_type: "claude", provider: "claude", name: "parent", status: "idle" });
  await c.registerSession({
    session_id: "cloud-lane1",
    parent_session_id: "parent",
    cli_type: "claude",
    provider: "claude",
    account: "example",
    name: "claude-cloud-lane1",
    status: "cloud",
    provider_session_id: CLOUD,
    channel_type: "mcp_poll",
    channel_endpoint: { cloud: true, provider: "claude", project: "github.com/x/y", branch: "b", lane_key_sha256: "abc", cloud_session_id: CLOUD },
  });
  await c.subscribe({ subscriber: "parent", session: "cloud-lane1", events: ["turn_end", "completed", "waiting_input", "failed"], ttl_s: 600 });
  const notices = () =>
    d.db.db
      .prepare("SELECT * FROM messages WHERE to_session_id = 'parent' AND from_session_id = 'agent-hub' ORDER BY created_at")
      .all()
      .map((m) => ({ notice: JSON.parse(m.metadata ?? "{}").notice ?? null, body: m.body }));
  const advance = (ms) => (now += ms);
  return { d, c, api, poller, warnings, notices, advance, clock: () => now, writeToken, acct, lane: () => c.getSession("cloud-lane1") };
}

test("a completed turn reaches the parent once as the turn_end notice (what `done` watches) with the reply, and the lane stays cloud", async (t) => {
  const s = await setup(t);
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 1, JSON.stringify(n));
  assert.equal(n[0].notice, "turn_end");
  assert.match(n[0].body, /finished a turn/);
  assert.match(n[0].body, /Last message:\nPONG/);
  const lane = await s.lane();
  assert.equal(lane.status, "cloud", "a Claude cloud session takes more turns; the lane is not ended");
  assert.equal(lane.channel_endpoint.last_turn_ended_at, ENDED_AT);
  assert.equal(lane.channel_endpoint.lane_key_sha256, "abc", "the rest of the endpoint is kept");
  assert.equal(s.api.state.hits[0].auth, "Bearer good-token");
  assert.equal(s.api.state.hits[0].org, "org-1");
  assert.deepEqual(s.warnings, []);

  // Same turn on the next passes: not delivered again.
  s.advance(20_000);
  await s.poller.tick();
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1, "a turn already delivered is not delivered twice");
  assert.equal(s.api.state.hits.filter((h) => h.url.endsWith("/teleport-events")).length, 1, "and its events are not fetched again");

  // A follow-up turn ends: delivered once, with its own reply.
  s.api.state.session = completedSession(ENDED_AT + 60_000);
  s.api.state.events = { data: [...turnEvents("PONG", ENDED_AT), ...turnEvents("PONG 2", ENDED_AT + 60_000)] };
  s.advance(20_000);
  await s.poller.tick();
  s.advance(20_000);
  await s.poller.tick();
  const after = s.notices();
  assert.equal(after.length, 2);
  assert.match(after[1].body, /PONG 2/);
});

test("a turn with needs_action is a plain turn_end; a turn still running is not delivered yet", async (t) => {
  const s = await setup(t);
  s.api.state.session = completedSession(ENDED_AT, { worker_status: "running" });
  await s.poller.tick();
  assert.equal(s.notices().length, 0, "the worker is not idle: the turn is not over");
  s.api.state.session = completedSession(ENDED_AT, { post_turn_summary: { status_category: "completed", status_detail: "x", needs_action: "review the diff" } });
  s.advance(20_000);
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 1);
  assert.equal(n[0].notice, "turn_end");
});

test("a turn that asks for input is waiting_input, and the lane stays cloud", async (t) => {
  const s = await setup(t);
  s.api.state.session = completedSession(ENDED_AT, { requires_action_details_list: [{ kind: "permission" }] });
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 1);
  assert.equal(n[0].notice, "waiting_input");
  assert.match(n[0].body, /waiting for input/);
  assert.equal((await s.lane()).status, "cloud");
});

test("a failed bucket is failed and ends the lane, which is then not polled; an unknown bucket is one warning and a finished turn", async (t) => {
  const s = await setup(t);
  s.api.state.session = completedSession(ENDED_AT, { status_bucket: "weird_new_value" });
  await s.poller.tick();
  assert.equal(s.notices()[0].notice, "turn_end");
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /unknown turn status "weird_new_value"/);

  s.api.state.session = completedSession(ENDED_AT + 1000, { status_bucket: "failed", post_turn_summary: { status_category: "failed", status_detail: "tool crashed", needs_action: "" } });
  s.advance(20_000);
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 2);
  assert.equal(n[1].notice, "failed");
  assert.match(n[1].body, /failed: tool crashed/);
  const lane = await s.lane();
  assert.equal(lane.status, "cloud_failed");

  const hits = s.api.state.hits.length;
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, hits, "an ended lane is not polled");
});

test("a 401 re-reads the credentials file once and retries with the refreshed token; the token is never in a warning", async (t) => {
  const s = await setup(t, { token: "old-token" });
  s.api.state.unauthorizedOnce = true;
  // The CLI refreshed the token on disk after the poller first read it: simulate by swapping the file on the first 401.
  const origFetch = globalThis.fetch;
  let swapped = false;
  const poller = new CloudPoller({
    client: s.c,
    accountDirs: () => ({ example: s.acct }),
    baseUrl: s.api.base,
    now: () => ENDED_AT + 5000,
    warn: (m) => s.warnings.push(m),
    fetch: async (url, init) => {
      const r = await origFetch(url, init);
      if (r.status === 401 && !swapped) {
        swapped = true;
        s.writeToken("new-token");
      }
      return r;
    },
  });
  await poller.tick();
  const auths = s.api.state.hits.map((h) => h.auth);
  assert.deepEqual(auths.slice(0, 2), ["Bearer old-token", "Bearer new-token"]);
  assert.equal(s.notices().length, 1, "delivered after the retry");
  assert.deepEqual(s.warnings, []);

  // Still refused after the re-read: one warning, a note on the lane, no token in either.
  s.writeToken("old-token");
  s.api.state.session = completedSession(ENDED_AT + 9000);
  const p2 = new CloudPoller({ client: s.c, accountDirs: () => ({ example: s.acct }), baseUrl: s.api.base, warn: (m) => s.warnings.push(m) });
  await p2.tick();
  await p2.tick();
  assert.equal(s.warnings.length, 1, s.warnings.join("\n"));
  assert.match(s.warnings[0], /reply path unavailable: .*401/);
  assert.doesNotMatch(s.warnings[0], /old-token|new-token/);
  const lane = await s.lane();
  assert.match(lane.channel_endpoint.reply_path_note, /reply path unavailable/);
  assert.doesNotMatch(JSON.stringify(lane), /old-token|new-token/);
});

test("an ended or stopped lane is not polled", async (t) => {
  const s = await setup(t);
  await s.c.updateSession("cloud-lane1", { status: "cloud_finished" });
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, 0);
  await s.c.registerSession({ session_id: "cloud-lane2", cli_type: "claude", provider: "claude", account: "example", status: "stopped", provider_session_id: CLOUD, channel_endpoint: { cloud: true, cloud_session_id: CLOUD } });
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, 0);
  assert.equal(s.notices().length, 0);
});

test("a lane stopped while the API is being read gets no notice and stays stopped", async (t) => {
  const s = await setup(t);
  s.api.state.beforeEvents = () => s.c.updateSession("cloud-lane1", { status: "stopped" });
  await s.poller.tick();
  assert.ok(s.api.state.hits.some((h) => h.url.endsWith("/teleport-events")), "the pass got as far as the events list");
  assert.equal(s.notices().length, 0);
  assert.equal((await s.lane()).status, "stopped");
  s.api.state.beforeEvents = null;
  s.advance(60_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  assert.equal((await s.lane()).status, "stopped");
});

test("malformed JSON or an unexpected shape is one warning and a 'reply path unavailable' note, never a crash", async (t) => {
  const s = await setup(t);
  s.api.state.raw = "<html>not json";
  await s.poller.tick();
  s.advance(70_000);
  await s.poller.tick();
  assert.equal(s.warnings.length, 1, s.warnings.join("\n"));
  assert.match(s.warnings[0], /reply path unavailable: .*not JSON/);
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /reply path unavailable/);
  assert.equal(s.notices().length, 0);

  s.api.state.raw = JSON.stringify({ something: "else" });
  s.advance(70_000);
  await s.poller.tick();
  assert.equal(s.warnings.length, 2);
  assert.match(s.warnings[1], /no worker_status/);

  // The API comes back: the turn is delivered and the note is cleared.
  s.api.state.raw = null;
  s.advance(70_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1);
  assert.equal((await s.lane()).channel_endpoint.reply_path_note, undefined);
});

test("a lane idle for more than an hour is read every 60 s, not every 15 s", async (t) => {
  const s = await setup(t);
  // The poller measures quiet time from the lane's created_at, which the daemon stamps with the real clock.
  assert.ok(Date.parse((await s.lane()).created_at) <= s.clock() + 60_000, "the fake clock is not behind the daemon's");
  s.advance(2 * 3_600_000);
  await s.poller.tick();
  const hits = s.api.state.hits.length;
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, hits, "not read again 20 s later");
  s.advance(45_000);
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, hits + 1, "read again after 60 s");
});

test("the switch: off without remote access, off without comms, off with AGENT_HUB_CLOUD_POLL=0", () => {
  assert.equal(cloudPollEnabled(true, true, {}), true);
  assert.equal(cloudPollEnabled(false, true, {}), false);
  assert.equal(cloudPollEnabled(true, false, {}), false);
  assert.equal(cloudPollEnabled(true, true, { AGENT_HUB_CLOUD_POLL: "0" }), false);
  assert.equal(cloudPollEnabled(true, true, { AGENT_HUB_PUBLIC_URL: "https://hub.example" }), true, "it also runs with a tunnel");
});

test("the API module: the real shape parses; the reply is the last assistant text; a missing list is a ShapeError", () => {
  const st = parseSession(completedSession(ENDED_AT));
  assert.equal(st.turnEndedAt, ENDED_AT);
  assert.equal(st.idle, true);
  assert.equal(st.outcome, "completed");
  assert.equal(parseSession(completedSession(ENDED_AT, { status: "archived" })).ended, true);
  assert.equal(lastAssistantText(eventsWith("PONG")), "PONG");
  assert.equal(lastAssistantText({ data: [] }), null);
  assert.throws(() => lastAssistantText({}), ShapeError);
  assert.throws(() => parseSession([]), ShapeError);
});

// Live run 1 of this PR: the real API answered {"response_shape": {...}}, which the first version read as "no
// worker_status" and marked the lane "reply path unavailable" instead of delivering PONG.
test("the session resource wrapped in response_shape (as the live API sent it) is read the same", async (t) => {
  const s = await setup(t);
  s.api.state.wrap = true;
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 1, s.warnings.join(" | "));
  assert.match(n[0].body, /PONG/);
  assert.deepEqual(s.warnings, []);
});

// Live run 2 of this PR: two messages pushed 4 s apart made two turns that both ended inside one 15 s interval, and
// the first version delivered only the latest (PONG3), never PONG.
test("two turns that end inside one poll interval are two notices, oldest first, each with its own reply, once", async (t) => {
  const s = await setup(t);
  await s.poller.tick(); // PONG at ENDED_AT
  assert.equal(s.notices().length, 1);
  const t2 = ENDED_AT + 140_000;
  const t3 = ENDED_AT + 144_000;
  s.api.state.session = completedSession(t3);
  s.api.state.events = { data: [...turnEvents("PONG", ENDED_AT), ...turnEvents("PONG2", t2), ...turnEvents("PONG3", t3)] };
  s.advance(150_000);
  await s.poller.tick();
  s.advance(20_000);
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 3, n.map((x) => x.body).join(" | "));
  assert.match(n[1].body, /PONG2$/);
  assert.match(n[2].body, /PONG3$/);
  assert.equal((await s.lane()).channel_endpoint.last_turn_ended_at, t3);
});

// Live run 3 of this PR: a lane read during a pass was scheduled from the end of that read, so the next pass (15 s
// after the start of this one) found it a few hundred ms early and skipped it: a reply took 26 s, not at most ~15 s.
test("a lane's next read counts from the start of the pass, so a slow read does not cost a whole extra interval", async (t) => {
  const s = await setup(t);
  let now = ENDED_AT + 5000;
  const origFetch = globalThis.fetch;
  const reads = [];
  const poller = new CloudPoller({
    client: s.c,
    accountDirs: () => ({ example: s.acct }),
    baseUrl: s.api.base,
    now: () => now,
    warn: (m) => s.warnings.push(m),
    fetch: async (url, init) => {
      reads.push(now);
      now += 400; // each API call takes 400 ms
      return origFetch(url, init);
    },
  });
  const start = now;
  await poller.tick();
  now = start + 15_000; // the interval timer fires 15 s after the previous pass started
  await poller.tick();
  assert.ok(reads.some((r) => r >= start + 15_000), "read again on the very next pass");
});
