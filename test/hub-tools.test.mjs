// WP6: agents talking to each other by name (communication contract, docs/design/comms-contract.md).
// Real daemon (comms on), real AgentRegistry and HubInbox, fake ACP providers: no CLI, no tokens, and
// nothing here touches the live hub's dist, ~/.agent-hub or its ports (sandbox dir, port 0).
//
// "No polling" is proved two ways. The daemon's retry timer is set to an hour, so any delivery that
// lands within a test came from an event (a turn end, a registration), never from a retry. And the
// tests wait on events (a turn start, the daemon's answer to a turn-end report), not on sleeps.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { AgentRegistry } from "../dist/registry.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { HubInbox, nearestNames, resolveTarget, sendByName, toNotifyEvents, watchAgent } from "../dist/comms.js";
import { startHub } from "./fixtures/hub-client.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const fakeAgent = path.join(repoRoot, "test", "fixtures", "fake-acp-agent.mjs");
const TOKEN = "hub-tools-test-token-1234567890";
const HOUR = 3_600_000;

/** A daemon with the contract on, a registry whose agents it can reach, and the hub's own session. */
async function setup(t, { providers = ["alpha", "beta"], daemonOptions = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-tools-")));
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    retry: { baseMs: HOUR, maxMs: HOUR, maxAttempts: 8 },
    ...daemonOptions,
  });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  // Every report the hub makes about a turn, with the daemon's answer, so a test can wait for one.
  const reports = [];
  const reportWaiters = [];
  const realNotify = client.notify.bind(client);
  client.notify = async (report) => {
    const out = await realNotify(report);
    const entry = { report, out };
    reports.push(entry);
    for (const w of [...reportWaiters]) if (w.match(entry)) w.resolve(entry);
    return out;
  };
  const nextReport = (match) => {
    const hit = reports.find(match);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => reportWaiters.push({ match, resolve }));
  };

  const registry = new AgentRegistry({
    providers: Object.fromEntries(
      providers.map((p) => [p, { command: process.execPath, args: [fakeAgent], env: { FAKE_ACP_STATE: path.join(dir, `${p}.json`) } }]),
    ),
    defaultProvider: providers[0],
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    hubDepth: 0,
    maxNestingDepth: 1,
  });
  await client.registerSession({ session_id: "hub-root", cli_type: "mcp-client", cwd: dir, status: "active" });
  registry.setSessionContext(client, "hub-root");
  const inbox = new HubInbox((id) => registry.held(id));
  await inbox.start();
  registry.setInbox(inbox);

  t.after(async () => {
    await registry.shutdown();
    await inbox.stop();
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const turnStarts = (run) => {
    // Resolves at the run's next turn start; armed before the send that causes it.
    const prev = run.onTurnStart;
    return new Promise((resolve) => {
      run.onTurnStart = () => {
        run.onTurnStart = prev;
        prev?.();
        resolve();
      };
    });
  };
  const prompts = (p) => {
    const file = path.join(dir, `${p}.json.prompts`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).text) : [];
  };
  const messagesTo = (id) => daemon.db.getInbox(id, { unreadOnly: false });
  return { dir, daemon, client, registry, inbox, reports, nextReport, turnStarts, prompts, messagesTo };
}

test("by-name send between two providers wakes an idle agent and notifies the sender, with no polling", async (t) => {
  const s = await setup(t);
  const ann = await s.registry.spawn({ name: "ann", provider: "alpha" });
  const bob = await s.registry.spawn({ name: "bob", provider: "beta" });

  const annWoken = s.turnStarts(ann);
  const sent = await sendByName(s.client, { from: ann.id, to: "bob", message: "please review the plan" });

  assert.equal(sent.ok, true);
  assert.equal(sent.to.name, "bob");
  assert.equal(sent.to.provider, "beta", "the recipient is found across providers");
  assert.equal(sent.delivered, true);
  assert.equal(sent.how.rung, "wake", "an idle agent is woken, not queued behind nothing");
  assert.equal(s.inbox.accepted, 1);

  // The wake started a turn in bob: it is running right now and its prompt is the envelope.
  assert.equal(bob.state, "running");
  const done = await bob.wait(15_000);
  assert.ok(done, "bob's turn did not end");
  const [heard] = s.prompts("beta");
  assert.match(heard, /\[agent-hub\] message from ann/);
  assert.match(heard, /please review the plan/);

  // Bob's turn end is reported to the daemon, which notifies ann, who is idle and so is woken by it.
  await annWoken;
  assert.ok(await ann.wait(15_000), "ann's notice turn did not end");
  const [notice] = s.prompts("alpha");
  assert.match(notice, /Agent bob \(beta\/main\) finished a turn/);
  assert.match(notice, /Last message:/);
  assert.equal(s.inbox.accepted, 2, "exactly one message to each side: nothing was retried or polled");
});

test("a message to a running agent waits for its turn end and is delivered by that event", async (t) => {
  const s = await setup(t);
  const ann = await s.registry.spawn({ name: "ann", provider: "alpha" });
  const bob = await s.registry.spawn({ name: "bob", provider: "beta" });

  const busy = s.nextReport((e) => e.report.session_id === bob.id && e.report.event === "turn_start");
  bob.startTurn("SLEEP:400 long job");
  await busy;
  const secondTurn = s.turnStarts(bob);
  const sent = await sendByName(s.client, { from: ann.id, to: "bob", message: "when you are free: status?", notifyOn: [] });

  assert.equal(sent.delivered, false, "a running agent is not interrupted");
  assert.equal(sent.how.state, "running");
  assert.match(sent.note, /not by polling/);
  assert.equal(s.inbox.accepted, 0);

  // Bob's own turn end is the event that delivers it: the retry timer is an hour away.
  await secondTurn;
  assert.ok(await bob.wait(15_000));
  assert.match(s.prompts("beta").at(-1), /when you are free: status\?/);
  const row = s.messagesTo(bob.id).find((m) => m.body.includes("status?"));
  assert.ok(["delivered", "acked"].includes(row.delivery_status));
  assert.equal(row.attempts <= 2, true, "one refusal while busy, then the event delivery");
});

test("notice ping-pong: a turn caused only by a notice sends none back, a reply still does", async (t) => {
  const s = await setup(t);
  const ann = await s.registry.spawn({ name: "ann", provider: "alpha" });
  const bob = await s.registry.spawn({ name: "bob", provider: "beta" });
  // Each watches the other: the textbook echo.
  await watchAgent(s.client, { subscriber: ann.id, agent: "bob", events: ["turn_end", "done"] });
  await watchAgent(s.client, { subscriber: bob.id, agent: "ann", events: ["turn_end", "done"] });

  // Bob takes a turn on his own (the orchestrator started it, no message involved).
  const annWoken = s.turnStarts(ann);
  const bobEnded = s.nextReport((e) => e.report.session_id === bob.id && e.report.event === "turn_end");
  bob.startTurn("do some work");
  await bobEnded;
  await annWoken;
  const annEnded = await s.nextReport((e) => e.report.session_id === ann.id && e.report.event === "turn_end");

  assert.equal(annEnded.out.notified, 0, "ann's turn was caused only by bob's notice, so bob hears nothing");
  assert.match(annEnded.out.suppressed, /only by notices/);
  assert.equal(bob.turns.length, 1, "bob did not get a notice about ann's notice turn");
  assert.equal(ann.turns.length, 1);
  assert.equal(s.messagesTo(bob.id).filter((m) => m.metadata?.notice).length, 0);

  // A real reply is not swallowed by the guard: ann answers bob, bob's turn on it ends, and ann is told.
  const bobWoken = s.turnStarts(bob);
  await sendByName(s.client, { from: ann.id, to: "bob", message: "here is my answer" });
  await bobWoken;
  const bobEnded2 = await s.nextReport((e) => e.report.session_id === bob.id && e.report.event === "turn_end" && e !== bobEnded);
  assert.ok(bobEnded2.out.notified >= 1, "a turn caused by a peer's message does notify its watchers");
});

test("unknown names list the nearest names and queue nothing; ambiguous names list candidates", async (t) => {
  const s = await setup(t);
  await s.registry.spawn({ name: "reviewer", provider: "alpha" });
  await s.registry.spawn({ name: "builder", provider: "beta" });
  const before = s.daemon.db.getInbox("reviewer", { unreadOnly: false }).length;

  await assert.rejects(sendByName(s.client, { from: "hub-root", to: "reviewr", message: "hi" }), (e) => {
    assert.match(e.message, /no registered agent is called "reviewr"/);
    assert.match(e.message, /Nearest names: reviewer/);
    assert.match(e.message, /Nothing was sent/);
    return true;
  });
  assert.equal(s.daemon.db.getInbox("reviewer", { unreadOnly: false }).length, before);
  const total = () => s.daemon.db.db.prepare("SELECT COUNT(*) AS n FROM messages").get().n;
  const n = total();
  await assert.rejects(sendByName(s.client, { from: "hub-root", to: "nobody", message: "hi" }), /no registered agent is called "nobody"/);
  assert.equal(total(), n, "an unknown name creates no row, so no phantom queue");

  // Two sessions that ended under one name: the bare name is ambiguous, the qualified one is not.
  for (const [id, provider] of [["old-a", "alpha"], ["old-b", "beta"]]) {
    await s.client.registerSession({ session_id: id, cli_type: provider, provider, name: "twin", status: "idle" });
    await s.client.updateSession(id, { status: "stopped" });
  }
  await assert.rejects(resolveTarget(s.client, "twin"), (e) => {
    assert.match(e.message, /"twin" is ambiguous/);
    assert.match(e.message, /twin@alpha/);
    assert.match(e.message, /twin@beta/);
    assert.match(e.message, /session:old-a/);
    return true;
  });
  assert.equal((await resolveTarget(s.client, "twin@beta")).session_id, "old-b");
  await assert.rejects(sendByName(s.client, { from: "hub-root", to: "hub-root", message: "me" }), /this session itself/);
});

test("agent_notify events: failed, waiting_for_input and done reach the subscriber as messages", async (t) => {
  const s = await setup(t);
  const ann = await s.registry.spawn({ name: "ann", provider: "alpha" });
  const bob = await s.registry.spawn({ name: "bob", provider: "beta" });
  const sub = await watchAgent(s.client, { subscriber: ann.id, agent: "bob@beta", events: ["failed", "waiting_for_input"] });
  assert.deepEqual(sub.subscription.events.sort(), ["failed", "waiting_input"]);

  let woken = s.turnStarts(ann);
  bob.startTurn("FAIL: boom");
  await woken;
  await ann.wait(15_000);
  assert.match(s.prompts("alpha").at(-1), /Agent bob \(beta\/main\) failed/);

  // A provider hook reports a session waiting for a human; no hub turn is involved.
  woken = s.turnStarts(ann);
  await s.client.notify({ event: "waiting_input", session_id: bob.id });
  await woken;
  await ann.wait(15_000);
  assert.match(s.prompts("alpha").at(-1), /is waiting for input/);

  assert.deepEqual(toNotifyEvents(["done", "failure", "turn_end", "nonsense"]), ["completed", "failed", "turn_end"]);
  assert.deepEqual(nearestNames("buidler", ["reviewer", "builder", "zeta"]).slice(0, 1), ["builder"]);
  const listed = await s.client.listSubscriptions(ann.id);
  assert.equal(listed.subscriptions.length, 1);
  await s.client.unsubscribe(sub.subscription.sub_id);
  assert.equal((await s.client.listSubscriptions(ann.id)).subscriptions.length, 0);
});

test("an agent started outside the hub sends and receives through the same path (uplink peer_send)", async (t) => {
  const s = await setup(t, { providers: ["beta"] });
  const bob = await s.registry.spawn({ name: "bob", provider: "beta" });

  // A plain CLI session registered by its own hook: it is not a hub agent, and its channel is a URL.
  const received = [];
  const arrivals = [];
  const cli = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body);
      received.push(msg);
      arrivals.splice(0).forEach((r) => r(msg));
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => cli.listen(0, "127.0.0.1", r));
  t.after(() => {
    cli.closeAllConnections();
    cli.close();
  });
  const nextArrival = () => new Promise((r) => arrivals.push(r));
  await s.client.registerSession({
    session_id: "plain-cli-1",
    cli_type: "codex",
    provider: "codex",
    name: "plain",
    status: "idle",
    channel_type: "webhook",
    channel_endpoint: { url: `http://127.0.0.1:${cli.address().port}/in` },
  });

  const uplink = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, "dist", "index.js")],
    env: {
      ...process.env,
      AGENT_HUB_MODE: "uplink",
      AGENT_HUB_DAEMON_URL: s.daemon.address,
      AGENT_HUB_DAEMON_TOKEN: TOKEN,
      AGENT_HUB_SELF_SESSION_ID: "plain-cli-1",
      AGENT_HUB_PARENT_SESSION_ID: "hub-root",
      AGENT_HUB_COMMS: "1",
      AGENT_HUB_SELF_UPDATE: "0",
    },
    stderr: "ignore",
  });
  const mcp = new Client({ name: "plain-cli", version: "0" });
  await mcp.connect(uplink);
  t.after(() => mcp.close().catch(() => undefined));
  assert.ok((await mcp.listTools()).tools.some((x) => x.name === "peer_send"));

  // Send: the plain session writes to bob by name. Bob, a hub agent of another provider, is woken.
  const answered = nextArrival();
  const out = await mcp.callTool({ name: "peer_send", arguments: { to: "bob", message: "hello from outside" } });
  const sent = JSON.parse(out.content[0].text);
  assert.equal(sent.ok, true);
  assert.equal(sent.how.rung, "wake");
  assert.ok(await bob.wait(15_000));
  assert.match(s.prompts("beta")[0], /message from plain/);

  // Receive: bob finished a turn, so the plain session is told on its own channel. Nothing polled for it.
  const notice = await answered;
  assert.equal(notice.to_session_id, "plain-cli-1");
  assert.match(notice.envelope, /Agent bob \(beta\/main\) finished a turn/);

  // And bob can answer it directly: a reply to the message the plain session sent.
  const reply = nextArrival();
  const back = await sendByName(s.client, { from: bob.id, to: "plain", message: "reviewed, looks fine", replyTo: sent.msg_id });
  assert.equal(back.delivered, true);
  const got = await reply;
  assert.equal(got.reply_to_msg_id, sent.msg_id);
  assert.match(got.envelope, /reviewed, looks fine/);

  // An unknown name is an error to the caller, with the names that exist.
  const bad = await mcp.callTool({ name: "peer_send", arguments: { to: "bo", message: "x" } });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /Nearest names: bob/);
});

test("without the switch the uplink keeps its three tools and the daemon refuses messaging cleanly", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-tools-off-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const client = new SessionClient(daemon.address, TOKEN);
  const { requireComms } = await import("../dist/comms.js");
  await assert.rejects(requireComms(client), /AGENT_HUB_COMMS=1/);
  await assert.rejects(requireComms(null), /no session daemon/);

  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "AGENT_HUB_COMMS"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoRoot, "dist", "index.js")],
    env: {
      ...env,
      AGENT_HUB_MODE: "uplink",
      AGENT_HUB_DAEMON_URL: daemon.address,
      AGENT_HUB_DAEMON_TOKEN: TOKEN,
      AGENT_HUB_SELF_SESSION_ID: "x",
      AGENT_HUB_SELF_UPDATE: "0",
    },
    stderr: "ignore",
  });
  const mcp = new Client({ name: "off", version: "0" });
  await mcp.connect(transport);
  t.after(() => mcp.close().catch(() => undefined));
  assert.deepEqual((await mcp.listTools()).tools.map((x) => x.name).sort(), ["parent_inbox", "parent_message", "session_whoami"]);
});

test("the hub's tools: instructions, agent_send to, agent_notify, and the old agent_send untouched", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-tools-mcp-"));
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    retry: { baseMs: HOUR, maxMs: HOUR, maxAttempts: 8 },
  });
  await daemon.start();
  const saved = { ...process.env };
  Object.assign(process.env, { AGENT_HUB_DAEMON_URL: daemon.address, AGENT_HUB_DAEMON_TOKEN: TOKEN, AGENT_HUB_COMMS: "1" });
  t.after(async () => {
    for (const k of ["AGENT_HUB_DAEMON_URL", "AGENT_HUB_DAEMON_TOKEN", "AGENT_HUB_COMMS"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const hub = await startHub(t, { providers: { alpha: {}, beta: {} } });
  const tools = (await hub.client.listTools()).tools;
  const names = tools.map((x) => x.name);
  assert.ok(names.includes("agent_notify"), "agent_notify exists with the switch on");
  const send = tools.find((x) => x.name === "agent_send");
  assert.match(send.description, /pass `to`/);
  assert.match(send.description, /nearest names/);
  const instructions = hub.client.getInstructions();
  assert.match(instructions, /agent_send with `to`/);
  assert.match(instructions, /agent_notify/);
  assert.match(instructions, /A turn started only by notices sends none back/);

  await hub.call("agent_dispatch", { provider: "alpha", name: "ann", prompt: "hello", wait: true });
  const bob = await hub.call("agent_dispatch", { provider: "beta", name: "bob", prompt: "hello", wait: true });
  assert.ok(bob.agent_id ?? bob.id, "dispatch worked");

  const watch = await hub.call("agent_notify", { agent: "ann", events: ["turn_end", "failed"] });
  assert.equal(watch.ok, true);
  assert.deepEqual(watch.subscription.events.sort(), ["failed", "turn_end"]);
  assert.equal((await hub.call("agent_notify", { action: "list" })).subscriptions.length, 1);

  const sent = await hub.call("agent_send", { to: "bob@beta", message: "second opinion please" });
  assert.equal(sent.ok, true);
  assert.equal(sent.how.rung, "wake", "an idle agent of another provider is woken by name");
  assert.deepEqual(hub.prompts("beta").length, 2);
  assert.match(hub.prompts("beta")[1].text, /second opinion please/);

  const unknown = await hub.call("agent_send", { to: "bo", message: "x" });
  assert.match(unknown.error, /Nearest names: bob/);
  assert.match((await hub.call("agent_send", { message: "x" })).error, /agent_id .* or to /);
  assert.match((await hub.call("agent_send", { agent_id: "bob", to: "ann", message: "x" })).error, /not both/);

  // Bob is running the turn the wake started; the old path needs him idle.
  assert.equal((await hub.call("agent_wait", { agent_ids: ["bob"], timeout_s: 30 })).error, undefined);
  const old = await hub.call("agent_send", { agent_id: "bob", message: "direct follow up", mode: "turn", wait: true, timeout_s: 30 });
  assert.equal(old.outcome, "startedNewTurn");
});
