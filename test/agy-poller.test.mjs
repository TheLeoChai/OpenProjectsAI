// The cloud reply poller for Antigravity lanes (src/cloud/poller.ts, src/cloud/agy-remote-api.ts). agy's remote-agent
// API is replaced by a local HTTP server; the daemon is real (comms on), so a delivered reply is the same notice a hook
// or relay would cause. No real token is ever read here: the token source is a test double.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { CloudPoller, agyPollerActive, defaultAgyUserAgents } from "../dist/cloud/poller.js";
import { agyLaneMatches, agyTurnsSince, agyUserAgent, agyUserAgentProvider, parseAgyConversation, parseAgyList, readAgyToken, ShapeError } from "../dist/cloud/agy-remote-api.js";

const TOKEN = "agy-poller-daemon-token-1234567";
const AGENT = "ab12cd34";
const LANE = `cloud-${AGENT}`;
const LOCAL_ID = "9cfd33ff-0000-4000-8000-000000000001";
const REMOTE = "eeeeeeee-1111-4222-8333-ffffffffffff";
const OTHER = "11111111-2222-4333-8444-555555555555";
const OLD = "99999999-2222-4333-8444-555555555555";
const T0 = Date.now() - 5_000;
const iso = (ms) => new Date(ms).toISOString().replace("Z", "123456Z"); // nanoseconds, as the live API writes them

const userStep = (text, at) => ({ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", metadata: { createdAt: iso(at) }, userInput: { userResponse: text, items: [{ text }] } });
const replyStep = (text, at, status = "CORTEX_STEP_STATUS_DONE") => ({
  type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE",
  status,
  metadata: { createdAt: iso(at - 900), completedAt: iso(at) },
  plannerResponse: { response: text, stopReason: "STOP_REASON_STOP_PATTERN" },
});
const prompt = (agent) => `[agent-hub] lane=${agent} provider=antigravity account=main\n\nTask:\nReply with the single word PONG and nothing else.`;

/** A getConversation body as seen live (audit agy-pull, get-55ff.json), trimmed to the fields the hub reads. */
function conversation(id, steps, { status = "CASCADE_RUN_STATUS_IDLE", fullyIdle = true, lastStepError = {}, nextPageToken } = {}) {
  return {
    conversationId: id,
    update: {
      conversationId: id,
      status,
      executorLoopStatus: status,
      ...(fullyIdle === undefined ? {} : { fullyIdle }),
      mainTrajectoryUpdate: { stepsUpdate: { indices: steps.map((_, i) => i), steps, totalLength: steps.length }, lastStepError, lastStepType: steps.at(-1)?.type },
    },
    resumeToken: "r",
    ...(nextPageToken ? { nextPageToken } : {}),
  };
}

async function fakeApi(t) {
  const state = {
    convs: {
      [REMOTE]: { created: T0, pages: { "": conversation(REMOTE, [userStep(prompt(AGENT), T0 + 100), replyStep("PONG", T0 + 4000)]) } },
      [OTHER]: { created: T0 + 1000, pages: { "": conversation(OTHER, [userStep(prompt("ffffffff"), T0 + 1100), replyStep("other", T0 + 2000)]) } },
      [OLD]: { created: T0 - 3_600_000, pages: { "": conversation(OLD, [userStep(prompt(AGENT), T0 - 3_600_000)]) } },
    },
    raw: null,
    goodToken: "good-token",
    uaGate: "antigravity/cli/",
    hits: [],
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    state.hits.push({ path: u.pathname, id: u.searchParams.get("conversationId"), auth: req.headers.authorization ?? "", ua: req.headers["user-agent"] ?? "" });
    if (!String(req.headers["user-agent"]).startsWith(state.uaGate)) return res.writeHead(403).end('{"error":{"code":403}}');
    if (req.headers.authorization !== `Bearer ${state.goodToken}`) return res.writeHead(401).end('{"error":{"code":401}}');
    if (u.pathname === "/v1alpha/remote:listConversations") {
      const list = Object.entries(state.convs)
        .sort((a, b) => b[1].created - a[1].created)
        .map(([id, c]) => ({ trajectoryId: `v1/default/jetski_remote_agents_3p_devbox/${id}`, status: "CASCADE_RUN_STATUS_IDLE", createdTime: new Date(c.created).toISOString() }));
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ conversations: list }));
    }
    if (u.pathname === "/v1alpha/remote:getConversation") {
      const c = state.convs[u.searchParams.get("conversationId")];
      if (!c) return res.writeHead(404).end('{"error":{"code":404}}');
      if (state.raw !== null && u.searchParams.get("conversationId") === REMOTE) return res.writeHead(200, { "content-type": "application/json" }).end(state.raw);
      const page = c.pages[u.searchParams.get("pageToken") ?? ""];
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(page));
    }
    res.writeHead(404).end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { state, base: `http://127.0.0.1:${server.address().port}`, gets: (id) => state.hits.filter((h) => h.id === id).length, lists: () => state.hits.filter((h) => h.path.endsWith("listConversations")).length };
}

async function setup(t, { laneStatus = "cloud", endpoint = {}, token = "good-token", tokenSource, version = async () => "1.5.23" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-poller-"));
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir });
  await d.start();
  const c = new SessionClient(d.address, TOKEN);
  const api = await fakeApi(t);
  const warnings = [];
  let now = Date.now();
  const tok = { value: token, refreshes: 0 };
  const agy = {
    baseUrl: api.base,
    readToken: tokenSource ?? (async () => ({ ok: true, token: { accessToken: tok.value, expiresAt: null, authMethod: "consumer" } })),
    refresh: async () => {
      tok.refreshes++;
      tok.value = "good-token";
    },
    version,
  };
  const make = () => new CloudPoller({ client: c, accountDirs: () => ({}), now: () => now, warn: (m) => warnings.push(m), agy, labs: true });
  const poller = make();
  t.after(async () => {
    await poller.stop();
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await c.registerSession({ session_id: "parent", cli_type: "claude", provider: "claude", name: "parent", status: "idle" });
  await c.registerSession({
    session_id: LANE,
    parent_session_id: "parent",
    cli_type: "antigravity",
    provider: "antigravity",
    account: "main",
    agent_id: AGENT,
    name: `antigravity-cloud-${AGENT}`,
    status: laneStatus,
    provider_session_id: LOCAL_ID,
    channel_type: "mcp_poll",
    channel_endpoint: { cloud: true, provider: "antigravity", project: "github.com/x/y", branch: "b", lane_key_sha256: "abc", cloud_session_id: LOCAL_ID, ...endpoint },
  });
  await c.subscribe({ subscriber: "parent", session: LANE, events: ["turn_end", "completed", "waiting_input", "failed"], ttl_s: 600 });
  const notices = () =>
    d.db.db
      .prepare("SELECT * FROM messages WHERE to_session_id = 'parent' AND from_session_id = 'agent-hub' ORDER BY created_at")
      .all()
      .map((m) => ({ notice: JSON.parse(m.metadata ?? "{}").notice ?? null, body: m.body }));
  return { d, c, api, poller, make, warnings, notices, tok, advance: (ms) => (now += ms), lane: () => c.getSession(LANE) };
}

test("agy: an idle conversation with a reply reaches the parent once as turn_end carrying the reply; the lane stays cloud", async (t) => {
  const s = await setup(t);
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 1, JSON.stringify(n));
  assert.equal(n[0].notice, "turn_end");
  assert.match(n[0].body, /Last message:\nPONG/);
  const lane = await s.lane();
  assert.equal(lane.status, "cloud");
  assert.equal(lane.channel_endpoint.remote_conversation_id, REMOTE);
  assert.equal(lane.channel_endpoint.last_turn_ended_at, Date.parse(new Date(T0 + 4000).toISOString()));
  assert.equal(lane.channel_endpoint.cloud_session_id, LOCAL_ID, "the rest of the endpoint is kept");
  assert.match(s.api.state.hits[0].ua, /^antigravity\/cli\/1\.5\.23 \(aidev_client; os_type=\w+; arch=\w+; auth_method=consumer\)$/);
  assert.equal(s.api.state.hits[0].auth, "Bearer good-token");
  // The next pass reads it again and sends nothing new.
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1);
  assert.deepEqual(s.warnings, []);
});

test("agy: a running conversation is not delivered until it is idle (status IDLE and fullyIdle)", async (t) => {
  const s = await setup(t);
  const steps = s.api.state.convs[REMOTE].pages[""].update.mainTrajectoryUpdate.stepsUpdate.steps;
  s.api.state.convs[REMOTE].pages[""] = conversation(REMOTE, steps, { status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false });
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  s.api.state.convs[REMOTE].pages[""] = conversation(REMOTE, steps, { status: "CASCADE_RUN_STATUS_IDLE", fullyIdle: false });
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 0, "IDLE without fullyIdle is not a turn end");
  s.api.state.convs[REMOTE].pages[""] = conversation(REMOTE, steps);
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1);
});

test("agy: two replies inside one interval are two notices, oldest first, even when the step pages come newest first", async (t) => {
  const s = await setup(t);
  // Page one holds the second turn and points at page two, which holds the first: page order is UNVERIFIED.
  s.api.state.convs[REMOTE].pages = {
    "": conversation(REMOTE, [userStep("again", T0 + 5000), replyStep("SECOND", T0 + 6000)], { nextPageToken: "p2" }),
    p2: conversation(REMOTE, [userStep(prompt(AGENT), T0 + 100), replyStep("FIRST", T0 + 4000)]),
  };
  // The lane is already found, so only this conversation is read.
  await s.c.updateSession(LANE, { channel_endpoint: { ...(await s.lane()).channel_endpoint, remote_conversation_id: REMOTE } });
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 2, JSON.stringify(n));
  assert.match(n[0].body, /FIRST/);
  assert.match(n[1].body, /SECOND/);
  assert.ok(n.every((x) => x.notice === "turn_end"));
  assert.equal((await s.lane()).channel_endpoint.last_turn_ended_at, Date.parse(new Date(T0 + 6000).toISOString()));
  assert.equal(s.api.lists(), 0);
});

test("agy: the backend id is the listed conversation whose first prompt carries [agent-hub] lane=<id>; older ones are not read", async (t) => {
  const s = await setup(t);
  await s.poller.tick();
  assert.equal((await s.lane()).channel_endpoint.remote_conversation_id, REMOTE);
  assert.equal(s.api.gets(OTHER), 1, "the newer conversation of another lane was read once and passed over");
  assert.equal(s.api.gets(OLD), 0, "a conversation created before the lane is never read");
  assert.equal(s.api.lists(), 1);
  // Found once: later passes read only the lane's own conversation.
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.api.lists(), 1);
  assert.equal(s.api.gets(OTHER), 1);
});

test("agy: a lane whose conversation is not listed yet is looked for again, with no notice and no note", async (t) => {
  const s = await setup(t);
  const mine = s.api.state.convs[REMOTE];
  delete s.api.state.convs[REMOTE];
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  assert.equal((await s.lane()).channel_endpoint.reply_path_note, undefined);
  s.api.state.convs[REMOTE] = mine;
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1);
  assert.equal(s.api.gets(OTHER), 1, "a conversation found not to be the lane's is not read again");
});

test("agy: a conversation read before its first prompt is stored is read again, not skipped for good", async (t) => {
  const s = await setup(t);
  const full = s.api.state.convs[REMOTE].pages[""];
  s.api.state.convs[REMOTE].pages[""] = conversation(REMOTE, [], { status: "CASCADE_RUN_STATUS_RUNNING", fullyIdle: false });
  await s.poller.tick();
  assert.equal((await s.lane()).channel_endpoint.remote_conversation_id, undefined);
  s.api.state.convs[REMOTE].pages[""] = full;
  s.advance(20_000);
  await s.poller.tick();
  assert.equal((await s.lane()).channel_endpoint.remote_conversation_id, REMOTE);
  assert.equal(s.notices().length, 1);
});

test("agy: more step pages than the cap is one warning and a note, never a silent partial read", async (t) => {
  const s = await setup(t, { endpoint: { remote_conversation_id: REMOTE } });
  const pages = {};
  for (let i = 0; i < 12; i++) pages[i ? `p${i}` : ""] = conversation(REMOTE, [replyStep(`R${i}`, T0 + 1000 * (i + 1))], { nextPageToken: `p${i + 1}` });
  s.api.state.convs[REMOTE].pages = pages;
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /more than 10 pages/);
  const ep = (await s.lane()).channel_endpoint;
  assert.match(ep.reply_path_note, /reply path unavailable/);
  assert.equal(ep.remote_conversation_id, REMOTE, "the note does not drop the saved id");
});

test("agy: a failed read in the pass that found the id keeps the id on the lane", async (t) => {
  const s = await setup(t);
  // The search's read of the lane's conversation is served normally; the next read of it (agyPages) is not JSON.
  let reads = 0;
  const server = s.api;
  const realHits = server.state.hits;
  const push = realHits.push.bind(realHits);
  realHits.push = (h) => {
    if (h.id === REMOTE && ++reads === 2) server.state.raw = "not json";
    return push(h);
  };
  await s.poller.tick();
  const ep = (await s.lane()).channel_endpoint;
  assert.equal(ep.remote_conversation_id, REMOTE);
  assert.match(ep.reply_path_note, /is not JSON/);
  assert.equal(s.notices().length, 0);
});

test("agy: a wait or error from an earlier turn does not label a later good reply", async (t) => {
  const s = await setup(t, { endpoint: { remote_conversation_id: REMOTE } });
  s.api.state.convs[REMOTE].pages[""] = conversation(
    REMOTE,
    [
      userStep(prompt(AGENT), T0 + 100),
      { ...replyStep("needs approval", T0 + 1000), status: "CORTEX_STEP_STATUS_WAITING" },
      replyStep("first", T0 + 1500, "CORTEX_STEP_STATUS_ERROR"),
      userStep("go on", T0 + 2000),
      replyStep("PONG", T0 + 3000),
    ],
    { lastStepError: { message: "old error" } },
  );
  await s.c.updateSession(LANE, { channel_endpoint: { ...(await s.lane()).channel_endpoint, last_turn_ended_at: T0 + 1600 } });
  await s.poller.tick();
  const n = s.notices();
  assert.equal(n.length, 1, JSON.stringify(n));
  assert.equal(n[0].notice, "turn_end");
  assert.match(n[0].body, /PONG/);
  assert.equal((await s.lane()).status, "cloud");
});

test("agy: a token that cannot be read again after the refresh says why", async (t) => {
  let calls = 0;
  const s = await setup(t, { token: "old-token", tokenSource: async () => (++calls === 1 ? { ok: true, token: { accessToken: "old-token", expiresAt: null, authMethod: null } } : { ok: false, why: "no credential gemini:antigravity" }) });
  await s.poller.tick();
  assert.equal(s.tok.refreshes, 1);
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /could not be read again after agy usage: no credential gemini:antigravity/);
});

test("agy: a 401 runs the refresh (agy usage) once, re-reads the token and retries", async (t) => {
  const s = await setup(t, { token: "old-token" });
  await s.poller.tick();
  assert.equal(s.tok.refreshes, 1);
  assert.equal(s.notices().length, 1);
  assert.deepEqual(s.warnings, []);
});

test("agy: a token still refused after the refresh is one warning and a note, never a crash", async (t) => {
  const s = await setup(t, { token: "old-token" });
  s.api.state.goodToken = "never";
  await s.poller.tick();
  assert.equal(s.tok.refreshes, 1);
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /refused \(401\) even after `agy usage`/);
  assert.doesNotMatch(s.warnings[0], /good-token|old-token/, "the token is never in a message");
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /reply path unavailable/);
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.warnings.length, 1, "the same reason is not warned twice");
});

test("agy: a 403 after agy is upgraded past the version gate builds the User-Agent again, retries once and delivers the reply once (audit 13 F1)", async (t) => {
  // The API wants antigravity/cli/1.6; agy --version answers 1.5.23 first, then 1.6.0 (upgraded while the hub runs).
  let versions = 0;
  const s = await setup(t, { version: async () => (++versions === 1 ? "1.5.23" : "1.6.0") });
  s.api.state.uaGate = "antigravity/cli/1.6";
  await s.poller.tick();
  assert.equal(versions, 2, "agy --version is read again once, on the 403");
  const n = s.notices();
  assert.equal(n.length, 1, JSON.stringify(n));
  assert.equal(n[0].notice, "turn_end");
  assert.match(n[0].body, /Last message:\nPONG/);
  assert.deepEqual(s.warnings, []);
  assert.equal((await s.lane()).channel_endpoint.reply_path_note, undefined);
  assert.equal(s.api.state.hits.filter((h) => h.ua.startsWith("antigravity/cli/1.5.23")).length, 1, "the old User-Agent is refused once, then not sent again");
  s.advance(20_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1, "not delivered twice");
  assert.equal(versions, 2, "the new User-Agent is kept");
});

test("agy: a 403 the rebuilt User-Agent does not fix is one warning and a note; once agy is upgraded the retry works and the note is cleared", async (t) => {
  let version = "1.5.23";
  let reads = 0;
  // Nothing new to deliver, so only the retry can clear the note.
  const s = await setup(t, { endpoint: { remote_conversation_id: REMOTE, last_turn_ended_at: Date.parse(new Date(T0 + 4000).toISOString()) }, version: async () => (reads++, version) });
  s.api.state.uaGate = "antigravity/cli/1.6";
  await s.poller.tick();
  assert.equal(reads, 2, "read once, then again on the 403; the same version is not retried");
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /HTTP 403 .*User-Agent or version gate/);
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /reply path unavailable: HTTP 403/);
  version = "1.6.0";
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  const lane = await s.lane();
  assert.equal(lane.channel_endpoint.reply_path_note, undefined, "the note is cleared when the retry works");
  assert.equal(lane.channel_endpoint.remote_conversation_id, REMOTE, "the rest of the endpoint is kept");
  assert.equal(s.warnings.length, 1);
  // A later 403 that cannot be fixed is reported again.
  s.api.state.uaGate = "antigravity/cli/9.9";
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.warnings.length, 2);
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /HTTP 403/);
});

test("agy: when one lane's 403 retry rebuilds the User-Agent, every lane noted for the 403 gets its note cleared and is warned again later", async (t) => {
  let version = "1.5.23";
  const s = await setup(t, { endpoint: { remote_conversation_id: REMOTE, last_turn_ended_at: Date.parse(new Date(T0 + 4000).toISOString()) }, version: async () => version });
  const LANE2 = "cloud-ffffffff";
  await s.c.registerSession({
    session_id: LANE2,
    parent_session_id: "parent",
    cli_type: "antigravity",
    provider: "antigravity",
    account: "main",
    agent_id: "ffffffff",
    name: "antigravity-cloud-ffffffff",
    status: "cloud",
    provider_session_id: "9cfd33ff-0000-4000-8000-000000000002",
    channel_type: "mcp_poll",
    channel_endpoint: { cloud: true, provider: "antigravity", cloud_session_id: "9cfd33ff-0000-4000-8000-000000000002", remote_conversation_id: OTHER, last_turn_ended_at: Date.parse(new Date(T0 + 2000).toISOString()) },
  });
  s.api.state.uaGate = "antigravity/cli/1.6";
  await s.poller.tick();
  assert.equal(s.warnings.length, 2, JSON.stringify(s.warnings));
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /HTTP 403/);
  assert.match((await s.c.getSession(LANE2)).channel_endpoint.reply_path_note, /HTTP 403/);
  version = "1.6.0";
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  assert.equal((await s.lane()).channel_endpoint.reply_path_note, undefined);
  assert.equal((await s.c.getSession(LANE2)).channel_endpoint.reply_path_note, undefined, "the lane read with the already rebuilt User-Agent is cleared too");
  s.api.state.uaGate = "antigravity/cli/9.9";
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.warnings.length, 4, "both lanes are warned again");
});

test("agy: an agy upgrade and an expired token together (403, then 401 with the new User-Agent) refresh and rebuild once each and deliver once", async (t) => {
  let versions = 0;
  const s = await setup(t, { token: "old-token", version: async () => (++versions === 1 ? "1.5.23" : "1.6.0") });
  s.api.state.uaGate = "antigravity/cli/1.6";
  await s.poller.tick();
  assert.equal(s.tok.refreshes, 1);
  assert.equal(versions, 2);
  assert.equal(s.notices().length, 1);
  assert.deepEqual(s.warnings, []);
});

test("agy: a 403 note is cleared once the list is read again, even before the lane's conversation exists", async (t) => {
  let version = "1.5.23";
  const s = await setup(t, { version: async () => version });
  delete s.api.state.convs[REMOTE];
  delete s.api.state.convs[OLD];
  s.api.state.uaGate = "antigravity/cli/1.6";
  await s.poller.tick();
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /HTTP 403/);
  version = "1.6.0";
  s.advance(120_000);
  await s.poller.tick();
  assert.equal((await s.lane()).channel_endpoint.reply_path_note, undefined);
  assert.equal(s.warnings.length, 1);
});

test("agyUserAgentProvider: one instance per process for the real agy --version; a rebuild never joins a read that started before the 403", async () => {
  assert.equal(defaultAgyUserAgents(), defaultAgyUserAgents(), "the poller and every sender share one provider");
  let release;
  let calls = 0;
  const p = agyUserAgentProvider(() => (++calls === 1 ? new Promise((r) => (release = r)) : Promise.resolve("1.6.0")));
  const first = p.get("consumer"); // starts reading before the upgrade
  const stuck = new Promise((_, reject) => setTimeout(() => reject(new Error("the rebuild waited on the read that started before the 403")), 2000).unref());
  const rebuilt = await Promise.race([p.rebuild("antigravity/cli/1.5.23 (x)", "consumer"), stuck]);
  assert.match(rebuilt, /^antigravity\/cli\/1\.6\.0 /, "its own read, not the older one in flight");
  release("1.5.23");
  assert.match(await first, /^antigravity\/cli\/1\.6\.0 /, "the older read does not overwrite the rebuilt version");
  assert.match(await p.get("consumer"), /^antigravity\/cli\/1\.6\.0 /);
  assert.equal(calls, 2);
});

test("agy: malformed JSON or an unknown shape is one warning and a reply_path_note; the lane is not delivered", async (t) => {
  const s = await setup(t, { endpoint: { remote_conversation_id: REMOTE } });
  s.api.state.raw = "<html>not json";
  await s.poller.tick();
  assert.equal(s.notices().length, 0);
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /is not JSON/);
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /reply path unavailable/);
  s.api.state.raw = JSON.stringify({ conversationId: REMOTE, update: { mainTrajectoryUpdate: {} } });
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.warnings.length, 2);
  assert.match(s.warnings[1], /no update\.status/);
  // Back to the real shape: delivered, and the note is cleared.
  s.api.state.raw = null;
  s.advance(120_000);
  await s.poller.tick();
  assert.equal(s.notices().length, 1);
  assert.equal((await s.lane()).channel_endpoint.reply_path_note, undefined);
});

test("agy: an ended or stopped lane is not polled", async (t) => {
  const s = await setup(t, { laneStatus: "cloud_finished" });
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, 0);
  await s.c.updateSession(LANE, { status: "cloud", ended_at: new Date().toISOString() });
  await s.poller.tick();
  assert.equal(s.api.state.hits.length, 0);
  assert.equal(s.notices().length, 0);
});

test("agy: a restarted poller does not deliver a reply again", async (t) => {
  const s = await setup(t);
  await s.poller.tick();
  assert.equal(s.notices().length, 1);
  await s.poller.stop();
  const again = s.make();
  t.after(() => again.stop());
  await again.tick();
  assert.equal(s.notices().length, 1);
  assert.equal(s.api.lists(), 1, "the saved backend id is reused");
});

test("agy: with no token source (not Windows) the lane gets a note and the poller does not crash", async (t) => {
  const s = await setup(t, { tokenSource: () => readAgyToken("linux") });
  await s.poller.tick();
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /Windows Credential Manager \(gemini:antigravity\); on linux/);
  assert.match((await s.lane()).channel_endpoint.reply_path_note, /reply path unavailable/);
  assert.equal(s.api.state.hits.length, 0);
});

test("agy-remote-api: the parser reads the live shape and refuses others with ShapeError", () => {
  const live = conversation(REMOTE, [userStep(prompt(AGENT), T0), replyStep("PONG", T0 + 4000)]);
  const st = parseAgyConversation([live]);
  assert.equal(st.idle, true);
  assert.equal(st.outcome, "turn_end");
  assert.equal(st.turnEndedAt, Date.parse(new Date(T0 + 4000).toISOString()));
  assert.deepEqual(agyTurnsSince([live], 0), [{ endedAt: st.turnEndedAt, text: "PONG" }]);
  assert.deepEqual(agyTurnsSince([live], st.turnEndedAt), []);
  assert.equal(agyLaneMatches(live, AGENT), true);
  assert.equal(agyLaneMatches(live, AGENT.slice(0, 6)), false, "a prefix of the id is not a match");
  assert.equal(agyLaneMatches(conversation(REMOTE, []), AGENT), null, "no prompt yet: cannot tell");
  assert.equal(parseAgyConversation([conversation(REMOTE, [replyStep("x", T0, "CORTEX_STEP_STATUS_ERROR")])]).outcome, "failed");
  assert.equal(parseAgyConversation([conversation(REMOTE, [userStep("go", T0 - 10)], { lastStepError: { message: "boom" } })]).outcome, "failed");
  assert.equal(parseAgyConversation([conversation(REMOTE, [userStep("go", T0 - 10), replyStep("x", T0)], { lastStepError: { message: "boom" } })]).outcome, "turn_end", "a turn that ended in a good reply is not failed by a conversation-wide error");
  // A planner step with no text (tool calls only) is not a reply unless it closes the turn.
  const tools = conversation(REMOTE, [replyStep("", T0 + 1), replyStep("done", T0 + 2)]);
  assert.deepEqual(agyTurnsSince([tools], 0).map((x) => x.text), ["done"]);
  assert.deepEqual(parseAgyList({}).conversations, []);
  assert.equal(parseAgyList({ conversations: [{ trajectoryId: `v1/default/x/${REMOTE}`, createdTime: "2026-12-03T20:53:29Z" }] }).conversations[0].id, REMOTE);
  assert.throws(() => parseAgyConversation(["x"]), ShapeError);
  assert.throws(() => parseAgyList({ conversations: [{}] }), ShapeError);
  assert.equal(agyUserAgent("1.5.23", "consumer", "win32", "x64"), "antigravity/cli/1.5.23 (aidev_client; os_type=windows; arch=amd64; auth_method=consumer)");
});

test("agyPollerActive: only on Windows, with labs, remote access and comms on, and AGENT_HUB_CLOUD_POLL not 0", () => {
  const on = { AGENT_HUB_REMOTE: "1", AGENT_HUB_COMMS: "1", AGENT_HUB_LABS: "1" };
  assert.equal(agyPollerActive(on, "win32"), true);
  assert.equal(agyPollerActive(on, "linux"), false);
  assert.equal(agyPollerActive({ ...on, AGENT_HUB_CLOUD_POLL: "0" }, "win32"), false);
  assert.equal(agyPollerActive({ ...on, AGENT_HUB_COMMS: "0" }, "win32"), false);
  assert.equal(agyPollerActive({ ...on, AGENT_HUB_REMOTE: "0" }, "win32"), false);
  assert.equal(agyPollerActive({ ...on, AGENT_HUB_LABS: "0" }, "win32"), false, "agy cloud is a labs feature");
});
