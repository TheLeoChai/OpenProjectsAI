// Messages into an agy Remote Agent conversation (src/cloud/agy-remote-send.ts), the ladder's cloud_push for agy lanes.
// agy's remote-agent API is a local HTTP server; the daemon and the ladder are real (comms on). No real token is read:
// the token source is a test double, and no agy runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { CloudPoller } from "../dist/cloud/poller.js";
import { agyRemoteSender } from "../dist/cloud/agy-remote-send.js";
import { agySendBody, agyUserInputs, AGY_SEND_PATH } from "../dist/cloud/agy-remote-api.js";
import { createAntigravityChannels } from "../dist/channels/antigravity.js";
import { cloudChannels, cloudProviders } from "../dist/cloud/index.js";
import { antigravityRemote } from "../dist/cloud/antigravity-remote.js";

const TOKEN = "agy-send-daemon-token-12345678";
const AGENT = "ab12cd34";
const LANE = `cloud-${AGENT}`;
const LOCAL_ID = "9cfd33ff-0000-4000-8000-000000000001";
const REMOTE = "eeeeeeee-1111-4222-8333-ffffffffffff";
const T0 = Date.now() - 60_000;
const iso = (ms) => new Date(ms).toISOString().replace("Z", "123456Z");
const prompt = `[agent-hub] lane=${AGENT} provider=antigravity account=main\n\nTask:\nReply with PONG.`;
const userStep = (text, at) => ({ type: "CORTEX_STEP_TYPE_USER_INPUT", status: "CORTEX_STEP_STATUS_DONE", metadata: { createdAt: iso(at) }, userInput: { userResponse: text, items: [{ text }] } });
const replyStep = (text, at) => ({ type: "CORTEX_STEP_TYPE_PLANNER_RESPONSE", status: "CORTEX_STEP_STATUS_DONE", metadata: { createdAt: iso(at - 500), completedAt: iso(at) }, plannerResponse: { response: text } });
const conv = (steps, idle = true) => ({
  conversationId: REMOTE,
  update: { status: idle ? "CASCADE_RUN_STATUS_IDLE" : "CASCADE_RUN_STATUS_RUNNING", fullyIdle: idle, mainTrajectoryUpdate: { stepsUpdate: { steps } } },
});
/** Big, with unicode, CRLF, quotes and shell characters: what must reach the conversation byte for byte. */
const BIG = ("naïve café ✓ 日本語 🚀 \"q\" $env:X `b` %PATH%\r\nline two\n").repeat(800);

/**
 * agy's API: getConversation, listConversations and sendUserCascadeMessage. A send is shown as a user input after
 * `showAfterMs` (never, if `show` is false), then answered by the agent with `reply(text)` after `replyAfterMs`.
 */
async function fakeApi(t, over = {}) {
  const state = {
    steps: [userStep(prompt, T0 + 100), replyStep("PONG", T0 + 2000)],
    sends: [],
    hits: [],
    goodToken: "good-token",
    sendStatus: 200,
    show: true,
    showAfterMs: 50,
    reply: (text) => (/PONG2/.test(text) ? "PONG2" : "BIG-OK"),
    replyAfterMs: 50,
    idle: true,
    dropAnswer: false,
    ...over,
  };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      state.hits.push({ method: req.method, path: u.pathname, ua: req.headers["user-agent"] ?? "", auth: req.headers.authorization ?? "", ct: req.headers["content-type"] ?? "" });
      if (!String(req.headers["user-agent"]).startsWith("antigravity/cli/")) return res.writeHead(403).end('{"error":{"code":403}}');
      if (state.uaGateFirst && !String(req.headers["user-agent"]).startsWith(state.uaGateFirst)) return res.writeHead(403).end('{"error":{"code":403}}');
      if (req.headers.authorization !== `Bearer ${state.goodToken}`) return res.writeHead(401).end('{"error":{"code":401}}');
      const json = (code, o) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(o));
      if (u.pathname === "/v1alpha/remote:listConversations") {
        return json(200, { conversations: [{ trajectoryId: `v1/default/jetski_remote_agents_3p_devbox/${REMOTE}`, createdTime: new Date().toISOString() }] }); // created after any lane in these tests
      }
      if (u.pathname === "/v1alpha/remote:getConversation") {
        if (u.searchParams.get("conversationId") !== REMOTE) return json(404, { error: { code: 404 } });
        const snapshot = conv(state.steps, state.idle);
        if (state.getDelayMs) return void setTimeout(() => json(200, snapshot), state.getDelayMs);
        return json(200, snapshot);
      }
      if (state.uaGate && !String(req.headers["user-agent"]).startsWith(state.uaGate)) return res.writeHead(403).end('{"error":{"code":403}}');
      if (req.method === "POST" && u.pathname === AGY_SEND_PATH) {
        const b = JSON.parse(body);
        state.sends.push(b);
        if (b.cascadeId !== REMOTE) return json(404, { error: { code: 404, status: "NOT_FOUND" } });
        if (state.sendStatus !== 200 && !state.takenThen) return json(state.sendStatus, { error: { code: state.sendStatus } });
        const at = Date.now();
        if (state.show) {
          setTimeout(() => {
            state.steps.push(userStep(b.messageText, at));
            setTimeout(() => state.steps.push(replyStep(state.reply(b.messageText), Date.now())), state.replyAfterMs);
          }, state.showAfterMs);
        }
        if (state.dropAnswer) return req.socket.destroy();
        // takenThen: the backend takes the message and then answers an error (a gateway timeout).
        if (state.sendStatus !== 200) return json(state.sendStatus, { error: { code: state.sendStatus } });
        return json(200, { cascadeId: REMOTE });
      }
      json(404, {});
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { state, base: `http://127.0.0.1:${server.address().port}`, posts: () => state.sends.length };
}

const lane = (ep = {}) => ({
  session_id: LANE,
  agent_id: AGENT,
  provider: "antigravity",
  status: "cloud",
  created_at: new Date(T0 + 50).toISOString(),
  provider_session_id: LOCAL_ID,
  channel_endpoint: { cloud: true, provider: "antigravity", cloud_session_id: LOCAL_ID, ...ep },
});
const envelope = (id, body = "Reply with PONG2 only") => `[agent-hub] message from parent (parent) msg_id=${id} kind=question\n\n${body}`;

function senderFor(api, over = {}) {
  const tok = { value: "good-token", reads: 0, refreshes: 0 };
  const send = agyRemoteSender({
    baseUrl: api.base,
    readToken: async () => (tok.reads++, { ok: true, token: { accessToken: tok.value, expiresAt: null, authMethod: "consumer" } }),
    refresh: async () => {
      tok.refreshes++;
      tok.value = "good-token";
    },
    version: async () => "1.5.23",
    confirmMs: 2_000,
    confirmEveryMs: 50,
    killed: () => false,
    platform: "win32",
    ...over,
  });
  return { send, tok };
}

// ---------------------------------------------------------------- the sender

test("agy send: a message over 32k with unicode goes in the request body (never a command line) and is delivered once the conversation shows it", async (t) => {
  const api = await fakeApi(t);
  const { send } = senderFor(api);
  const env = envelope("m-big", BIG);
  assert.ok(env.length > 40_000);
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: env, msgId: "m-big" });
  assert.equal(out.ok, true, out.detail);
  assert.match(out.detail, /^delivered: the remote conversation shows the message \(user input at /);
  assert.equal(api.posts(), 1);
  assert.equal(api.state.sends[0].messageText, env, "byte for byte: unicode, CRLF, quotes, $, backticks, %");
  assert.equal(api.state.sends[0].cascadeId, REMOTE);
  assert.equal(api.state.sends[0].clientMessageId, "m-big");
  const post = api.state.hits.find((h) => h.method === "POST");
  assert.match(post.ua, /^antigravity\/cli\/1\.5\.23 \(/);
  assert.equal(post.auth, "Bearer good-token");
  assert.match(post.ct, /^application\/json/);
});

test("agy send: without a saved backend id the lane's conversation is found by its [agent-hub] lane tag, then reused", async (t) => {
  const api = await fakeApi(t);
  const { send } = senderFor(api);
  const a = await send({ session: lane(), envelope: envelope("m-1"), msgId: "m-1" });
  assert.equal(a.ok, true, a.detail);
  const lists = () => api.state.hits.filter((h) => h.path.endsWith("listConversations")).length;
  assert.equal(lists(), 1);
  const b = await send({ session: lane(), envelope: envelope("m-2"), msgId: "m-2" });
  assert.equal(b.ok, true, b.detail);
  assert.equal(lists(), 1, "the id found once is kept");
});

test("agy send: a message already in the conversation (an earlier attempt landed) is reported delivered and never sent again", async (t) => {
  const api = await fakeApi(t);
  api.state.steps.push(userStep(envelope("m-dup"), Date.now() - 1000));
  const { send } = senderFor(api);
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-dup"), msgId: "m-dup" });
  assert.equal(out.ok, true);
  assert.match(out.detail, /already in the remote conversation.*not sent again/);
  assert.equal(api.posts(), 0);
  // msg_id is matched as a whole token: m-dup does not count as m-du.
  const other = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-du"), msgId: "m-du" });
  assert.equal(other.ok, true);
  assert.equal(api.posts(), 1);
});

test("agy send: accepted but never shown is ambiguous (may have arrived, not resent); a lost answer is ambiguous too", async (t) => {
  const api = await fakeApi(t, { show: false });
  const { send } = senderFor(api, { confirmMs: 300 });
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-x"), msgId: "m-x" });
  assert.equal(out.ok, false);
  assert.equal(out.ambiguous, true);
  assert.notEqual(out.permanent, true);
  assert.match(out.detail, /accepted the send \(HTTP 200\) but the conversation did not show it in time; it may still arrive/);
  api.state.dropAnswer = true;
  const lost = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-y"), msgId: "m-y" });
  assert.equal(lost.ok, false);
  assert.equal(lost.ambiguous, true);
  assert.match(lost.detail, /answer was lost.*not sent again/);
});

test("agy send: refusals no retry fixes are permanent (400, 403, 404, no token source off Windows); 429/5xx are retried; nothing leaks the token", async (t) => {
  const api = await fakeApi(t);
  const { send } = senderFor(api);
  const s = lane({ remote_conversation_id: REMOTE });
  for (const [code, permanent] of [[400, true], [404, true], [429, false], [503, false]]) {
    api.state.sendStatus = code;
    const out = await send({ session: s, envelope: envelope(`m-${code}`), msgId: `m-${code}` });
    assert.equal(out.ok, false, String(code));
    assert.equal(out.permanent === true, permanent, `${code}: ${out.detail}`);
    assert.notEqual(out.ambiguous, true);
    assert.match(out.detail, new RegExp(`HTTP ${code} .*nothing was sent`));
    assert.doesNotMatch(out.detail, /good-token/);
  }
  // A send to a conversation the API does not know.
  api.state.sendStatus = 200;
  const gone = await send({ session: lane({ remote_conversation_id: "00000000-0000-4000-8000-000000000000" }), envelope: envelope("m-g"), msgId: "m-g" });
  assert.equal(gone.ok, false);
  assert.match(gone.detail, /could not read the remote conversation before sending \(HTTP 404/);
  // The User-Agent gate.
  const noUa = senderFor(api, { version: async () => null }).send;
  const v = await noUa({ session: s, envelope: envelope("m-v"), msgId: "m-v" });
  assert.match(v.detail, /agy --version.*nothing was sent/);
  const linux = await senderFor(api, { platform: "linux" }).send({ session: s, envelope: envelope("m-l"), msgId: "m-l" });
  assert.equal(linux.permanent, true);
  assert.match(linux.detail, /on linux the hub cannot send.*Nothing was sent/);
  const killed = await senderFor(api, { killed: () => true }).send({ session: s, envelope: envelope("m-k"), msgId: "m-k" });
  assert.equal(killed.ok, false);
  assert.notEqual(killed.permanent, true);
  assert.match(killed.detail, /switched off/);
});

test("agy send: a 401 runs the refresh once, re-reads the token and retries; a token that stays refused is a retried failure", async (t) => {
  const api = await fakeApi(t);
  const { send, tok } = senderFor(api);
  tok.value = "expired";
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-r"), msgId: "m-r" });
  assert.equal(out.ok, true, out.detail);
  assert.equal(tok.refreshes, 1);
  // Refreshing does not help: retried by the ladder, with the sign-in advice.
  api.state.goodToken = "never";
  const { send: send2 } = senderFor(api);
  const bad = await send2({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-r2"), msgId: "m-r2" });
  assert.equal(bad.ok, false);
  assert.notEqual(bad.permanent, true);
  assert.match(bad.detail, /401.*agy acp --login/);
});

test("agy send: without a msg_id the exact text must appear as a new user input (an older identical message does not count)", async (t) => {
  const api = await fakeApi(t, { show: false });
  api.state.steps.push(userStep("[agent-hub] plain", Date.now() - 1000));
  const { send } = senderFor(api, { confirmMs: 300 });
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: "[agent-hub] plain" });
  assert.equal(out.ambiguous, true, "the old identical input is not the new one");
  api.state.show = true;
  const ok = await senderFor(api).send({ session: lane({ remote_conversation_id: REMOTE }), envelope: "[agent-hub] plain" });
  assert.equal(ok.ok, true, ok.detail);
});

test("agy send helpers: the body shape and the user inputs read back (userResponse, else the items' text)", () => {
  assert.deepEqual(JSON.parse(agySendBody("r-1", "hi ✓", "m-1")), { cascadeId: "r-1", messageText: "hi ✓", clientMessageId: "m-1" });
  assert.deepEqual(JSON.parse(agySendBody("r-1", "hi")), { cascadeId: "r-1", messageText: "hi" });
  const items = { type: "CORTEX_STEP_TYPE_USER_INPUT", metadata: { createdAt: iso(T0) }, userInput: { items: [{ text: "a" }, { text: "b" }] } };
  assert.deepEqual(agyUserInputs([conv([userStep("x", T0 + 5), items, replyStep("r", T0 + 9)])]).map((u) => u.text), ["ab", "x"]);
});

test("agy send (review): a 502/504 after the backend took the message is looked for, not retried: delivered if it shows, else ambiguous", async (t) => {
  const api = await fakeApi(t, { sendStatus: 504, takenThen: true });
  const { send } = senderFor(api);
  const s = lane({ remote_conversation_id: REMOTE });
  const out = await send({ session: s, envelope: envelope("m-504"), msgId: "m-504" });
  assert.equal(out.ok, true, out.detail);
  assert.match(out.detail, /^delivered/);
  api.state.sendStatus = 502;
  api.state.show = false;
  const lost = await senderFor(api, { confirmMs: 300 }).send({ session: s, envelope: envelope("m-502"), msgId: "m-502" });
  assert.equal(lost.ok, false);
  assert.equal(lost.ambiguous, true);
  assert.match(lost.detail, /HTTP 502 \(the backend may have taken the message\).*not sent again/);
  assert.equal(api.posts(), 2, "never posted twice");
});

test("agy send (review): a later message quoting msg_id=<id> in its body does not make an earlier one count as delivered", async (t) => {
  const api = await fakeApi(t);
  api.state.steps.push(userStep(envelope("m-other", "see msg_id=m-q kind=question above"), Date.now() - 1000));
  const { send } = senderFor(api);
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-q"), msgId: "m-q" });
  assert.equal(out.ok, true, out.detail);
  assert.match(out.detail, /^delivered/, "it was sent, not taken as already there");
  assert.equal(api.posts(), 1);
});

test("agy send (review): a 403 after an agy upgrade builds the User-Agent again from agy --version and sends once", async (t) => {
  const api = await fakeApi(t, { uaGate: "antigravity/cli/1.5.24 " });
  // agy is upgraded after the User-Agent was built: the first `agy --version` says 1.5.23, later ones 1.5.24.
  let calls = 0;
  const { send } = senderFor(api, { version: async () => (calls++ === 0 ? "1.5.23" : "1.5.24") });
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-ua"), msgId: "m-ua" });
  assert.equal(out.ok, true, out.detail);
  assert.equal(api.state.hits.filter((h) => h.method === "POST").length, 2, "the refused POST and the one with the new User-Agent");
  assert.equal(api.posts(), 1, "only the second reached the send");
  assert.equal(api.state.steps.filter((s) => s.type === "CORTEX_STEP_TYPE_USER_INPUT" && s.userInput.userResponse.includes("msg_id=m-ua")).length, 1, "delivered once");
});

test("agy send: an agy upgrade and an expired token together (403, then 401 with the new User-Agent) refresh and rebuild once each and send once", async (t) => {
  const api = await fakeApi(t, { uaGateFirst: "antigravity/cli/1.5.24 " });
  let calls = 0;
  const tok = { value: "old-token", refreshes: 0 };
  const { send } = senderFor(api, {
    version: async () => (calls++ === 0 ? "1.5.23" : "1.5.24"),
    readToken: async () => ({ ok: true, token: { accessToken: tok.value, expiresAt: null, authMethod: "consumer" } }),
    refresh: async () => {
      tok.refreshes++;
      tok.value = "good-token";
    },
  });
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-both"), msgId: "m-both" });
  assert.equal(out.ok, true, out.detail);
  assert.equal(tok.refreshes, 1);
  assert.equal(calls, 2, "agy --version read once more, on the 403");
  assert.equal(api.posts(), 1);
  assert.equal(api.state.steps.filter((s) => s.type === "CORTEX_STEP_TYPE_USER_INPUT" && s.userInput.userResponse.includes("msg_id=m-both")).length, 1, "delivered once");
});

test("agy send (review): reads before the send that run past their budget give a retried failure with no POST", async (t) => {
  const api = await fakeApi(t, { getDelayMs: 400 });
  const { send } = senderFor(api, { preSendMs: 150 });
  const out = await send({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope("m-slow"), msgId: "m-slow" });
  assert.equal(out.ok, false);
  assert.notEqual(out.ambiguous, true);
  assert.notEqual(out.permanent, true);
  assert.match(out.detail, /nothing was sent/);
  assert.equal(api.posts(), 0);
});

test("agy channel confirm (review): true once the lane's conversation shows the message, false otherwise and for a local agy session", async (t) => {
  const api = await fakeApi(t);
  const opts = { baseUrl: api.base, readToken: async () => ({ ok: true, token: { accessToken: "good-token", expiresAt: null, authMethod: "consumer" } }), version: async () => "1.5.23", killed: () => false, platform: "win32" };
  const ch = createAntigravityChannels({ cloudSend: opts });
  const s = lane({ remote_conversation_id: REMOTE });
  assert.equal(await ch.confirm(s, { msg_id: "m-c", body: "x" }), false);
  api.state.steps.push(userStep(envelope("m-c"), Date.now()));
  assert.equal(await ch.confirm(s, { msg_id: "m-c", body: "x" }), true);
  assert.equal(await ch.confirm({ ...s, channel_endpoint: null }, { msg_id: "m-c", body: "x" }), false, "a local agy conversation has nothing to read");
});

// ---------------------------------------------------------------- the channel tables

test("agy cloud_push is the API send in both the provider module and the cloud module, with its own timeout", async (t) => {
  const api = await fakeApi(t);
  const opts = { baseUrl: api.base, readToken: async () => ({ ok: true, token: { accessToken: "good-token", expiresAt: null, authMethod: "consumer" } }), version: async () => "1.5.23", confirmMs: 2000, confirmEveryMs: 50, killed: () => false, platform: "win32" };
  const mod = createAntigravityChannels({ cloudSend: opts }).ops.cloud_push;
  assert.equal(mod.supported, true);
  assert.match(mod.mechanism, /remote:sendUserCascadeMessage/);
  assert.equal(mod.timeoutMs, 120_000);
  const req = (id) => ({ session: lane({ remote_conversation_id: REMOTE }), envelope: envelope(id), message: { msg_id: id }, mode: "queue", signal: new AbortController().signal });
  assert.equal((await mod.run(req("m-mod"))).ok, true);
  const providers = { ...cloudProviders(), antigravity: antigravityRemote(undefined, undefined, undefined, opts) };
  const cloud = cloudChannels(providers, () => false).find((c) => c.key === "antigravity").ops.cloud_push;
  assert.equal(cloud.supported, true);
  assert.equal(cloud.timeoutMs, 120_000);
  const out = await cloud.run(req("m-cloud"));
  assert.equal(out.ok, true, out.detail);
  assert.equal(api.state.sends.map((s) => s.clientMessageId).join(","), "m-mod,m-cloud");
});

// ---------------------------------------------------------------- end to end: daemon, ladder, poller

async function daemonSetup(t, apiOver = {}, daemonOver = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-send-"));
  const api = await fakeApi(t, apiOver);
  const agyOpts = { baseUrl: api.base, readToken: async () => ({ ok: true, token: { accessToken: "good-token", expiresAt: null, authMethod: "consumer" } }), version: async () => "1.5.23", refresh: async () => undefined };
  const channel = createAntigravityChannels({ cloudSend: { ...agyOpts, confirmMs: 2000, confirmEveryMs: 50, killed: () => false, platform: "win32" } });
  const mk = () =>
    new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels: [channel], statusTtlMs: 0, retry: { baseMs: 20, maxMs: 80, maxAttempts: 4 }, ...daemonOver });
  let d = mk();
  await d.start();
  let c = new SessionClient(d.address, TOKEN);
  let poller = null;
  const pollerFor = () => new CloudPoller({ client: c, accountDirs: () => ({}), warn: () => undefined, agy: agyOpts, labs: true, intervalMs: 1, idleIntervalMs: 1 });
  t.after(async () => {
    await poller?.stop();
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
    status: "cloud",
    provider_session_id: LOCAL_ID,
    channel_type: "mcp_poll",
    channel_endpoint: { cloud: true, provider: "antigravity", cloud_session_id: LOCAL_ID, last_turn_ended_at: Date.parse(new Date(T0 + 2000).toISOString()) },
  });
  await c.subscribe({ subscriber: "parent", session: LANE, events: ["turn_end", "completed", "waiting_input", "failed"], ttl_s: 600 });
  const notices = () =>
    d.db.db
      .prepare("SELECT * FROM messages WHERE to_session_id = 'parent' AND from_session_id = 'agent-hub' ORDER BY created_at")
      .all()
      .map((m) => ({ notice: JSON.parse(m.metadata ?? "{}").notice ?? null, body: m.body, msg_id: m.msg_id }));
  const settle = async (id) => {
    let row;
    for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
      row = (await c.getInbox(LANE, false)).messages.find((m) => m.msg_id === id);
      if (row && !["queued", "pending"].includes(row.delivery_status)) break;
    }
    return row;
  };
  const restart = async () => {
    await poller?.stop();
    await d.stop();
    d = mk();
    await d.start();
    c = new SessionClient(d.address, TOKEN);
    poller = null;
  };
  return {
    api,
    get c() {
      return c;
    },
    get d() {
      return d;
    },
    notices,
    settle,
    restart,
    poll: async () => {
      poller ??= pollerFor();
      await poller.tick();
    },
  };
}

test("end to end: agent_send to an agy cloud lane (short and >40k unicode) is delivered once each, each reply is one turn_end to the parent, a restart redelivers nothing", async (t) => {
  const s = await daemonSetup(t);
  const short = await s.c.sendMessage({ from_session_id: "parent", to_session_id: LANE, kind: "question", body: "Reply with PONG2 only" });
  const row1 = await s.settle(short.message.msg_id);
  assert.equal(row1.delivery_status, "delivered", JSON.stringify(row1));
  assert.match(row1.delivery_detail ?? "", /cloud_push.*delivered: the remote conversation shows the message/s);
  await new Promise((r) => setTimeout(r, 300)); // the agent's reply lands
  await s.poll();
  let n = s.notices().filter((x) => x.notice === "turn_end");
  assert.equal(s.notices().filter((x) => x.notice === "delivered").length, 1, "one delivery receipt");
  assert.equal(n.length, 1, JSON.stringify(n));
  assert.equal(n[0].notice, "turn_end");
  assert.match(n[0].body, /Last message:\nPONG2/);

  const big = await s.c.sendMessage({ from_session_id: "parent", to_session_id: LANE, kind: "question", body: `${BIG}\nReply with BIG-OK only` });
  const row2 = await s.settle(big.message.msg_id);
  assert.equal(row2.delivery_status, "delivered", JSON.stringify(row2));
  assert.equal(s.api.posts(), 2, "one send each");
  // The envelope writes every line break as LF (envelope-text.ts splitLines); everything else arrives as sent.
  assert.ok(s.api.state.sends[1].messageText.includes(BIG.replace(/\r\n/g, "\n")), "the whole body, unicode intact");
  assert.ok(s.api.state.sends[1].messageText.length > 40_000);
  await new Promise((r) => setTimeout(r, 300));
  await s.poll();
  n = s.notices().filter((x) => x.notice === "turn_end");
  assert.equal(n.length, 2, JSON.stringify(n));
  assert.match(n[1].body, /Last message:\nBIG-OK/);

  // A restart: no message is sent again, no notice repeats.
  await s.restart();
  await new Promise((r) => setTimeout(r, 500));
  await s.poll();
  assert.equal(s.api.posts(), 2, "nothing redelivered");
  assert.equal(s.notices().filter((x) => x.notice === "turn_end").length, 2);
  const userInputs = s.api.state.steps.filter((x) => x.type === "CORTEX_STEP_TYPE_USER_INPUT").length;
  assert.equal(userInputs, 3, "the prompt and the two messages, once each");
});

test("end to end: a send the API keeps refusing with 503 is retried inside the bound, then failed with exactly one FAILED notice", async (t) => {
  const s = await daemonSetup(t, { sendStatus: 503 }, { unresumableMs: 600 });
  const sent = await s.c.sendMessage({ from_session_id: "parent", to_session_id: LANE, kind: "question", body: "hello" });
  const id = sent.message.msg_id;
  let row;
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    row = (await s.c.getInbox(LANE, false)).messages.find((m) => m.msg_id === id);
    if (row?.delivery_status === "failed") break;
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(row.delivery_status, "failed", JSON.stringify(row));
  assert.ok(s.api.posts() >= 2, `retried (posts ${s.api.posts()})`);
  const notes = (await s.c.getInbox("parent", false)).messages.filter((m) => String(m.body).includes(id));
  assert.equal(notes.length, 1, JSON.stringify(notes.map((m) => m.body)));
  assert.match(notes[0].body, /FAILED: cloud push failed \(.*HTTP 503 from \/v1alpha\/remote:sendUserCascadeMessage; nothing was sent\)/s);
});

test("end to end: a 404 (the conversation is gone) fails the message at once with one FAILED notice, no retry", async (t) => {
  const s = await daemonSetup(t, { sendStatus: 404 }, { unresumableMs: 60_000 });
  const sent = await s.c.sendMessage({ from_session_id: "parent", to_session_id: LANE, kind: "question", body: "hello" });
  const row = await s.settle(sent.message.msg_id);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(row.delivery_status, "failed", JSON.stringify(row));
  assert.equal(s.api.posts(), 1);
  const notes = (await s.c.getInbox("parent", false)).messages.filter((m) => String(m.body).includes(sent.message.msg_id));
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /FAILED: cloud push failed \(.*HTTP 404 .*the remote conversation was not found; nothing was sent/s);
});
