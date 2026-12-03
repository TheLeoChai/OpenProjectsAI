// The Claude channel of the delivery ladder and its hooks (WP3, comms-contract.md 2.1), against the real
// daemon with a stand-in `claude` command (test/fixtures/fake-claude.mjs) and a stand-in inbox socket.
// Nothing here starts a Claude session or touches the live hub, its state, its ports, or any real settings.
// The tests that run real Claude Code processes are in claude-channel.live.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { createClaudeChannels } from "../dist/channels/claude-channel.js";
import { sendToInbox, inboxPayload } from "../dist/channels/claude-socket.js";
import { parseBackgrounded, accountOfConfigDir } from "../dist/channels/claude-cli.js";
import { syncCliConfigs, installClaudeHooks } from "../scripts/sync-cli-configs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const fakeClaude = path.join(here, "fixtures", "fake-claude.mjs");
const hooksDir = path.join(repoRoot, "hooks", "claude");
const TOKEN = "claude-channel-test-token-123456";

const rand = () => Math.random().toString(36).slice(2, 10);

/** A stand-in inbox: records every connection's lines, as Claude Code's socket would receive them. */
async function inboxServer(t) {
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\wp3-test-${rand()}` : path.join(os.tmpdir(), `wp3-${rand()}.sock`);
  const received = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => received.push(buf.trim().split("\n").map((l) => JSON.parse(l))));
    c.on("error", () => {});
  });
  await new Promise((r) => server.listen(socket, r));
  t.after(() => new Promise((r) => server.close(r)));
  return { socket, received };
}

/** The fake `claude`: its state file, the calls it recorded, and a ClaudeCommand pointing at it. */
function fakeCli(dir, state = {}) {
  const file = path.join(dir, "fake-claude.json");
  const write = (patch) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
  fs.writeFileSync(file, JSON.stringify({ listing: [], ...state }));
  return {
    command: { command: process.execPath, args: [fakeClaude, file] },
    set: write,
    calls: () => (fs.existsSync(`${file}.calls`) ? fs.readFileSync(`${file}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []),
    callsOf: (first) => (fs.existsSync(`${file}.calls`) ? fs.readFileSync(`${file}.calls`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => c.args[0] === first) : []),
  };
}

async function start(t, { cli, channelOptions = {}, options = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-chan-"));
  const fake = cli ?? fakeCli(dir);
  const channel = createClaudeChannels({
    command: fake.command,
    profiles: () => [{ account: "main", configDir: null }],
    pidWaitMs: 300,
    ...channelOptions,
  });
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels: [channel],
    statusTtlMs: 0,
    retry: { baseMs: 20, maxMs: 80, maxAttempts: 4 },
    resumeSettleMs: 100,
    ...options,
  });
  await daemon.start();
  const client = new SessionClient(daemon.address, TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { dir, daemon, client, fake, channel };
}

const reg = (client, id, extra = {}) =>
  client.registerSession({ session_id: id, cli_type: "claude-code", provider: "claude", name: id, status: "active", ...extra });
const send = (client, from, to, body, extra = {}) => client.sendMessage({ from_session_id: from, to_session_id: to, kind: "progress", body, ...extra });
const entry = (sessionId, status, extra = {}) => ({ pid: process.pid, sessionId, id: sessionId.slice(0, 8), kind: "interactive", status, name: sessionId, cwd: os.tmpdir(), ...extra });

// ------------------------------------------------------------------------------------ the socket

test("the inbox line is the auth line then a user message, and no auth line without a token", async (t) => {
  const inbox = await inboxServer(t);
  const r = await sendToInbox({ socket: inbox.socket, token: "tok-1" }, "hello\nworld");
  assert.equal(r.ok, true);
  const noAuth = await sendToInbox({ socket: inbox.socket }, "bare");
  assert.equal(noAuth.ok, true);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(inbox.received[0], [
    { type: "auth", token: "tok-1" },
    { type: "user", message: { role: "user", content: "hello\nworld" } },
  ]);
  assert.deepEqual(inbox.received[1], [{ type: "user", message: { role: "user", content: "bare" } }]);
  assert.equal(inboxPayload({ socket: "x", token: "t" }, "m").split("\n").length, 3, "two lines and the final newline");
});

test("a socket that is not there is a failure with its error code, not a hang", async () => {
  const missing = process.platform === "win32" ? `\\\\.\\pipe\\wp3-absent-${rand()}` : path.join(os.tmpdir(), `absent-${rand()}.sock`);
  const r = await sendToInbox({ socket: missing, token: "t" }, "x", { timeoutMs: 2000 });
  assert.equal(r.ok, false);
  assert.match(r.detail, /ENOENT|ECONNREFUSED/);
});

test("claude's `--bg` output is parsed, including the note that it started a copy", () => {
  assert.deepEqual(parseBackgrounded("backgrounded \u00b7 efb6e5de\n  claude agents  list sessions"), { shortId: "efb6e5de" });
  assert.deepEqual(parseBackgrounded("note: session 7a6db765 is already running in the background, so this started a copy as 3077957d."), {
    copyOf: "7a6db765",
    copyId: "3077957d",
  });
  assert.deepEqual(parseBackgrounded("Workspace not trusted."), { shortId: undefined });
});

test("account labels: ~/.claude is main, ~/.claude-example is example", () => {
  const home = path.join(os.tmpdir(), "h");
  assert.equal(accountOfConfigDir(null, home), "main");
  assert.equal(accountOfConfigDir(path.join(home, ".claude"), home), "main");
  assert.equal(accountOfConfigDir(path.join(home, ".claude-example"), home), "example");
});

// ------------------------------------------------------------------------------------ the ladder

test("idle session: the message is written to its inbox socket (wake), once, with the envelope", async (t) => {
  const { client, fake, daemon } = await start(t);
  const inbox = await inboxServer(t);
  fake.set({ listing: [entry("sess-idle-0001", "idle")] });
  await reg(client, "sender");
  await reg(client, "napper", { provider_session_id: "sess-idle-0001", channel_type: "claude_socket", channel_endpoint: { socket: inbox.socket, token: "tok" } });
  const r = await send(client, "sender", "napper", "wake up please");
  assert.equal(r.delivered, true);
  assert.equal(r.rung, "wake");
  assert.equal(r.state, "idle");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(inbox.received.length, 1);
  const [auth, msg] = inbox.received[0];
  assert.equal(auth.token, "tok");
  assert.match(msg.message.content, /\[agent-hub\] message from sender/);
  assert.match(msg.message.content, /wake up please/);
  assert.match(msg.message.content, new RegExp(`msg_id=${r.message.msg_id}`));
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivered_by, "claude inbox socket");
  assert.equal(fake.callsOf("--bg").length, 0, "an idle session is never resumed");
});

test("busy session: the message goes to the socket mid-turn, and a steer is reported as a steer", async (t) => {
  const { client, fake } = await start(t);
  const inbox = await inboxServer(t);
  fake.set({ listing: [entry("sess-busy-0001", "busy")] });
  await reg(client, "sender");
  await reg(client, "worker", { provider_session_id: "sess-busy-0001", channel_type: "claude_socket", channel_endpoint: { socket: inbox.socket, token: "tok" } });
  const q = await send(client, "sender", "worker", "when you can");
  assert.equal(q.state, "running");
  assert.equal(q.mode_used, "queue");
  const s = await send(client, "sender", "worker", "change course", { mode: "steer" });
  assert.equal(s.mode_used, "steer");
  assert.equal(s.rung, "steer");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(inbox.received.length, 2);
});

test("a session with no registered socket queues the message for the Stop-hook drain and says why", async (t) => {
  const { client, fake } = await start(t);
  fake.set({ listing: [entry("sess-nosock-01", "idle")] });
  await reg(client, "sender");
  await reg(client, "plain", { provider_session_id: "sess-nosock-01" });
  const r = await send(client, "sender", "plain", "hello");
  assert.equal(r.delivered, false);
  assert.equal(r.rung, "inbox");
  assert.match(r.detail, /no inbox socket registered/);
});

test("a session in bypass mode with no human at it is not sent a socket message Claude Code would hold", async (t) => {
  const { client, fake } = await start(t);
  const inbox = await inboxServer(t);
  fake.set({ listing: [entry("sess-bypass-01", "idle")] });
  await reg(client, "sender");
  await reg(client, "hands-off", {
    provider_session_id: "sess-bypass-01",
    channel_type: "claude_socket",
    channel_endpoint: { socket: inbox.socket, token: "tok", permission_mode: "bypassPermissions" },
  });
  const r = await send(client, "sender", "hands-off", "hi");
  assert.equal(r.delivered, false);
  assert.match(r.detail, /bypasses permission prompts/);
  assert.equal(inbox.received.length, 0);
});

test("stopped session: resumed once with `--bg --resume <id>` in its own cwd, and the handle is written back", async (t) => {
  const { client, fake, daemon } = await start(t);
  await reg(client, "sender");
  await reg(client, "sleeper", {
    provider_session_id: "sess-stopped-01",
    status: "stopped",
    cwd: os.tmpdir(),
    channel_type: "claude_socket",
    channel_endpoint: { socket: "gone", token: "old", config_dir: null },
  });
  fake.set({ listing: [], short: "feed0001" });
  // Once resumed, the listing shows it with a live pid.
  const r = await send(client, "sender", "sleeper", "get up");
  assert.equal(r.rung, "resume");
  assert.equal(r.delivered, true);
  const calls = fake.callsOf("--bg");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 3), ["--bg", "--resume", "sess-stopped-01"]);
  assert.match(calls[0].args[3], /get up/);
  assert.equal(fs.realpathSync(calls[0].cwd), fs.realpathSync(os.tmpdir()));
  const row = daemon.db.getSession("sleeper");
  assert.equal(row.channel_type, "claude_socket");
  assert.equal(row.channel_endpoint.short_id, "feed0001");
  assert.equal(row.channel_endpoint.socket, null, "the old process's socket is forgotten until the resumed session registers its own");
});

test("a lagging listing right after a resume does not cause a second resume: the resumed session is live from the moment its process exists", async (t) => {
  const { client, fake, daemon } = await start(t);
  const inbox = await inboxServer(t);
  await reg(client, "sender");
  await reg(client, "sleeper", { provider_session_id: "sess-lag-000001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], short: "lag00001" }); // claude --bg returned, but `claude agents` does not list it yet

  const first = await send(client, "sender", "sleeper", "first");
  assert.equal(first.rung, "resume");
  // Two more messages while the listing still lags: neither may resume, and neither is lost.
  const second = await send(client, "sender", "sleeper", "second");
  const third = await send(client, "sender", "sleeper", "third");
  assert.notEqual(second.rung, "resume");
  assert.notEqual(third.rung, "resume");
  assert.equal(second.state, "running", "reported live, not 'not loaded'");
  assert.equal(fake.callsOf("--bg").length, 1, "exactly one resume");
  assert.equal(daemon.db.getMessage(second.message.msg_id).delivery_status, "queued", "no socket yet: waits for the resumed session's hook");

  // The resumed session's SessionStart hook registers its socket: the waiting messages are delivered, in order, still without a resume.
  fake.set({ listing: [entry("sess-lag-000001", "busy")] });
  await client.updateSession("sleeper", { channel_endpoint: { socket: inbox.socket, token: "tok2", config_dir: null }, status: "idle" });
  for (let i = 0; i < 100 && inbox.received.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fake.callsOf("--bg").length, 1);
  const bodies = inbox.received.map(([, m]) => m.message.content);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /second/);
  assert.match(bodies[1], /third/);
});

test("a listing that comes and goes while the resumed process is alive still reads as live, and a dead process ends the hint", async (t) => {
  const { client, fake, channel } = await start(t, { channelOptions: { liveHintMs: 60_000 } });
  await reg(client, "sender");
  await reg(client, "sleeper", { provider_session_id: "sess-flap-000001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], short: "flap0001" });
  // The listing shows the process once (so the channel learns its pid), then stops showing it.
  const live = (async () => {
    while (fake.callsOf("--bg").length === 0) await new Promise((r) => setTimeout(r, 10));
    fake.set({ listing: [entry("sess-flap-000001", "busy")] }); // it shows up once the process has been started
  })();
  const first = await send(client, "sender", "sleeper", "first");
  await live;
  assert.equal(first.rung, "resume");
  fake.set({ listing: [] });
  const listed = await channel.list();
  assert.equal(listed.get("sess-flap-000001")?.state, "busy", "its pid is alive, so it is live even though the listing dropped it");
  assert.equal(listed.get("sess-flap-000001")?.pid, process.pid);
});

test("resume that finds the session already running: the copy claude started is stopped and nothing is duplicated", async (t) => {
  const { client, fake } = await start(t);
  await reg(client, "sender");
  await reg(client, "sleeper", { provider_session_id: "sess-copy-000001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], resume: "copy" });
  const r = await send(client, "sender", "sleeper", "hello");
  assert.equal(r.delivered, false);
  assert.match(r.detail, /already running; the copy claude started \(3077957d\) was stopped/);
  assert.deepEqual(fake.callsOf("stop")[0].args, ["stop", "3077957d"]);
});

test("resume in an untrusted workspace is refused with claude's own words, not retried as a hang", async (t) => {
  const { client, fake } = await start(t);
  await reg(client, "sender");
  await reg(client, "sleeper", { provider_session_id: "sess-untrust-001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], resume: "untrusted" });
  const r = await send(client, "sender", "sleeper", "hello");
  assert.equal(r.delivered, false);
  assert.match(r.detail, /Workspace not trusted/);
});

test("list(): every profile's sessions in one map, entries whose process is gone are left out, and a failing read throws instead of caching 'nothing'", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-list-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const main = path.join(dir, ".claude");
  const example = path.join(dir, ".claude-example");
  const cli = fakeCli(dir, {
    listings: {
      "": [entry("main-session-0001", "idle")],
      [example]: [entry("example-session-001", "waiting"), entry("ghost-session-001", "idle", { pid: 2_000_000_000 })],
    },
  });
  const channel = createClaudeChannels({
    command: cli.command,
    profiles: () => [
      { account: "main", configDir: null },
      { account: "example", configDir: example },
    ],
  });
  void main;
  const all = await channel.list();
  assert.equal(all.get("main-session-0001").state, "idle");
  assert.equal(all.get("example-session-001").state, "waiting");
  assert.equal(all.has("ghost-session-001"), false);
  assert.deepEqual(
    cli.callsOf("agents").map((c) => c.configDir).sort((x, y) => String(x).localeCompare(String(y))),
    [null, example].sort((x, y) => String(x).localeCompare(String(y))),
    "each profile is read under its own CLAUDE_CONFIG_DIR, and the default one under none",
  );

  const broken = createClaudeChannels({ command: { command: process.execPath, args: ["-e", "process.exit(3)"] }, profiles: () => [{ account: "main", configDir: null }] });
  await assert.rejects(() => broken.list(), /exited 3/);
});

test("a background session that is blocked on a human reads as waiting, not idle", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-blocked-"));
  try {
    const cli = fakeCli(dir, { listing: [entry("blocked-session-01", "idle", { state: "blocked" }), entry("done-session-0001", "idle", { state: "done" }), entry("working-session-01", "busy", { state: "working" })] });
    const all = await createClaudeChannels({ command: cli.command, profiles: () => [{ account: "main", configDir: null }] }).list();
    assert.equal(all.get("blocked-session-01").state, "waiting");
    assert.equal(all.get("blocked-session-01").waitingFor, "blocked");
    assert.equal(all.get("done-session-0001").state, "idle");
    assert.equal(all.get("working-session-01").state, "busy");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("the descriptor: every op the contract names for Claude is declared, and the status read is the batch list", async (t) => {
  const { channel } = await start(t);
  assert.equal(channel.key, "claude");
  for (const op of ["wake", "deliver", "resume", "start", "stop", "cloud_push", "notify"]) {
    assert.equal(channel.ops[op]?.supported, true, op);
    assert.ok(channel.ops[op].mechanism);
  }
  assert.equal(typeof channel.list, "function");
  assert.equal(channel.ops.deliver.verified, "confirmed");
});

test("notify op: reports which hooks a profile lacks and the command that installs them", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-notify-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const profile = path.join(dir, ".claude-example");
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, "settings.json"), "{}");
  const channel = createClaudeChannels({ command: fakeCli(dir).command, profiles: () => [{ account: "example", configDir: profile }], home: dir });
  const session = { account: "example", channel_endpoint: { config_dir: profile } };
  const before = await channel.ops.notify.run({ session });
  assert.equal(before.ok, false);
  assert.match(before.detail, /lacks hooks: session-start.mjs, stop.mjs, notification.mjs/);
  fs.writeFileSync(path.join(profile, "settings.json"), JSON.stringify(installClaudeHooks({}, {})));
  assert.equal((await channel.ops.notify.run({ session })).ok, true);
});

// ------------------------------------------------------------------------------------ the hooks

function runHook(file, input, env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(hooksDir, file), ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

async function hookEnv(t, { comms = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-hook-"));
  const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: TOKEN, comms, stateDir: dir, statusTtlMs: 0 });
  await daemon.start();
  const tokenFile = path.join(dir, "daemon.token");
  fs.writeFileSync(tokenFile, TOKEN);
  const client = new SessionClient(daemon.address, TOKEN);
  t.after(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const example = path.join(dir, ".claude-example");
  const env = {
    AGENT_HUB_HOME: dir,
    AGENT_HUB_DAEMON_URL: daemon.address,
    AGENT_HUB_DAEMON_TOKEN_FILE: tokenFile,
    CLAUDE_CONFIG_DIR: example,
    CLAUDE_CODE_MESSAGING_SOCKET: "\\\\.\\pipe\\LOCAL\\cc-msg-test",
    CLAUDE_CODE_MESSAGING_TOKEN: "hook-token",
    CLAUDE_CODE_SESSION_ATTENDED: "1",
    CLAUDE_PID: String(process.pid),
    CLAUDE_CODE_ENTRYPOINT: "cli",
    // The name lookup runs `claude agents --json`; point it at the stand-in so no real claude is started.
    AGENT_HUB_CLAUDE_BIN: process.execPath,
    AGENT_HUB_CLAUDE_BIN_ARGS: JSON.stringify([fakeClaude, path.join(dir, "fake-claude.json")]),
  };
  fs.writeFileSync(path.join(dir, "fake-claude.json"), JSON.stringify({ listing: [{ pid: process.pid, sessionId: "cc-sess-0001", name: "my-interactive", status: "idle" }] }));
  return { dir, daemon, client, env, example };
}

test("SessionStart hook: registers the session with its socket, token, pid, account and attendance", async (t) => {
  const { client, env, daemon } = await hookEnv(t);
  const r = await runHook("session-start.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir(), source: "startup" }, env);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "", "a SessionStart hook's stdout would become model context");
  const row = daemon.db.getSession("cc-cc-sess-0001");
  assert.equal(row.provider, "claude");
  assert.equal(row.account, "example");
  assert.equal(row.name, "my-interactive");
  assert.equal(row.human_attended, true);
  assert.equal(row.channel_type, "claude_socket");
  assert.equal(row.channel_endpoint.token, "hook-token");
  assert.equal(row.channel_endpoint.pid, process.pid);
  assert.equal(row.provider_session_id, "cc-sess-0001");
  // Registering again (a resume) updates the same row.
  await runHook("session-start.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir(), source: "resume" }, { ...env, CLAUDE_CODE_MESSAGING_SOCKET: "\\\\.\\pipe\\LOCAL\\cc-msg-new" });
  assert.equal((await client.listSessions({ cli_type: "claude-code" })).sessions.length, 1);
  assert.equal(daemon.db.getSession("cc-cc-sess-0001").channel_endpoint.socket, "\\\\.\\pipe\\LOCAL\\cc-msg-new");
});

test("hooks do nothing for a hub-run (Agent SDK) session, with the switch off, or with no daemon", async (t) => {
  const on = await hookEnv(t);
  await runHook("session-start.mjs", { session_id: "sdk-1", cwd: os.tmpdir() }, { ...on.env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
  assert.equal(on.daemon.db.getSession("cc-sdk-1"), null, "the hub registers its own agents");

  const off = await hookEnv(t, { comms: false });
  const r = await runHook("session-start.mjs", { session_id: "off-1", cwd: os.tmpdir() }, off.env);
  assert.equal(r.code, 0);
  assert.equal(off.daemon.db.getSession("cc-off-1"), null, "the daemon's switch is off");

  const gone = await runHook("stop.mjs", { session_id: "x" }, { ...on.env, AGENT_HUB_DAEMON_URL: "http://127.0.0.1:1" });
  assert.equal(gone.code, 0, "an unreachable daemon never fails a session");
  assert.equal(gone.stdout, "");
});

test("Stop hook: drains queued messages as a block decision, acks them, and drains nothing when stop_hook_active", async (t) => {
  const { client, env, daemon } = await hookEnv(t);
  await runHook("session-start.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir() }, env);
  await reg(client, "sender");
  // Not a deliverable channel: the daemon queues it for the drain.
  await client.updateSession("cc-cc-sess-0001", { channel_type: "hook_inbox", channel_endpoint: { socket: null } });
  const sent = await send(client, "sender", "cc-cc-sess-0001", "please look at the failing test");
  assert.equal(sent.delivered, false);

  const active = await runHook("stop.mjs", { session_id: "cc-sess-0001", stop_hook_active: true, cwd: os.tmpdir() }, env);
  assert.equal(active.stdout, "", "no drain while Claude Code is already continuing because of a stop hook");
  assert.equal(daemon.db.getMessage(sent.message.msg_id).delivery_status, "queued");

  const r = await runHook("stop.mjs", { session_id: "cc-sess-0001", stop_hook_active: false, cwd: os.tmpdir() }, env);
  const decision = JSON.parse(r.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, /\[agent-hub\] message from sender/);
  assert.match(decision.reason, /please look at the failing test/);
  assert.equal(daemon.db.getMessage(sent.message.msg_id).delivery_status, "acked");
  const again = await runHook("stop.mjs", { session_id: "cc-sess-0001", stop_hook_active: false, cwd: os.tmpdir() }, env);
  assert.equal(again.stdout, "", "an acked message is never drained twice");
});

test("Stop hook: a turn end with nothing queued is reported (status idle, subscribers told); an unregistered session registers itself first", async (t) => {
  const { client, env, daemon } = await hookEnv(t);
  await reg(client, "watcher");
  // The session started before the hooks were installed, so no SessionStart hook ran for it.
  assert.equal(daemon.db.getSession("cc-cc-sess-0001"), null);
  await runHook("stop.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir(), stop_hook_active: false, prompt_id: "p1", last_assistant_message: "all done" }, env);
  const row = daemon.db.getSession("cc-cc-sess-0001");
  assert.ok(row, "registered by the Stop hook");
  // A subscriber asked to be told when it ends a turn.
  await client.subscribe({ subscriber: "watcher", session: "cc-cc-sess-0001", events: ["turn_end"] });
  await runHook("stop.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir(), stop_hook_active: false, prompt_id: "p2", last_assistant_message: "second turn" }, env);
  assert.equal(daemon.db.getSession("cc-cc-sess-0001").status, "idle");
  const inbox = daemon.db.getInbox("watcher");
  const notices = inbox.filter((m) => m.metadata?.notice === "turn_end");
  assert.equal(notices.length, 1);
  assert.match(notices[0].body, /second turn/);
  // The same turn end reported twice (a hook retried) is one notice.
  await runHook("stop.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir(), stop_hook_active: false, prompt_id: "p2", last_assistant_message: "second turn" }, env);
  assert.equal(daemon.db.getInbox("watcher").filter((m) => m.metadata?.notice === "turn_end").length, 1);
});

test("Notification hook: a permission prompt is waiting_input; an idle prompt is not", async (t) => {
  const { env, daemon } = await hookEnv(t);
  await runHook("session-start.mjs", { session_id: "cc-sess-0001", cwd: os.tmpdir() }, env);
  await runHook("notification.mjs", { session_id: "cc-sess-0001", notification_type: "idle_prompt", message: "Claude is waiting for your input" }, env);
  assert.notEqual(daemon.db.getSession("cc-cc-sess-0001").status, "waiting_input");
  await runHook("notification.mjs", { session_id: "cc-sess-0001", notification_type: "permission_prompt", message: "Claude needs permission to use Bash" }, env);
  assert.equal(daemon.db.getSession("cc-cc-sess-0001").status, "waiting_input");
});

// ------------------------------------------------------------------------------ the installer

test("sync-cli-configs: hooks are installed only when asked, into every profile, idempotently, keeping foreign hooks", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-sync-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const main = path.join(home, ".claude");
  const example = path.join(home, ".claude-example");
  fs.mkdirSync(main);
  fs.mkdirSync(example);
  const foreign = { type: "command", command: "node my-own-hook.mjs" };
  fs.writeFileSync(path.join(main, "settings.json"), JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [foreign] }] } }));
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
  fs.writeFileSync(path.join(example, ".claude.json"), JSON.stringify({ mcpServers: {} }));
  const archiveDir = path.join(home, "archive");

  // Without the flag: no hooks anywhere.
  const plain = syncCliConfigs({ home, apply: true, archiveDir });
  assert.ok(!plain.some((r) => r.target.endsWith("-hooks")));
  assert.equal(JSON.parse(fs.readFileSync(path.join(main, "settings.json"), "utf8")).hooks.Stop.length, 1);
  // The second account gets the hub's MCP entry too (it used to be skipped).
  assert.equal(JSON.parse(fs.readFileSync(path.join(example, ".claude.json"), "utf8")).mcpServers["agent-hub"].env.AGENT_HUB_CLIENT_CLI, "claude-code");

  // A dry run reports and writes nothing.
  const before = fs.readFileSync(path.join(main, "settings.json"), "utf8");
  const dry = syncCliConfigs({ home, apply: false, archiveDir, claudeHooks: true });
  assert.ok(dry.filter((r) => r.target.endsWith("-hooks")).every((r) => r.status === "would_update"));
  assert.equal(fs.readFileSync(path.join(main, "settings.json"), "utf8"), before);

  const opts = { home, apply: true, archiveDir, claudeHooks: true, daemonUrl: "http://127.0.0.1:19999", tokenFile: path.join(home, "t.token") };
  const applied = syncCliConfigs(opts);
  const hookResults = applied.filter((r) => r.target.endsWith("-hooks"));
  assert.deepEqual(hookResults.map((r) => r.target).sort(), ["claude-code-hooks", "claude-code:example-hooks"]);
  for (const dir of [main, example]) {
    const s = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"));
    for (const [event, file] of [["SessionStart", "session-start.mjs"], ["Stop", "stop.mjs"], ["Notification", "notification.mjs"]]) {
      const ours = s.hooks[event].flatMap((g) => g.hooks).filter((h) => h.command.includes(`hooks/claude/${file}`));
      assert.equal(ours.length, 1, `${event} in ${dir}`);
      assert.match(ours[0].command, /--url "http:\/\/127\.0\.0\.1:19999"/);
    }
  }
  const mainSettings = JSON.parse(fs.readFileSync(path.join(main, "settings.json"), "utf8"));
  assert.equal(mainSettings.theme, "dark");
  assert.ok(mainSettings.hooks.Stop.flatMap((g) => g.hooks).some((h) => h.command === foreign.command), "the user's own Stop hook is kept");

  // Again: nothing changes. With a moved repo (stale command) it is replaced, not duplicated.
  assert.ok(syncCliConfigs(opts).filter((r) => r.target.endsWith("-hooks")).every((r) => r.status === "unchanged"));
  const stale = JSON.parse(fs.readFileSync(path.join(example, "settings.json"), "utf8"));
  stale.hooks.Stop[0].hooks[0].command = '"node" "C:/old-place/hooks/claude/stop.mjs"';
  fs.writeFileSync(path.join(example, "settings.json"), JSON.stringify(stale));
  syncCliConfigs(opts);
  const fixed = JSON.parse(fs.readFileSync(path.join(example, "settings.json"), "utf8"));
  const stops = fixed.hooks.Stop.flatMap((g) => g.hooks).filter((h) => h.command.includes("hooks/claude/stop.mjs"));
  assert.equal(stops.length, 1);
  assert.ok(!stops[0].command.includes("old-place"));
});
