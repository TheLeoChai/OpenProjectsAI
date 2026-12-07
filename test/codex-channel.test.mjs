// WP4: the Codex channels and hooks of the communication contract.
//
// Two kinds of test here, and the report must not blur them:
//   - unit tests: the channel table, the installer (in a sandbox home), the hook scripts against an
//     in-process daemon. No CLI.
//   - live-binary tests: the REAL `codex` binary (app-server, `queue`, `exec resume`, `notify`, hooks)
//     in a sandbox CODEX_HOME, with a local mock model (test/fixtures/mock-responses.mjs) in place of
//     ChatGPT. They prove the delivery mechanics. They do not prove anything about the real model;
//     that test is BLOCKED while the ChatGPT account is at its usage limit (last test in this file).
// Nothing here touches the user's ~/.codex, the live hub, or ports 8786-8788.
import "./fixtures/temp-hub-config.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { checkCodexNotify, createCodexChannels, resolveCodexLaunch } from "../dist/channels/codex.js";
import { mergeHooks, syncCliConfigs, withCodexNotify } from "../scripts/sync-cli-configs.mjs";
import { codexUnavailable, createSandbox, exitGuard, killTree } from "./fixtures/codex-sandbox.mjs";
import { startFakeAppServer } from "./fixtures/fake-app-server.mjs";
import { ancestorChain, codexOwnerPid } from "../hooks/codex/daemon-client.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..");
const hookScript = path.join(repo, "hooks", "codex", "hook.mjs");
const notifyScript = path.join(repo, "hooks", "codex", "notify.mjs");
const TOKEN = "codex-channel-test-token-1234567890";
const NO_CODEX = codexUnavailable();
exitGuard(after);

async function until(pred, ms = 30_000, what = "condition") {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what} not met in ${ms} ms`);
}

async function startDaemon(t, channels = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-daemon-"));
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels,
    retry: { baseMs: 50, maxMs: 200, maxAttempts: 3 },
    resumeSettleMs: 200,
  });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { daemon, client };
}

const hookEnv = (daemon, extra = {}) => ({
  ...process.env,
  AGENT_HUB_DAEMON_URL: daemon.address,
  AGENT_HUB_DAEMON_TOKEN: TOKEN,
  AGENT_HUB_AGENT_ID: "test-hub-agent", // a hub-spawned agent: not human attended
  AGENT_HUB_CODEX_PID: String(process.pid), // the hook's parent here is the test runner, not codex
  ...extra,
});

/** Run a hook script with `stdin` and return what it printed. */
function runScript(script, args, stdin, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
    p.stdin.end(stdin);
  });
}

// ---------------------------------------------------------------- the channel table

test("codex channels declare every op, and the cloud op names its fallback", () => {
  const c = createCodexChannels();
  assert.equal(c.key, "codex");
  for (const op of ["start", "wake", "steer", "deliver", "resume", "stop", "notify"]) {
    assert.equal(c.ops[op]?.supported, true, `${op} is supported`);
    assert.ok(c.ops[op].mechanism.length > 0);
    assert.equal(c.ops[op].verified, "confirmed");
  }
  assert.equal(c.ops.cloud_push.supported, false);
  assert.equal(c.ops.cloud_push.fallback, "none");
  assert.match(c.ops.cloud_push.reason, /cloud/);
  // `codex queue` has no --resume in 0.165.0: a stopped thread is resumed with exec resume, never with queue.
  assert.match(c.ops.resume.mechanism, /exec resume/);
});

test("without an app-server a steer is refused (the engine then falls back to deliver) and status reads nothing", async () => {
  const c = createCodexChannels({ codexHome: path.join(os.tmpdir(), "agent-hub-no-such-home") });
  const session = { session_id: "t1", provider_session_id: "t1", channel_endpoint: null };
  const r = await c.ops.steer.run({ session, message: {}, envelope: "x", mode: "steer" });
  assert.equal(r.ok, false);
  assert.match(r.detail, /no app-server/);
  assert.equal(await c.status(session), null);
});

test("checkCodexNotify reports what is missing and what reports", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-notify-"));
  try {
    assert.equal(checkCodexNotify({ codexHome: home }).ok, false);
    fs.writeFileSync(path.join(home, "config.toml"), `notify = ["node", "C:/x/hooks/codex/notify.mjs"]\n`);
    assert.match(checkCodexNotify({ codexHome: home }).detail, /notify/);
    fs.writeFileSync(path.join(home, "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'node "C:/x/hooks/codex/hook.mjs" Stop' }] }] } }));
    assert.match(checkCodexNotify({ codexHome: home }).detail, /notify, Stop hook/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- the installer

test("installer: off by default, and --hooks installs notify and hooks.json idempotently in a sandbox home", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-install-"));
  try {
    const codex = path.join(home, ".codex");
    fs.mkdirSync(codex);
    fs.mkdirSync(path.join(home, ".gemini"));
    const cfg = `model = "x"\n\n[mcp_servers.agent-hub]\ncommand = "node"\n`;
    fs.writeFileSync(path.join(codex, "config.toml"), cfg);
    fs.writeFileSync(
      path.join(codex, "hooks.json"),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "node mine.mjs" }] }] } }),
    );

    // Without --hooks nothing about hooks changes and no result mentions them.
    const off = syncCliConfigs({ home, apply: true });
    assert.equal(off.some((r) => /hooks|notify/.test(r.target)), false);
    assert.equal(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json")), false);

    // A dry run with --hooks writes nothing.
    const dry = syncCliConfigs({ home, apply: false, hooks: true });
    assert.ok(dry.some((r) => r.target === "codex-hooks" && r.status === "would_update"));
    assert.equal(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json")), false);

    const on = syncCliConfigs({ home, apply: true, hooks: true });
    assert.ok(on.some((r) => r.target === "codex-notify" && r.status === "updated"));
    const toml = fs.readFileSync(path.join(codex, "config.toml"), "utf8");
    assert.match(toml, /^notify = \["node", ".*hooks\/codex\/notify\.mjs"\]$/m);
    assert.ok(toml.indexOf("notify =") < toml.indexOf("[mcp_servers"), "notify is top level, before the first table");
    const hooks = JSON.parse(fs.readFileSync(path.join(codex, "hooks.json"), "utf8"));
    assert.ok(hooks.hooks.Stop.some((e) => e.hooks[0].command === "node mine.mjs"), "the user's own hook is kept");
    assert.equal(hooks.hooks.Stop.filter((e) => /hook\.mjs/.test(e.hooks[0].command)).length, 1);
    assert.ok(hooks.hooks.SessionStart && hooks.hooks.PermissionRequest);
    const agy = JSON.parse(fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"));
    assert.match(agy.hooks.Stop[0].hooks[0].command, /antigravity[\\/]stop\.mjs/);

    // A second run changes nothing.
    const again = syncCliConfigs({ home, apply: true, hooks: true });
    for (const r of again.filter((x) => /hooks|notify/.test(x.target))) assert.equal(r.status, "unchanged", r.target);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("installer never overwrites a notify program that is not the hub's", () => {
  const foreign = withCodexNotify(`notify = ["python", "mine.py"]\n[x]\n`);
  assert.equal(foreign.status, "foreign");
  assert.match(foreign.text, /mine\.py/);
  assert.equal(mergeHooks({}, { hooks: { Stop: [1] } }).hooks.Stop.length, 1);
});

// ---------------------------------------------------------------- the hook scripts against a daemon

test("SessionStart registers the thread; Stop reports the turn end and drains the inbox once", async (t) => {
  const { daemon, client } = await startDaemon(t);
  const env = hookEnv(daemon);
  const thread = "019a0000-0000-7000-8000-000000000001";
  const cwd = os.tmpdir();

  const start = await runScript(hookScript, ["SessionStart"], JSON.stringify({ session_id: thread, cwd, hook_event_name: "SessionStart", model: "m" }), env);
  assert.equal(start.code, 0);
  assert.equal(start.out, "", "SessionStart prints nothing");
  const s = await client.getSession(thread);
  assert.equal(s.provider, "codex");
  assert.equal(s.channel_type, "codex_queue");
  assert.equal(s.provider_session_id, thread);
  assert.equal(s.human_attended, false, "AGENT_HUB_AGENT_ID marks a hub-spawned agent");
  assert.ok(s.adapter_pid > 0);

  await client.registerSession({ session_id: "peer", cli_type: "fake", provider: "fake", name: "peer", status: "idle" });
  const sent = await client.sendMessage({ from_session_id: "peer", to_session_id: thread, kind: "question", body: "ping from peer" });
  assert.equal(sent.delivered, false, "no live channel: it waits in the inbox");

  // The Stop hook of a turn: reports turn_end, then hands back the inbox as a block decision.
  const stopInput = { session_id: thread, turn_id: "turn-1", cwd, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "done A" };
  const stop = await runScript(hookScript, ["Stop"], JSON.stringify(stopInput), env);
  assert.equal(stop.code, 0);
  const decision = JSON.parse(stop.out);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /ping from peer/);
  assert.match(decision.reason, new RegExp(sent.message.msg_id));
  const after = (await client.getInbox(thread, false)).messages.find((m) => m.msg_id === sent.message.msg_id);
  assert.equal(after.delivery_status, "acked");
  assert.equal(after.delivered_by, "hook_inbox");
  assert.equal((await client.getSession(thread)).status, "idle");

  // The continued turn's Stop (stop_hook_active) drains nothing, so it cannot loop.
  await client.sendMessage({ from_session_id: "peer", to_session_id: thread, kind: "question", body: "second" });
  const again = await runScript(hookScript, ["Stop"], JSON.stringify({ ...stopInput, stop_hook_active: true }), env);
  assert.equal(again.out, "");
});

test("the Stop hook registers a thread it has never seen, and PermissionRequest reports waiting_input", async (t) => {
  const { daemon, client } = await startDaemon(t);
  const env = hookEnv(daemon);
  const thread = "019a0000-0000-7000-8000-000000000002";
  await runScript(hookScript, ["Stop"], JSON.stringify({ session_id: thread, turn_id: "t", stop_hook_active: false, cwd: os.tmpdir() }), env);
  assert.equal((await client.getSession(thread)).status, "idle");
  await runScript(hookScript, ["PermissionRequest"], JSON.stringify({ session_id: thread }), env);
  assert.equal((await client.getSession(thread)).status, "waiting_input");
});

test("hooks fail open: daemon down, wrong token, and contract off all exit 0 with no output", async (t) => {
  const input = JSON.stringify({ session_id: "x", turn_id: "t", stop_hook_active: false });
  const down = await runScript(hookScript, ["Stop"], input, { ...process.env, AGENT_HUB_DAEMON_URL: "http://127.0.0.1:1", AGENT_HUB_DAEMON_TOKEN: "t" });
  assert.deepEqual([down.code, down.out], [0, ""]);

  const { daemon } = await startDaemon(t);
  const wrong = await runScript(hookScript, ["Stop"], input, hookEnv(daemon, { AGENT_HUB_DAEMON_TOKEN: "nope" }));
  assert.deepEqual([wrong.code, wrong.out], [0, ""]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-off-"));
  const off = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: false });
  await off.start();
  t.after(async () => {
    await off.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const offRun = await runScript(hookScript, ["Stop"], input, hookEnv(off));
  assert.deepEqual([offRun.code, offRun.out], [0, ""]);

  const garbage = await runScript(hookScript, ["Stop"], "not json", hookEnv(off));
  assert.deepEqual([garbage.code, garbage.out], [0, ""]);
});

test("notify.mjs reports agent-turn-complete as a turn_end, once per turn id, and ignores other events", async (t) => {
  const { daemon, client } = await startDaemon(t);
  const env = hookEnv(daemon);
  const thread = "019a0000-0000-7000-8000-000000000003";
  await client.registerSession({ session_id: thread, cli_type: "codex", provider: "codex", provider_session_id: thread, name: "codex-a", status: "running" });
  await client.registerSession({ session_id: "watcher", cli_type: "fake", provider: "fake", name: "watcher", status: "idle" });
  await client.subscribe({ subscriber: "watcher", session: thread, events: ["turn_end"] });

  const payload = JSON.stringify({ type: "agent-turn-complete", "thread-id": thread, "turn-id": "turn-9", cwd: os.tmpdir(), "last-assistant-message": "KIWI done" });
  await runScript(notifyScript, [payload], "", env);
  await runScript(notifyScript, [payload], "", env); // Codex re-running a notify, or notify plus Stop hook
  await runScript(notifyScript, [JSON.stringify({ type: "something-else", "thread-id": thread })], "", env);

  assert.equal((await client.getSession(thread)).status, "idle");
  const notices = (await client.getInbox("watcher", false)).messages.filter((m) => /finished a turn/.test(m.body));
  assert.equal(notices.length, 1, "one notice for one turn id");
  assert.match(notices[0].body, /KIWI done/);
});

// ---------------------------------------------------------------- the real codex binary, mock model

test("live-binary: an idle thread is woken by another agent's message, no polling, and the sender is told", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox();
  t.after(() => sb.cleanup());
  const app = await sb.startAppServer();
  t.after(() => app.close());
  const thread = await app.newIdleThread("hello");
  const { client } = await startDaemon(t, [createCodexChannels({ codexHome: sb.home })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({
    session_id: thread,
    cli_type: "codex",
    provider: "codex",
    provider_session_id: thread,
    name: "codex-idle",
    status: "idle",
    channel_type: "codex_queue",
    channel_endpoint: { app_server: app.url },
    human_attended: true,
  });

  const before = sb.mock.requests.length;
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-idle", kind: "question", body: "reply KIWI" });
  assert.equal(sent.delivered, true, sent.detail);
  assert.equal(sent.rung, "wake");
  assert.equal(sent.state, "idle");
  // The message reached the model as a new turn on the same thread.
  await app.waitNote((n) => n.method === "turn/completed");
  const seen = sb.mock.requests.slice(before);
  assert.equal(seen.length, 1);
  assert.match(seen[0].latest, /\[agent-hub\] message from sender/);
  assert.match(seen[0].latest, /reply KIWI/);
  // The sender is told it was delivered.
  const notice = await until(async () => (await client.getInbox("sender", false)).messages.find((m) => m.metadata?.notice === "delivered"), 5000, "delivered notice");
  assert.match(notice.body, /reached codex-idle via/);
});

// ---------------------------------------------------------------- review fixes: nothing is delivered that was not

const SPY = { command: process.execPath, args: [path.join(here, "fixtures", "spy-codex.mjs")] };

/** Route the spy codex's call log to a file this test owns. */
function spyLog(t, mode) {
  const log = path.join(os.tmpdir(), `agent-hub-spy-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  process.env.SPY_LOG = log;
  if (mode) process.env.SPY_MODE = mode;
  t.after(() => {
    delete process.env.SPY_LOG;
    delete process.env.SPY_MODE;
    fs.rmSync(log, { force: true });
  });
  return { calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

const THREAD = "019a0000-0000-7000-8000-0000000000aa";
const sessionOf = (url, over = {}) => ({ session_id: THREAD, provider_session_id: THREAD, cwd: os.tmpdir(), channel_endpoint: { app_server: url }, ...over });
const request = (session, mode = "queue") => ({ session, message: { msg_id: "m1", kind: "question", body: "b", from_session_id: "s" }, envelope: "env KIWI", mode });

test("regression: `codex queue` exits 0 for a thread no app-server holds, and that is NOT reported delivered", async (t) => {
  const spy = spyLog(t);
  const app = await startFakeAppServer({ loaded: [] }); // the thread exists on disk somewhere, but nothing loaded it
  t.after(() => app.close());
  const ch = createCodexChannels({ launch: SPY, requestTimeoutMs: 1000 });
  for (const op of ["deliver", "wake", "steer"]) {
    const r = await ch.ops[op].run(request(sessionOf(app.url), op === "steer" ? "steer" : "queue"));
    assert.equal(r.ok, false, `${op} must not report delivered`);
    assert.match(r.detail, /not loaded/);
    assert.notEqual(r.ambiguous, true);
  }
  assert.equal(spy.calls().length, 0, "codex queue was never run for an unloaded thread");
  assert.equal(app.sent("turn/start"), 0);
  assert.equal(app.sent("turn/steer"), 0);

  // With no app-server address at all, the thread cannot be shown loaded either: refused, nothing sent.
  const none = await ch.ops.deliver.run(request({ session_id: THREAD, provider_session_id: THREAD, channel_endpoint: null }));
  assert.equal(none.ok, false);
  assert.match(none.detail, /no app-server address/);
  assert.equal(spy.calls().length, 0);
});

test("regression, real binary: a thread on disk that no app-server holds gets no turn and is not reported delivered", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox();
  t.after(() => sb.cleanup());
  const a = await sb.startAppServer();
  const thread = await a.newIdleThread("hello");
  await a.close(); // the thread now exists only in the sandbox home
  await new Promise((r) => setTimeout(r, 500));
  const b = await sb.startAppServer(); // another app-server: up, but it did not load this thread
  t.after(() => b.close());
  const ch = createCodexChannels({ codexHome: sb.home, requestTimeoutMs: 5000 });
  const before = sb.mock.requests.length;
  const session = { session_id: thread, provider_session_id: thread, cwd: sb.work, channel_endpoint: { app_server: b.url } };
  for (const op of ["deliver", "wake"]) {
    const r = await ch.ops[op].run(request(session));
    assert.equal(r.ok, false, `${op} must not report delivered`);
  }
  await new Promise((r) => setTimeout(r, 3000));
  assert.equal(sb.mock.requests.length, before, "the model got no request");
});

test("a queued message that the app-server never takes up is ambiguous, not delivered", async (t) => {
  const spy = spyLog(t);
  const app = await startFakeAppServer({ loaded: [THREAD], status: "idle" });
  t.after(() => app.close());
  const ch = createCodexChannels({ launch: SPY, requestTimeoutMs: 1000, queueConfirmMs: 400 });
  const r = await ch.ops.deliver.run(request(sessionOf(app.url)));
  assert.equal(r.ok, false);
  assert.equal(r.ambiguous, true, "it may still run later, so the ladder must not treat it as lost or as delivered");
  assert.match(r.detail, /no new turn started/);
  assert.equal(spy.calls().length, 1);
  assert.deepEqual(spy.calls()[0].args.slice(0, 3), ["queue", "--thread", THREAD]);
});

test("live-binary: a message queued behind a running turn is confirmed once the app-server takes it up, and runs", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox({ slowMs: 4000 });
  t.after(() => sb.cleanup());
  const app = await sb.startAppServer();
  t.after(() => app.close());
  const thread = await app.newIdleThread("hello");
  const ch = createCodexChannels({ codexHome: sb.home });
  await app.rpc("turn/start", { threadId: thread, input: [{ type: "text", text: "SLOW work" }] });
  await app.waitNote((n) => n.method === "turn/started");
  const out = await ch.ops.deliver.run(request({ session_id: thread, provider_session_id: thread, cwd: sb.work, channel_endpoint: { app_server: app.url } }));
  assert.equal(out.ok, true, out.detail);
  assert.equal(out.mode, "queue");
  await until(() => sb.mock.requests.some((r) => r.latest === "env KIWI"), 30_000, "the queued message to reach the model");
});

test("regression: turn/start refused (thread not found) is not delivered, and does not fall back to codex queue", async (t) => {
  const spy = spyLog(t);
  const app = await startFakeAppServer({ loaded: [THREAD], status: "idle", turnStart: "not-found" });
  t.after(() => app.close());
  const ch = createCodexChannels({ launch: SPY, requestTimeoutMs: 1000 });
  const r = await ch.ops.wake.run(request(sessionOf(app.url)));
  assert.equal(r.ok, false);
  assert.notEqual(r.ambiguous, true, "a refusal changed nothing");
  assert.match(r.detail, /thread not found/);
  assert.equal(app.sent("turn/start"), 1);
  assert.equal(spy.calls().length, 0, "no codex queue fallback");
});

test("regression: a turn/start that times out or loses the connection is ambiguous, and never retried through codex queue", async (t) => {
  const spy = spyLog(t);
  for (const turnStart of ["silent", "hangup"]) {
    const app = await startFakeAppServer({ loaded: [THREAD], status: "idle", turnStart });
    const ch = createCodexChannels({ launch: SPY, requestTimeoutMs: 400 });
    const r = await ch.ops.wake.run(request(sessionOf(app.url)));
    await app.close();
    assert.equal(r.ok, false, turnStart);
    assert.equal(r.ambiguous, true, `${turnStart}: the turn may have started`);
    assert.match(r.detail, /outcome unknown/);
  }
  assert.equal(spy.calls().length, 0, "no second route, so no duplicate turn");
});

test("through the daemon: a refused turn/start leaves the message queued with the reason, not delivered", async (t) => {
  const spy = spyLog(t);
  const app = await startFakeAppServer({ loaded: [THREAD], status: "idle", turnStart: "not-found" });
  t.after(() => app.close());
  const { client } = await startDaemon(t, [createCodexChannels({ launch: SPY, requestTimeoutMs: 1000 })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({
    session_id: THREAD,
    cli_type: "codex",
    provider: "codex",
    provider_session_id: THREAD,
    name: "codex-x",
    status: "idle",
    channel_type: "codex_queue",
    channel_endpoint: { app_server: app.url },
    human_attended: true,
  });
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-x", kind: "question", body: "hello" });
  assert.equal(sent.delivered, false);
  assert.equal(sent.rung, "inbox");
  assert.match(sent.detail, /thread not found/);
  assert.equal(spy.calls().length, 0);
  const row = (await client.getInbox(THREAD, false)).messages.find((m) => m.msg_id === sent.message.msg_id);
  assert.equal(row.delivery_status, "queued");
});

test("a resume that shows no turn in time is ambiguous and its process is killed, not orphaned", async (t) => {
  spyLog(t, "hang");
  const pids = [];
  const ch = createCodexChannels({ launch: SPY, resumeStartTimeoutMs: 600, onResumeSpawn: (pid) => pids.push(pid) });
  const r = await ch.ops.resume.run(request({ session_id: THREAD, provider_session_id: THREAD, cwd: os.tmpdir() }));
  assert.equal(r.ok, false);
  assert.equal(r.ambiguous, true);
  assert.match(r.detail, /killed pid/);
  assert.equal(pids.length, 1);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await until(() => !alive(pids[0]), 10_000, "the hung codex exec to be killed");
});

test("the Stop hook acks in parallel and ends inside its 15 s timeout even when the daemon is slow", async (t) => {
  const acks = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const reply = (obj, delay = 0) => setTimeout(() => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(obj)), delay);
      if (req.url === "/v1/notify") return reply({ ok: true });
      if (/\/drain$/.test(req.url)) {
        return reply({ messages: Array.from({ length: 8 }, (_, i) => ({ msg_id: `m${i}`, envelope: `envelope ${i}` })) });
      }
      const m = /\/messages\/([^/]+)\/ack$/.exec(req.url);
      if (m) {
        acks.push(m[1]);
        return reply({ ok: true }, 2500); // sequential: 8 x 2.5 s = 20 s, past the hook timeout
      }
      reply({});
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => (server.closeAllConnections?.(), server.close(r))));
  const env = { ...process.env, AGENT_HUB_DAEMON_URL: `http://127.0.0.1:${server.address().port}`, AGENT_HUB_DAEMON_TOKEN: TOKEN };
  const started = Date.now();
  const out = await runScript(hookScript, ["Stop"], JSON.stringify({ session_id: THREAD, turn_id: "t", stop_hook_active: false }), env);
  const took = Date.now() - started;
  assert.equal(out.code, 0);
  assert.equal(JSON.parse(out.out).decision, "block");
  assert.equal(acks.length, 8, "every message was acked");
  assert.ok(took < 9000, `the hook took ${took} ms; acks must run in parallel`);
});

test("installer: a malformed config anywhere means nothing is written anywhere", () => {
  const make = () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-install-bad-"));
    fs.mkdirSync(path.join(home, ".codex"));
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "x"\n');
    return home;
  };
  const snapshot = (home) => {
    const out = {};
    const walk = (d) =>
      fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : (out[path.relative(home, path.join(d, e.name))] = fs.readFileSync(path.join(d, e.name), "utf8"))));
    walk(home);
    return out;
  };
  const cases = [
    ["codex hooks.json is malformed JSON", (h) => fs.writeFileSync(path.join(h, ".codex", "hooks.json"), "{ not json")],
    ["antigravity hooks.json is malformed JSON", (h) => fs.writeFileSync(path.join(h, ".gemini", "config", "hooks.json"), "{ not json")],
    ["codex hooks.json has the wrong shape", (h) => fs.writeFileSync(path.join(h, ".codex", "hooks.json"), JSON.stringify({ hooks: [] }))],
    ["an unrelated config (mcp_config.json) is malformed", (h) => fs.writeFileSync(path.join(h, ".gemini", "config", "mcp_config.json"), "{ nope")],
  ];
  for (const [name, breakIt] of cases) {
    const home = make();
    try {
      breakIt(home);
      const before = snapshot(home);
      assert.throws(() => syncCliConfigs({ home, apply: true, hooks: true }), /hooks file|not valid JSON/, name);
      assert.deepEqual(snapshot(home), before, `${name}: no file was written, no backup made`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("live-binary: a running turn receives a message (steer), and the turn still ends once", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox({ slowMs: 6000 });
  t.after(() => sb.cleanup());
  const app = await sb.startAppServer();
  t.after(() => app.close());
  const thread = await app.newIdleThread("hello");
  const { client } = await startDaemon(t, [createCodexChannels({ codexHome: sb.home })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({
    session_id: thread,
    cli_type: "codex",
    provider: "codex",
    provider_session_id: thread,
    name: "codex-busy",
    status: "running",
    channel_type: "codex_queue",
    channel_endpoint: { app_server: app.url },
    human_attended: true,
  });

  await app.rpc("turn/start", { threadId: thread, input: [{ type: "text", text: "SLOW work" }] });
  await app.waitNote((n) => n.method === "turn/started");
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-busy", kind: "steer", body: "STEER-ME now", mode: "steer" });
  assert.equal(sent.delivered, true, sent.detail);
  assert.equal(sent.state, "running");
  assert.equal(sent.rung, "steer");
  assert.equal(sent.mode_used, "steer");
  await app.waitNote((n) => n.method === "turn/completed");
  const last = sb.mock.requests.at(-1);
  assert.ok(last.user.some((u) => /STEER-ME now/.test(u)), "the steered text reached the model inside the running turn");
  assert.equal(app.notes.filter((n) => n.method === "turn/started").length, 1, "one turn, not a second one");
});

test("live-binary: a stopped thread is resumed under the same thread id, and a second message does not resume it again", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox();
  t.after(() => sb.cleanup());
  const app = await sb.startAppServer();
  const thread = await app.newIdleThread("hello");
  await app.close(); // nothing holds the thread any more: it is stopped
  await new Promise((r) => setTimeout(r, 500));

  const spawned = [];
  t.after(() => spawned.forEach((pid) => killTree(pid)));
  const { client } = await startDaemon(t, [createCodexChannels({ codexHome: sb.home, onResumeSpawn: (pid) => spawned.push(pid) })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({
    session_id: thread,
    cli_type: "codex",
    provider: "codex",
    provider_session_id: thread,
    name: "codex-stopped",
    status: "stopped",
    cwd: sb.work,
    channel_type: "codex_queue",
    human_attended: false,
  });

  const before = sb.mock.requests.length;
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-stopped", kind: "question", body: "wake up PEAR" });
  assert.equal(sent.delivered, true, sent.detail);
  assert.equal(sent.rung, "resume");
  assert.equal(sent.state, "stopped");
  const row = await client.getSession(thread);
  assert.equal(row.session_id, thread, "same session row");
  assert.equal(row.provider_session_id, thread, "same thread id");
  assert.ok(row.adapter_pid > 0, "the resumed process is recorded, so the next message does not resume again");

  await until(() => sb.mock.requests.length > before, 30_000, "the resumed turn to reach the model");
  assert.match(sb.mock.requests.at(-1).latest, /wake up PEAR/);
  // The rollout of the original thread now holds the resumed turn: same id, not a copy.
  const rollouts = [];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : rollouts.push(path.join(d, e.name))));
  walk(path.join(sb.home, "sessions"));
  const mine = rollouts.filter((f) => f.includes(thread));
  assert.equal(mine.length, 1, "exactly one rollout carries this thread id");
  await until(() => fs.readFileSync(mine[0], "utf8").includes("wake up PEAR"), 15_000, "the resumed message in the original rollout");
  assert.equal(rollouts.filter((f) => fs.readFileSync(f, "utf8").includes("wake up PEAR")).length, 1, "no other thread received it");
});

test("live-binary: notify and the Stop hook report to the daemon, and the Stop hook drains the inbox into the thread", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox({ topLevel: `notify = ["node", ${JSON.stringify(notifyScript.replace(/\\/g, "/"))}]` });
  t.after(() => sb.cleanup());
  const { daemon, client } = await startDaemon(t); // no provider channels: delivery can only be the inbox
  const hookCmd = (ev) => [{ hooks: [{ type: "command", command: `node "${hookScript.replace(/\\/g, "/")}" ${ev}`, timeout: 30 }] }];
  fs.writeFileSync(path.join(sb.home, "hooks.json"), JSON.stringify({ hooks: { SessionStart: hookCmd("SessionStart"), Stop: hookCmd("Stop") } }));
  const env = { ...sb.env, ...hookEnv(daemon) };
  const spawned = [];
  t.after(() => spawned.forEach((pid) => killTree(pid)));
  const codex = (args) =>
    new Promise((resolve) => {
      const l = resolveCodexLaunch();
      const p = spawn(l.command, [...l.args, ...args], { env, cwd: sb.work, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      spawned.push(p.pid);
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      p.on("close", () => resolve(out));
      p.stdin.end();
    });

  // Turn 1: a thread nobody at the hub started. SessionStart registers it; notify and Stop report its turn end.
  const out1 = await codex(["exec", "--json", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "say APPLE"]);
  const thread = JSON.parse(out1.split("\n").find((l) => l.includes("thread.started"))).thread_id;
  const reg = await until(async () => {
    const s = await client.getSession(thread).catch(() => null);
    return s && s.status === "idle" ? s : null;
  }, 15_000, "the thread to be registered and idle");
  assert.equal(reg.provider, "codex");
  assert.equal(reg.channel_type, "codex_queue");

  // A message for it waits in the inbox; a watcher subscribed to its turn ends.
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({ session_id: "watcher", cli_type: "fake", provider: "fake", name: "watcher", status: "idle" });
  await client.subscribe({ subscriber: "watcher", session: thread, events: ["turn_end"] });
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: thread, kind: "question", body: "inbox PEAR" });
  assert.equal(sent.delivered, false);

  // Turn 2 (resumed by hand): its Stop hook hands the inbox to Codex as the continuation prompt.
  const before = sb.mock.requests.length;
  await codex(["exec", "resume", "--json", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", thread, "continue"]);
  const seen = sb.mock.requests.slice(before).map((r) => r.latest);
  assert.ok(seen.some((m) => /inbox PEAR/.test(m) && /hook_prompt/.test(m)), `the drained message reached the model: ${JSON.stringify(seen)}`);
  const row = (await client.getInbox(thread, false)).messages.find((m) => m.msg_id === sent.message.msg_id);
  assert.equal(row.delivery_status, "acked");
  assert.equal(row.delivered_by, "hook_inbox");
  // notify and the Stop hook both reported that turn, and the watcher heard about it once.
  await new Promise((r) => setTimeout(r, 1500));
  const notices = (await client.getInbox("watcher", false)).messages.filter((m) => /finished a turn/.test(m.body));
  assert.equal(notices.length, 1, `one turn_end notice per turn, got ${notices.length}`);
});

// ---------------------------------------------------------------- a hand-started TUI, confirm(), cancellation

const handStarted = (over = {}) => ({
  session_id: THREAD,
  provider_session_id: THREAD,
  cwd: os.tmpdir(),
  channel_type: "codex_queue",
  channel_endpoint: { thread_id: THREAD, pid: process.pid },
  ...over,
});

test("re-audit 2b F4: a thread running in a `codex exec resume` the hub started is not described as a hand-started TUI", async (t) => {
  const spy = spyLog(t);
  const ch = createCodexChannels({ launch: SPY });
  const resumed = handStarted({ channel_endpoint: { thread_id: THREAD, pid: 4242, exec_pid: 4242, reply_relay: true } });
  for (const op of ["wake", "deliver", "steer"]) {
    const r = await ch.ops[op].run(request(resumed, op === "steer" ? "steer" : "queue"));
    assert.equal(r.ok, false, op);
    assert.doesNotMatch(r.detail, /TUI/, op);
    assert.match(r.detail, /running a turn in a `codex exec resume` the hub started \(pid 4242\).*delivered by the next resume once that turn ends/, op);
  }
  // A TUI that registers later records its own pid: it is described as a TUI again.
  const tui = await ch.ops.wake.run(request(handStarted({ channel_endpoint: { thread_id: THREAD, pid: 5151, exec_pid: 4242 } })));
  assert.match(tui.detail, /hand-started Codex TUI/);
  assert.equal(spy.calls().length, 0);
});

test("a hand-started Codex TUI (a pid, no app-server) is reported as a capability gap, with what to do about it", async (t) => {
  const spy = spyLog(t);
  const ch = createCodexChannels({ launch: SPY });
  for (const op of ["wake", "deliver", "steer"]) {
    const r = await ch.ops[op].run(request(handStarted(), op === "steer" ? "steer" : "queue"));
    assert.equal(r.ok, false, op);
    assert.match(r.detail, /cannot wake an idle hand-started Codex TUI/, op);
    assert.match(r.detail, /delivered on its next turn/, op);
    assert.match(r.detail, /codex --remote ws:\/\/127\.0\.0\.1:<port>/, "it says how to make the session wakeable");
  }
  assert.equal(spy.calls().length, 0, "nothing was sent to a thread that cannot be woken");

  // Not the gap: a session launched attached (it carries its app-server address), and a hub-held ACP agent.
  const attached = await createCodexChannels({ launch: SPY, requestTimeoutMs: 300 }).ops.wake.run(request(handStarted({ channel_endpoint: { app_server: "ws://127.0.0.1:1" } })));
  assert.doesNotMatch(attached.detail, /hand-started/);
  for (const channel_type of ["acp_prompt", "acp_steer"]) {
    const acp = await ch.ops.wake.run(request(handStarted({ channel_type })));
    assert.doesNotMatch(acp.detail, /hand-started/, `${channel_type}: a hub-started agent is never reported as a hand-started TUI`);
  }
});

test("through the daemon, the sender of a message to a hand-started TUI is told it will be delivered on the next turn", async (t) => {
  spyLog(t);
  const { client } = await startDaemon(t, [createCodexChannels({ launch: SPY })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({
    session_id: THREAD,
    cli_type: "codex",
    provider: "codex",
    provider_session_id: THREAD,
    name: "codex-tui",
    status: "idle",
    adapter_pid: process.pid, // alive: the hook recorded it
    channel_type: "codex_queue",
    channel_endpoint: { thread_id: THREAD, pid: process.pid },
    human_attended: true,
  });
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-tui", kind: "question", body: "are you there" });
  assert.equal(sent.delivered, false);
  assert.equal(sent.rung, "inbox");
  assert.match(sent.detail, /cannot wake an idle hand-started Codex TUI/);
  assert.match(sent.detail, /delivered on its next turn/);
  const row = (await client.getInbox(THREAD, false)).messages.find((m) => m.msg_id === sent.message.msg_id);
  assert.equal(row.delivery_status, "queued", "kept, not dropped: its Stop hook delivers it");
  assert.match(row.delivery_detail, /next turn/);
});

// ---------------------------------------------------------------- M2: the pid a hook registers

test("the hook registers the Codex process, not the short-lived launcher it runs under (audit round 2, M2)", () => {
  const chain = [
    { pid: 111, ppid: 222, name: "cmd.exe", cmd: 'cmd.exe /c node "C:/hooks/codex/hook.mjs" Stop' },
    { pid: 222, ppid: 333, name: "codex.exe", cmd: "codex.exe" },
    { pid: 333, ppid: 444, name: "powershell.exe", cmd: "pwsh" },
  ];
  assert.equal(codexOwnerPid(chain), 222, "the nearest ancestor that is codex itself");
  assert.equal(codexOwnerPid([{ pid: 5, ppid: 6, name: "node.exe", cmd: "node C:/npm/node_modules/@openai/codex/bin/codex.js" }, { pid: 6, ppid: 7, name: "cmd.exe", cmd: "" }]), 5, "the npm shim runs codex under node");
  assert.equal(codexOwnerPid([{ pid: 8, ppid: 9, name: "node.exe", cmd: 'node "C:/repo/hooks/codex/hook.mjs" Stop' }]), null, "the hook itself is not codex");
  assert.equal(codexOwnerPid([{ pid: 1, ppid: 0, name: "bash", cmd: "bash" }]), null, "no codex in the chain: no pid, which the daemon reads as unknown, not dead");
  assert.equal(codexOwnerPid([]), null);

  // Reading the chain: one `ps` per hop on POSIX, one PowerShell call on Windows.
  const ps = { 300: "200 bash -bash", 200: "100 codex /usr/bin/codex --foo", 100: "1 init init" };
  const posix = ancestorChain(300, { platform: "linux", run: (_cmd, args) => ps[args[3]] ?? "" });
  assert.deepEqual(posix.map((p) => [p.pid, p.name]), [[300, "bash"], [200, "codex"], [100, "init"]]);
  assert.equal(codexOwnerPid(posix), 200);
  const win = ancestorChain(300, { platform: "win32", run: () => ["300|200|cmd.exe|cmd /c x", "200|100|codex.exe|codex.exe", ""].join(String.fromCharCode(13, 10)) });
  assert.equal(codexOwnerPid(win), 200);
  assert.deepEqual(ancestorChain(300, { platform: "linux", run: () => { throw new Error("no ps"); } }), [], "an unreadable process table is an empty chain");
});

test("a hand-started TUI whose hook ran under a launcher that has exited is still live, so its sender is told 'next turn', not 'not running'", async (t) => {
  spyLog(t);
  const { daemon, client } = await startDaemon(t, [createCodexChannels({ launch: SPY })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  // The long-lived process standing for the Codex TUI, and a short-lived launcher that runs the hook and exits.
  const tui = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" });
  t.after(() => tui.kill());
  const thread = "019a0000-0000-7000-8000-0000000000ee";
  const env = hookEnv(daemon, { AGENT_HUB_CODEX_PID: String(tui.pid) });
  delete env.AGENT_HUB_AGENT_ID; // a person's session
  const launcher = spawn(process.execPath, ["-e", `
    const { spawnSync } = require("node:child_process");
    const r = spawnSync(process.execPath, [${JSON.stringify(hookScript)}, "SessionStart"], { input: ${JSON.stringify(JSON.stringify({ session_id: thread, cwd: os.tmpdir() }))}, env: process.env });
    console.log("launcher pid " + process.pid + " hook exit " + r.status);
  `], { env, stdio: ["ignore", "pipe", "inherit"] });
  let launched = "";
  launcher.stdout.on("data", (d) => (launched += d));
  await new Promise((r) => launcher.once("exit", r));
  const launcherPid = Number(/launcher pid (\d+)/.exec(launched)?.[1]);
  assert.ok(launcherPid > 0 && launcherPid !== tui.pid, launched);

  const row = await client.getSession(thread);
  assert.equal(row.adapter_pid, tui.pid, "the owning process is registered");
  assert.equal(row.channel_endpoint.pid, tui.pid);
  assert.notEqual(row.adapter_pid, launcherPid, "not the launcher, which is gone by now");

  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: thread, kind: "question", body: "are you there" });
  assert.equal(sent.delivered, false);
  assert.notEqual(sent.state, "stopped", "a live TUI is not reported as stopped");
  assert.match(sent.detail, /delivered on its next turn/);
  assert.doesNotMatch(sent.detail, /not running/);
  assert.equal((await client.getInbox(thread, false)).messages.find((m) => m.msg_id === sent.message.msg_id).delivery_status, "queued", "kept for its Stop hook");

  // And with no Codex process recognisable at all, no pid is registered (unknown), never the launcher's.
  delete env.AGENT_HUB_CODEX_PID;
  const thread2 = "019a0000-0000-7000-8000-0000000000ef";
  await runScript(hookScript, ["SessionStart"], JSON.stringify({ session_id: thread2, cwd: os.tmpdir() }), env);
  const row2 = await client.getSession(thread2);
  assert.ok(!row2.adapter_pid, "no recognisable codex ancestor: no pid");
});

test("regression: AGENT_HUB_CODEX_APP_SERVER set for another TUI does not get a live plain TUI's thread resumed; a dead one still is", async (t) => {
  const spy = spyLog(t);
  const app = await startFakeAppServer({ loaded: [] }); // the configured app-server holds some other thread
  t.after(() => app.close());
  const before = process.env.AGENT_HUB_CODEX_APP_SERVER;
  process.env.AGENT_HUB_CODEX_APP_SERVER = app.url;
  t.after(() => (before === undefined ? delete process.env.AGENT_HUB_CODEX_APP_SERVER : (process.env.AGENT_HUB_CODEX_APP_SERVER = before)));
  const resumed = [];
  const { client } = await startDaemon(t, [createCodexChannels({ launch: SPY, requestTimeoutMs: 1000, resumeStartTimeoutMs: 400, onResumeSpawn: (pid) => resumed.push(pid) })]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  const register = (thread, name, pid) =>
    client.registerSession({
      session_id: thread,
      cli_type: "codex",
      provider: "codex",
      provider_session_id: thread,
      name,
      cwd: os.tmpdir(),
      status: "idle",
      adapter_pid: pid,
      channel_type: "codex_queue",
      channel_endpoint: { thread_id: thread, pid }, // a plain `codex` TUI: its hook saw no app-server address
      human_attended: false, // started from a hub agent's shell (AGENT_HUB_AGENT_ID set): an attended one is never resumed anyway
    });

  const live = "019a0000-0000-7000-8000-0000000000c1";
  await register(live, "codex-live", process.pid);
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-live", kind: "question", body: "hi" });
  assert.equal(sent.delivered, false);
  assert.notEqual(sent.state, "stopped", "a live TUI is not stopped because an unrelated app-server has not loaded its thread");
  assert.match(sent.detail, /delivered on its next turn/);
  assert.equal(resumed.length, 0, "no `codex exec resume` beside the TUI that holds the thread");
  assert.ok(!spy.calls().some((c) => c.args.includes("resume")));
  assert.equal((await client.getInbox(live, false)).messages.find((m) => m.msg_id === sent.message.msg_id).delivery_status, "queued");

  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => gone.once("exit", r));
  const dead = "019a0000-0000-7000-8000-0000000000c2";
  await register(dead, "codex-dead", gone.pid);
  await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-dead", kind: "question", body: "hi" });
  await until(() => spy.calls().some((c) => c.args.includes("resume") && c.args.includes(dead)), 10_000, "a stopped thread to be resumed");
});

test("confirm(): a message is delivered when the thread's rollout holds its msg_id, from the registered path or CODEX_HOME/sessions", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-confirm-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ch = createCodexChannels({ codexHome: home });
  assert.equal(typeof ch.confirm, "function");
  const msg = (id) => ({ msg_id: id, body: "b" });

  // the path the SessionStart hook registered (a large file: the id sits past the first chunk)
  const registered = path.join(home, "registered.jsonl");
  fs.writeFileSync(registered, `${"x".repeat(2_500_000)}\n{"text":"[agent-hub] message from a msg_id=m-found kind=question"}\n`);
  const s1 = handStarted({ channel_endpoint: { transcript_path: registered } });
  assert.equal(await ch.confirm(s1, msg("m-found")), true);
  assert.equal(await ch.confirm(s1, msg("m-other")), false, "no evidence is false, never a guess");
  assert.equal(await ch.confirm(s1, msg("m-fou")), false, "a prefix of an id is not the id");

  // a token that straddles the 1 MiB read boundary is found whole, and a longer id is not a match
  const split = path.join(home, "split.jsonl");
  fs.writeFileSync(split, `${"x".repeat(1_048_576 - 5)}msg_id=m-split\nrest\n`);
  const s2 = handStarted({ channel_endpoint: { transcript_path: split } });
  assert.equal(await ch.confirm(s2, msg("m-split")), true);
  assert.equal(await ch.confirm(s2, msg("m-spl")), false);

  // found under CODEX_HOME/sessions by thread id
  const day = path.join(home, "sessions", "2026", "12", "03");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-03T01-02-03-${THREAD}.jsonl`), '{"text":"x msg_id=m-walk y"}\n');
  assert.equal(await ch.confirm(handStarted(), msg("m-walk")), true);
  assert.equal(await ch.confirm(handStarted({ session_id: "other", provider_session_id: "other" }), msg("m-walk")), false, "another thread's rollout does not count");
  // nothing to read and no app-server: false, not a throw
  assert.equal(await createCodexChannels({ codexHome: path.join(home, "none") }).confirm(handStarted(), msg("m1")), false);
});

test("confirm() through an app-server turn list when there is no rollout to read", async (t) => {
  const app = await startFakeAppServer({
    loaded: [THREAD],
    turns: [{ id: "t1", items: [{ type: "userMessage", content: [{ type: "text", text: "[agent-hub] message msg_id=m-turn kind=question" }] }] }],
  });
  t.after(() => app.close());
  const ch = createCodexChannels({ codexHome: path.join(os.tmpdir(), "agent-hub-no-home"), requestTimeoutMs: 1000 });
  const s = handStarted({ channel_endpoint: { app_server: app.url } });
  assert.equal(await ch.confirm(s, { msg_id: "m-turn", body: "" }), true);
  assert.equal(await ch.confirm(s, { msg_id: "m-nope", body: "" }), false);
});

test("live-binary: confirm() reports a resumed message delivered once its turn is in the thread's rollout", { skip: NO_CODEX ?? false }, async (t) => {
  const sb = await createSandbox();
  t.after(() => sb.cleanup());
  const app = await sb.startAppServer();
  const thread = await app.newIdleThread("hello");
  await app.close();
  await new Promise((r) => setTimeout(r, 500));
  const spawned = [];
  t.after(() => spawned.forEach((pid) => killTree(pid)));
  const channels = createCodexChannels({ codexHome: sb.home, onResumeSpawn: (pid) => spawned.push(pid) });
  const { client } = await startDaemon(t, [channels]);
  await client.registerSession({ session_id: "sender", cli_type: "fake", provider: "fake", name: "sender", status: "idle" });
  await client.registerSession({ session_id: thread, cli_type: "codex", provider: "codex", provider_session_id: thread, name: "codex-c", status: "stopped", cwd: sb.work, channel_type: "codex_queue", human_attended: false });
  const sent = await client.sendMessage({ from_session_id: "sender", to_session_id: "codex-c", kind: "question", body: "confirm me" });
  assert.equal(sent.delivered, true, sent.detail);
  const session = await client.getSession(thread);
  await until(() => channels.confirm(session, sent.message), 30_000, "the resumed message to appear in the rollout");
  assert.equal(await channels.confirm(session, { msg_id: "never-sent", body: "" }), false);
});

test("an op cancelled by the engine's signal stops its work and reports ambiguous", async (t) => {
  const spy = spyLog(t, "hang");
  const app = await startFakeAppServer({ loaded: [THREAD], status: "idle", turnStart: "silent" });
  t.after(() => app.close());
  const ch = createCodexChannels({ launch: SPY, requestTimeoutMs: 30_000, resumeStartTimeoutMs: 60_000 });

  // a turn/start that never answers is abandoned when the signal fires, long before its own timeout
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 300);
  const started = Date.now();
  const wake = await ch.ops.wake.run({ ...request(sessionOf(app.url)), signal: ctl.signal });
  assert.equal(wake.ok, false);
  assert.equal(wake.ambiguous, true);
  assert.ok(Date.now() - started < 5000, "it did not wait for the request timeout");

  // a resume is killed, not left running
  const pids = [];
  const ch2 = createCodexChannels({ launch: SPY, resumeStartTimeoutMs: 60_000, onResumeSpawn: (pid) => pids.push(pid) });
  const ctl2 = new AbortController();
  setTimeout(() => ctl2.abort(), 400);
  const resumed = await ch2.ops.resume.run({ ...request({ session_id: THREAD, provider_session_id: THREAD, cwd: os.tmpdir() }), signal: ctl2.signal });
  assert.equal(resumed.ok, false);
  assert.equal(resumed.ambiguous, true);
  assert.match(resumed.detail, /cancelled/);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await until(() => !alive(pids[0]), 10_000, "the cancelled codex exec to be killed");
  assert.equal(spy.calls().length, 1);
});

test("the hooks register the rollout path and, when set, the app-server address a `codex --remote` TUI is attached to", async (t) => {
  const { daemon, client } = await startDaemon(t);
  const thread = "019a0000-0000-7000-8000-0000000000bb";
  const env = hookEnv(daemon, { AGENT_HUB_CODEX_APP_SERVER: "ws://127.0.0.1:18791" });
  await runScript(hookScript, ["SessionStart"], JSON.stringify({ session_id: thread, cwd: os.tmpdir(), transcript_path: "C:/x/rollout-1.jsonl" }), env);
  const s = await client.getSession(thread);
  assert.equal(s.channel_endpoint.transcript_path, "C:/x/rollout-1.jsonl");
  assert.equal(s.channel_endpoint.app_server, "ws://127.0.0.1:18791");

  // notify.mjs registers a thread it has never seen the same way
  const t2 = "019a0000-0000-7000-8000-0000000000cc";
  await runScript(notifyScript, [JSON.stringify({ type: "agent-turn-complete", "thread-id": t2, "turn-id": "x", cwd: os.tmpdir() })], "", env);
  assert.equal((await client.getSession(t2)).channel_endpoint.app_server, "ws://127.0.0.1:18791");

  // and a plain TUI registers none, which is what makes it a capability gap
  const t3 = "019a0000-0000-7000-8000-0000000000dd";
  await runScript(hookScript, ["SessionStart"], JSON.stringify({ session_id: t3, cwd: os.tmpdir() }), hookEnv(daemon));
  assert.equal((await client.getSession(t3)).channel_endpoint.app_server, undefined);
});

// ---------------------------------------------------------------- BLOCKED

test("BLOCKED: a Codex turn on the real ChatGPT account (usage limit until 8 Dec 2026)", { skip: "BLOCKED (usage limit): the Codex/ChatGPT account refuses model turns until 8 Dec 2026. Not passed. To run it then: `codex exec --skip-git-repo-check \"say APPLE\"` in a throwaway dir must print thread.started and an agent_message, and the live-binary tests above re-run with the sandbox config pointing at the real provider (copy auth.json into a sandbox CODEX_HOME)." }, () => {});

test("F6: an AGENT_HUB_CODEX_BIN that is a plain .cmd is refused as not started, never ambiguous (Node throws EINVAL synchronously)", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cmd = path.join(dir, "codex.cmd");
  fs.writeFileSync(cmd, "@echo off\r\necho hi\r\n");
  const ch = createCodexChannels({ launch: { command: cmd, args: [] }, resumeStartTimeoutMs: 5000 });
  const r = await ch.ops.resume.run(request({ session_id: "t-cmd", provider_session_id: "t-cmd", cwd: dir }));
  assert.equal(r.ok, false);
  assert.notEqual(r.ambiguous, true);
  assert.match(r.detail, /could not be started \(.*\.cmd or \.bat file.*\); nothing was started/s);
  assert.equal(r.permanent, true, "audit round 8 F2: a refusal that cannot change is not retried");
});

// PR #44 review: only a .cmd that is there and is not an npm shim is refused for good. One that is not installed yet, or an
// npm shim whose script is missing part way through an install or upgrade, can start a moment later: retried, not final.
test("PR #44 review: a codex .cmd that is missing or half installed is not a final refusal", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, "not-installed-yet.cmd");
  const halfInstalled = path.join(dir, "half.cmd");
  fs.writeFileSync(halfInstalled, ["@echo off", '"%_prog%" "%dp0%\\node_modules\\gone\\cli.js" %*', ""].join("\r\n"));
  for (const cmd of [missing, halfInstalled]) {
    const ch = createCodexChannels({ launch: { command: cmd, args: [] }, resumeStartTimeoutMs: 5000 });
    const r = await ch.ops.resume.run(request({ session_id: "t-cmd", provider_session_id: "t-cmd", cwd: dir }));
    assert.equal(r.ok, false);
    assert.notEqual(r.ambiguous, true);
    assert.match(r.detail, /nothing was started/);
    assert.notEqual(r.permanent, true, cmd);
  }
});

// Audit round 10 (round 8 nit): `codex queue` takes the message only as `--message <TEXT>`, so one over the Windows
// command-line limit could not start (spawn ENAMETOOLONG, reported as "codex queue exited null"). It is now declined
// before anything starts, with the reason, and waits for the Stop hook or `exec resume` (stdin).
test("deliver declines a message too long for `codex queue --message`, says why, and starts nothing", async (t) => {
  const spy = spyLog(t);
  const app = await startFakeAppServer({ loaded: [THREAD], status: "idle" });
  t.after(() => app.close());
  const ch = createCodexChannels({ launch: SPY, requestTimeoutMs: 1000, queueConfirmMs: 400 });
  // Over 128 KiB of UTF-8 too, so it is declined on Linux and macOS (per-argument limit) as well as on Windows.
  const envelope = "[agent-hub] msg_id=big\n" + "naïve ✓ 日本語 🚀 \"q\"\r\n".repeat(7000);
  assert.ok(Buffer.byteLength(envelope) > 131_072);
  assert.ok(envelope.length > 32_767);
  const r = await ch.ops.deliver.run({ ...request(sessionOf(app.url)), envelope });
  assert.equal(r.ok, false);
  assert.notEqual(r.ambiguous, true, "nothing was started, so nothing may have arrived");
  assert.notEqual(r.permanent, true, "the Stop hook or a resume can still deliver it");
  assert.match(r.detail, /too long for the command line `codex queue --message` needs/);
  assert.equal(spy.calls().length, 0, "codex queue was not run");
});

test("audit 16 O3: the resume rung and the rollout lookup use the CODEX_HOME the session's provider is configured with", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-o3-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const homeB = path.join(dir, "home-b");
  const daemonHome = path.join(dir, "home-daemon");
  fs.mkdirSync(homeB);
  fs.mkdirSync(daemonHome);
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ providers: { "codex-b": { command: "codex-acp", env: { CODEX_HOME: homeB } } } }));
  // A `codex exec resume` stand-in that records the CODEX_HOME it was started with and shows a turn starting.
  const seen = path.join(dir, "homes.log");
  const fake = path.join(dir, "fake-codex.mjs");
  fs.writeFileSync(
    fake,
    [
      'import fs from "node:fs";',
      `fs.appendFileSync(${JSON.stringify(seen)}, (process.env.CODEX_HOME ?? "") + "\\n");`,
      "const thread = process.argv.at(-2);",
      "process.stdin.resume();",
      'process.stdin.on("end", () => {',
      '  console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));',
      '  console.log(JSON.stringify({ type: "turn.started" }));',
      "  setTimeout(() => process.exit(0), 50);",
      "});",
    ].join("\n"),
  );
  const saved = { AGENT_HUB_CONFIG: process.env.AGENT_HUB_CONFIG, CODEX_HOME: process.env.CODEX_HOME };
  process.env.AGENT_HUB_CONFIG = cfg;
  process.env.CODEX_HOME = daemonHome;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  const ch = createCodexChannels({ launch: { command: process.execPath, args: [fake] }, resumeStartTimeoutMs: 15_000 });
  // A session the hub started registers as `acp-codex`; one the person's own Codex hook registered, as `codex`.
  const session = (provider, cli_type = "acp-codex") => ({ session_id: THREAD, cli_type, provider_session_id: THREAD, provider, cwd: os.tmpdir(), channel_endpoint: null });
  for (const s of [session("codex-b"), session("codex"), session("codex-b", "codex")]) {
    const r = await ch.ops.resume.run(request(s));
    assert.equal(r.ok, true, r.detail);
  }
  assert.deepEqual(
    fs.readFileSync(seen, "utf8").trim().split("\n"),
    [homeB, daemonHome, daemonHome],
    "a hub-started codex-b in its own home; a provider without one, and a hook-registered session, in the daemon's",
  );
  // Confirmation reads the thread's rollout in the same home.
  const day = path.join(homeB, "sessions", "2026", "12", "06");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-06T00-00-00-${THREAD}.jsonl`), '{"text":"msg_id=m-o3"}\n');
  assert.equal(await ch.confirm(session("codex-b"), { msg_id: "m-o3", body: "" }), true);
  assert.equal(await ch.confirm(session("codex"), { msg_id: "m-o3", body: "" }), false);
});
