// The Claude channel of the delivery ladder and its hooks (WP3, comms-contract.md 2.1), against the real
// daemon with a stand-in `claude` command (test/fixtures/fake-claude.mjs) and a stand-in inbox socket.
// Nothing here starts a Claude session or touches the live hub, its state, its ports, or any real settings.
// The tests that run real Claude Code processes are in claude-channel.live.test.mjs.
import "./fixtures/temp-hub-config.mjs";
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
import { configDirOf, createClaudeChannels, wireRefusal, parseClaudeVersion } from "../dist/channels/claude-channel.js";
import { createHash } from "node:crypto";
import { sendToInbox, inboxPayload, fitEnvelope, pruneSpill, spillFileName } from "../dist/channels/claude-socket.js";
import { finalReply, messageIdPresent } from "../dist/channels/claude-transcript.js";
import { parseBackgrounded, accountOfConfigDir, runClaude } from "../dist/channels/claude-cli.js";
import { syncCliConfigs, installClaudeHooks, removeClaudeHooks } from "../scripts/sync-cli-configs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const fakeClaude = path.join(here, "fixtures", "fake-claude.mjs");
const hooksDir = path.join(repoRoot, "hooks", "claude");
const TOKEN = "claude-channel-test-token-123456";

const rand = () => Math.random().toString(36).slice(2, 10);
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail("condition not met in time");
}

/**
 * A stand-in inbox: records every connection's lines as Claude Code's socket would receive them, and, like a session that
 * took the message, appends it to a transcript file (what the channel looks for). Claude Code sends no receipt.
 * `consume: false` is a peer that reads the line and does nothing with it; `reply` writes a line back.
 */
async function inboxServer(t, { consume = true, reply, delayMs = 0, compact = false, prefill = "" } = {}) {
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\wp3-test-${rand()}` : path.join(os.tmpdir(), `wp3-${rand()}.sock`);
  const transcript = path.join(os.tmpdir(), `wp3-transcript-${rand()}.jsonl`);
  fs.writeFileSync(transcript, prefill);
  const received = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => (buf += d));
    c.on("end", () => {
      const lines = buf.trim().split("\n").map((l) => JSON.parse(l));
      received.push(lines);
      const take = () => {
        // A compaction replaces the file with a shorter one before the message lands in it.
        if (compact) fs.writeFileSync(transcript, JSON.stringify({ type: "summary", summary: "compacted" }) + "\n");
        fs.appendFileSync(transcript, JSON.stringify({ type: "queue-operation", content: lines.at(-1)?.message?.content }) + "\n");
      };
      if (consume) delayMs ? setTimeout(take, delayMs).unref() : take();
    });
    if (reply) c.write(reply + "\n");
    c.on("error", () => {});
  });
  await new Promise((r) => server.listen(socket, r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    fs.rmSync(transcript, { force: true });
  });
  return { socket, received, transcript, endpoint: (extra = {}) => ({ socket, token: "tok", transcript_path: transcript, ...extra }) };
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
  // A sandbox home: a resume needs the session's transcript in its profile (R18-2), and `reg` writes one there.
  currentHome = channelOptions.home ?? path.join(dir, "home");
  const channel = createClaudeChannels({
    command: fake.command,
    profiles: () => [{ account: "main", configDir: null }],
    pidWaitMs: 300,
    home: currentHome,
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

let currentHome = null;
/** The transcript Claude Code keeps for a session in a profile: what a resume looks for before it runs. */
function writeTranscript(configDir, sid) {
  const f = path.join(configDir, "projects", "t", `${sid}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (!fs.existsSync(f)) fs.writeFileSync(f, "");
  return f;
}
const reg = (client, id, extra = {}) => {
  if (currentHome && extra.provider_session_id && !extra.noTranscript) writeTranscript(path.join(currentHome, ".claude"), extra.provider_session_id);
  const { noTranscript, ...rest } = extra;
  return client.registerSession({ session_id: id, cli_type: "claude-code", provider: "claude", name: id, status: "active", ...rest });
};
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
  await reg(client, "napper", { provider_session_id: "sess-idle-0001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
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
  await reg(client, "worker", { provider_session_id: "sess-busy-0001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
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
    channel_endpoint: inbox.endpoint({ permission_mode: "bypassPermissions" }),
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

test("a resumed hub agent gets its uplink to this daemon and the profile's MCP servers except agent-hub (--strict-mcp-config); a hand-started session keeps its own", async (t) => {
  const spill = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-uplink-"));
  t.after(() => fs.rmSync(spill, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  // The main profile's ~/.claude.json (example's example 2): a user server, a second hub, and a server local to the worker's folder.
  fs.writeFileSync(
    path.join(spill, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        probe: { type: "stdio", command: "node", args: ["probe.js"] },
        "agent-hub": { type: "stdio", command: "node", args: ["example/mcp-agent-hub/dist/index.js"] },
      },
      projects: { [os.tmpdir()]: { mcpServers: { local1: { type: "http", url: "http://127.0.0.1:9/mcp" } } } },
    }),
  );
  const { client, fake, daemon } = await start(t, { channelOptions: { spillDir: path.join(spill, "messages"), home: spill } });
  await reg(client, "sender");
  await reg(client, "worker", { provider_session_id: "sess-worker-001", status: "stopped", cwd: os.tmpdir(), parent_session_id: "sender", agent_id: "agent-w1" });
  await reg(client, "hand", { provider_session_id: "sess-hand-00001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], short: "upl00001" });

  const r = await send(client, "sender", "worker", "resume with uplink");
  assert.equal(r.rung, "resume");
  const [call] = fake.callsOf("--bg");
  const at = call.args.indexOf("--mcp-config");
  assert.ok(call.args.includes("--strict-mcp-config"), `strict: ${call.args.join(" ")}`);
  // `--mcp-config` is variadic: placed after `--resume <id>` it swallows the prompt (claude -p showed it live).
  assert.ok(at > 0 && at + 2 === call.args.indexOf("--resume"), `the flags come before --resume: ${call.args.join(" ")}`);
  assert.deepEqual(call.args.slice(-3, -1), ["--resume", "sess-worker-001"]);
  assert.match(call.args.at(-1), /resume with uplink/);
  const cfg = JSON.parse(fs.readFileSync(call.args[at + 1], "utf8"));
  assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ["agent-hub-uplink", "local1", "probe"], "the uplink and the profile's servers, never a second agent-hub");
  assert.deepEqual(cfg.mcpServers.probe, { type: "stdio", command: "node", args: ["probe.js"] });
  const env = cfg.mcpServers["agent-hub-uplink"].env;
  assert.equal(env.AGENT_HUB_MODE, "uplink");
  assert.equal(env.AGENT_HUB_DAEMON_URL, daemon.address, "the daemon that resumed it");
  assert.equal(env.AGENT_HUB_SELF_SESSION_ID, "worker");
  assert.equal(env.AGENT_HUB_PARENT_SESSION_ID, "sender");
  assert.equal(daemon.db.sessionForSecret(env.AGENT_HUB_DAEMON_TOKEN), "worker", "a fresh secret scoped to this session, not the daemon token");
  assert.notEqual(env.AGENT_HUB_DAEMON_TOKEN, TOKEN);
  assert.ok(path.resolve(call.args[at + 1]).startsWith(path.resolve(spill)), "written under the hub's home, not on the command line");

  await send(client, "sender", "hand", "resume a hand-started session");
  const handCall = fake.callsOf("--bg").find((c) => c.args.includes("sess-hand-00001"));
  assert.ok(!handCall.args.includes("--strict-mcp-config"), "a hand-started session keeps its own MCP servers");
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
  await client.updateSession("sleeper", { channel_endpoint: inbox.endpoint({ token: "tok2", config_dir: null }), status: "idle" });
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

test("resume in an untrusted workspace is refused with claude's own words; with no hub to bring it back it is retried inside the bound, then failed with one notice", async (t) => {
  const { client, fake, daemon } = await start(t, { options: { unresumableMs: 400 } });
  await reg(client, "sender");
  await reg(client, "sleeper", { provider_session_id: "sess-untrust-001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], resume: "untrusted" });
  const r = await send(client, "sender", "sleeper", "hello", { notify: ["failed"] });
  assert.equal(r.delivered, false);
  assert.match(r.detail, /Workspace not trusted/);
  assert.match(r.detail, /claude does not trust .*; open it once in claude .*or dispatch the agent with a cwd claude already trusts/);
  // Audit 12 F2: an untrusted folder is not a refused binary, so it is not final (the #44/#46/#48 rule).
  assert.equal(r.message.delivery_status, "queued", "not failed at once");
  await until(() => daemon.db.getMessage(r.message.msg_id).delivery_status === "failed", 5000);
  const finals = daemon.db.db.prepare("SELECT * FROM messages WHERE msg_id = ?").all(`notice:${r.message.msg_id}:undeliverable`);
  assert.equal(finals.length, 1, "one final notice");
  assert.match(finals[0].body, /does not trust/);
});

test("audit 18 R18-2: a resume that finds no session in the profile is not delivered: it fails at once with one notice naming the profile, and claude is not run", async (t) => {
  const { client, fake, daemon } = await start(t);
  await reg(client, "sender");
  // A hub-started worker that ran on another account: no transcript of it in the profile it is resumed in.
  await reg(client, "rev", { cli_type: "acp-claude", provider: "claude", account: "example", provider_session_id: "sess-elsewhere-01", noTranscript: true, status: "stopped", cwd: os.tmpdir(), channel_endpoint: { config_dir: null } });
  fake.set({ listing: [], short: "c727626b" });
  const r = await send(client, "sender", "rev", "hello", { notify: ["failed"] });
  assert.equal(r.delivered, false);
  assert.match(r.detail, /has no session sess-elsewhere-01 in .*\.claude.*the message was not delivered/);
  assert.equal(fake.callsOf("--bg").length, 0, "nothing was started");
  await until(() => daemon.db.getMessage(r.message.msg_id).delivery_status === "failed", 5000);
  const finals = daemon.db.db.prepare("SELECT * FROM messages WHERE msg_id = ?").all(`notice:${r.message.msg_id}:undeliverable`);
  assert.equal(finals.length, 1, "one final notice");
  assert.match(finals[0].body, /has no session/);
});

test("audit 18 R18-2: a hub worker recorded on its real profile resumes there, with the account it ran on", async (t) => {
  const { client, fake, dir } = await start(t);
  const example = path.join(dir, ".claude-example");
  writeTranscript(example, "sess-example-0001");
  await reg(client, "sender");
  await reg(client, "rev2", { cli_type: "acp-claude", provider: "claude", account: "example", provider_session_id: "sess-example-0001", noTranscript: true, status: "stopped", cwd: os.tmpdir(), channel_endpoint: { config_dir: example } });
  fake.set({ listing: [], short: "ac200001" });
  const r = await send(client, "sender", "rev2", "hello");
  assert.equal(r.delivered, true, r.detail);
  const call = fake.callsOf("--bg")[0];
  assert.equal(call.configDir, example, "resumed in the profile it ran on");
});

test("audit 12 F2: a stopped hub-dispatched agent in a folder claude does not trust has its message held while its hub runs, and agent_resume delivers it once", async (t) => {
  const { client, fake, daemon } = await start(t, { options: { unresumableMs: 300, heldRecheckMs: 50 } });
  // The hub that dispatched the agent: a live process of its own (agent_stop leaves the hub running).
  const hub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore", windowsHide: true });
  t.after(() => hub.kill());
  await new Promise((r) => hub.once("spawn", r));
  const hits = [];
  const http = await import("node:http");
  const inbox = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      hits.push(JSON.parse(b).msg_id);
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true,"action":"wake"}');
    });
  });
  await new Promise((r) => inbox.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => (inbox.closeAllConnections(), inbox.close(r))));
  const url = `http://127.0.0.1:${inbox.address().port}/deliver`;
  const hubHeld = (status) => ({ cli_type: "acp-claude", provider: "claude", provider_session_id: "sess-untrust-hub1", status, cwd: os.tmpdir(), channel_type: "webhook", channel_endpoint: { url, token: "t" }, hub_pid: hub.pid, host: os.hostname() });
  await reg(client, "sender");
  await reg(client, "w1", hubHeld("stopped"));
  fake.set({ listing: [], resume: "untrusted" });

  const r = await send(client, "sender", "w1", "HELD", { kind: "question", notify: ["failed", "delivered"] });
  assert.equal(r.delivered, false);
  assert.equal(r.message.delivery_status, "queued", "held, not failed");
  assert.match(r.detail, /held for agent_resume/);
  // Well past the unresumable bound and several rechecks: still held, the vendor was asked once, the sender told once.
  await new Promise((res) => setTimeout(res, 900));
  const m = daemon.db.getMessage(r.message.msg_id);
  assert.equal(m.delivery_status, "queued");
  assert.equal(fake.callsOf("--bg").length, 1, "claude --bg --resume was tried once, not on every recheck");
  const toSender = daemon.db.db.prepare("SELECT * FROM messages WHERE to_session_id = 'sender'").all();
  const held = toSender.filter((n) => n.msg_id === `notice:${r.message.msg_id}:failed`);
  assert.equal(held.length, 1, "one held notice");
  assert.match(held[0].body, /is held, not delivered yet: .*agent_resume/);
  assert.equal(toSender.filter((n) => n.msg_id === `notice:${r.message.msg_id}:undeliverable`).length, 0, "not failed");
  assert.deepEqual(hits, [], "nothing reached the hub yet");

  // agent_resume: the hub registers the agent again (idle, its inbox). That delivers the held message through the hub, once.
  await reg(client, "w1", hubHeld("idle"));
  await until(() => daemon.db.getMessage(r.message.msg_id).delivery_status === "delivered", 5000);
  await new Promise((res) => setTimeout(res, 300));
  assert.deepEqual(hits, [r.message.msg_id], "delivered exactly once, through the hub");
  assert.equal(fake.callsOf("--bg").length, 1, "no second claude --bg");
  const delivered = daemon.db.db.prepare("SELECT * FROM messages WHERE msg_id = ?").all(`notice:${r.message.msg_id}:delivered`);
  assert.equal(delivered.length, 1);
});

test("audit 12 F2: a held message whose hub exits is tried again as any message to a stopped session, then failed with one more notice", async (t) => {
  const { client, fake, daemon } = await start(t, { options: { unresumableMs: 300, heldRecheckMs: 50, hubSweepMs: 0 } });
  const hub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore", windowsHide: true });
  t.after(() => hub.kill());
  await new Promise((r) => hub.once("spawn", r));
  await reg(client, "sender");
  await reg(client, "w2", { cli_type: "acp-claude", provider: "claude", provider_session_id: "sess-untrust-hub2", status: "stopped", cwd: os.tmpdir(), channel_type: "webhook", channel_endpoint: { url: "http://127.0.0.1:1/deliver", token: "t" }, hub_pid: hub.pid, host: os.hostname() });
  fake.set({ listing: [], resume: "untrusted" });
  const r = await send(client, "sender", "w2", "HELD2", { kind: "question", notify: ["failed"] });
  assert.equal(r.message.delivery_status, "queued");
  hub.kill();
  await new Promise((res) => hub.once("exit", res));
  await until(() => daemon.db.getMessage(r.message.msg_id).delivery_status === "failed", 8000);
  assert.ok(fake.callsOf("--bg").length >= 2, "the vendor was asked again once the hub was gone");
  const toSender = daemon.db.db.prepare("SELECT * FROM messages WHERE to_session_id = 'sender'").all();
  assert.equal(toSender.filter((n) => n.msg_id === `notice:${r.message.msg_id}:undeliverable`).length, 1, "one final notice");
});

test("audit 12 F2 (round 3 F1 still holds): a notice to a stopped hub-dispatched agent never resumes it, the held notice included", async (t) => {
  const { client, fake, daemon } = await start(t, { options: { unresumableMs: 300, heldRecheckMs: 50 } });
  const hub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore", windowsHide: true });
  t.after(() => hub.kill());
  await new Promise((r) => hub.once("spawn", r));
  const stoppedHubAgent = (psid) => ({ cli_type: "acp-claude", provider: "claude", provider_session_id: psid, status: "stopped", cwd: os.tmpdir(), channel_type: "webhook", channel_endpoint: { url: "http://127.0.0.1:1/deliver", token: "t" }, hub_pid: hub.pid, host: os.hostname() });
  // The sender is itself a stopped hub agent: the held notice about its message goes to it and must not resume it.
  await reg(client, "a1", stoppedHubAgent("sess-untrust-a1"));
  await reg(client, "w3", stoppedHubAgent("sess-untrust-w3"));
  fake.set({ listing: [], resume: "untrusted" });
  const r = await send(client, "a1", "w3", "HELD3", { kind: "question", notify: ["failed"] });
  assert.equal(r.message.delivery_status, "queued");
  await new Promise((res) => setTimeout(res, 500));
  const notice = daemon.db.getMessage(`notice:${r.message.msg_id}:failed`);
  assert.ok(notice, "the held notice was written");
  assert.equal(notice.delivery_status, "queued", "and waits; it is not delivered by a resume");
  const resumed = fake.callsOf("--bg").map((c) => c.args.join(" "));
  assert.equal(resumed.length, 1, `only the real message asked claude to resume (${resumed.join(" | ")})`);
  assert.ok(resumed.every((a) => a.includes("sess-untrust-w3")), "never the sender");
});

test("re-audit 2b F2: a resumed background session that never registers a socket gets the next message by another resume, confirmed in its transcript, once each, and the one after is not blocked", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-home-")); // no SessionStart hook in this profile
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { client, fake, daemon, dir } = await start(t, { channelOptions: { home, resumeConfirmMs: 2000 } });
  const transcript = path.join(dir, "sess-bg.jsonl");
  fs.writeFileSync(transcript, "");
  await reg(client, "sender");
  await reg(client, "w1", { provider_session_id: "sess-bg-0000001", status: "stopped", cwd: os.tmpdir(), channel_endpoint: { transcript_path: transcript } });
  fake.set({ listing: [], short: "bg000001", transcript });
  const m1 = await send(client, "sender", "w1", "first");
  assert.equal(m1.rung, "resume");
  assert.equal(m1.delivered, true);

  // The resumed session is alive and idle, and no hook ever registers its socket.
  fake.set({ listing: [entry("sess-bg-0000001", "idle", { pid: 0, kind: "background", id: "bg000001" })], short: "bg000002" });
  const m2 = await send(client, "sender", "w1", "second");
  assert.equal(m2.delivered, true, m2.detail);
  assert.equal(m2.rung, "wake");
  assert.match(m2.detail, /stopped idle background session bg000001 .*seen in the transcript/);
  assert.deepEqual(fake.callsOf("stop").map((c) => c.args), [["stop", "bg000001"]]);

  fake.set({ listing: [entry("sess-bg-0000001", "idle", { pid: 0, kind: "background", id: "bg000002" })], short: "bg000003" });
  const m3 = await send(client, "sender", "w1", "third");
  assert.equal(m3.delivered, true, m3.detail);
  assert.equal(daemon.db.getSession("w1").channel_endpoint.short_id, "bg000003");
  const text = fs.readFileSync(transcript, "utf8");
  for (const m of [m1, m2, m3]) assert.equal(text.split(`msg_id=${m.message.msg_id}`).length - 1, 1, "each message reached the session exactly once");
  assert.equal(fake.callsOf("--bg").length, 3);
});

test("F1: a notice never stops and resumes an idle background session that has no socket; it stays queued and no turn is spent", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "f1-home-")); // no SessionStart hook in this profile
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { client, fake, daemon, dir } = await start(t, { channelOptions: { home, resumeConfirmMs: 2000 } });
  const transcript = path.join(dir, "sess-f1.jsonl");
  fs.writeFileSync(transcript, "");
  await reg(client, "sender");
  await reg(client, "w1", { provider_session_id: "sess-f1-0000001", status: "stopped", cwd: os.tmpdir(), channel_endpoint: { transcript_path: transcript } });
  fake.set({ listing: [], short: "bgf10001", transcript });
  const m1 = await send(client, "sender", "w1", "first");
  assert.equal(m1.delivered, true);
  assert.equal(fake.callsOf("--bg").length, 1);

  fake.set({ listing: [entry("sess-f1-0000001", "idle", { pid: 0, kind: "background", id: "bgf10001" })], short: "bgf10002" });
  daemon.db.enqueueIdempotent({ msg_id: "notice:f1-test:failed", from_session_id: "agent-hub", to_session_id: "w1", kind: "blocker", body: "your reply failed", metadata: { system: true, notice: "failed" } });
  await daemon.engine.drain("w1");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.callsOf("stop").length, 0, "the session was not stopped for a notice");
  assert.equal(fake.callsOf("--bg").length, 1, "and not resumed for it");
  assert.equal(daemon.db.getMessage("notice:f1-test:failed").delivery_status, "queued");
});

test("re-audit 2b F3: the reply of a turn `claude --bg --resume` started is read from the transcript and sent back to the sender", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { client, fake, daemon } = await start(t, { channelOptions: { home, resumeConfirmMs: 2000 } });
  const transcript = writeTranscript(path.join(home, ".claude"), "sess-reply-00001");
  await reg(client, "sender");
  await reg(client, "w1", { provider_session_id: "sess-reply-00001", status: "stopped", cwd: os.tmpdir(), channel_endpoint: { transcript_path: transcript, tools: ["peer_send"] } });
  fake.set({ listing: [], short: "rp000001", transcript, reply: "PINEAPPLE" });
  const m1 = await send(client, "sender", "w1", "What was the secret word?");
  assert.equal(m1.delivered, true);
  assert.match(fake.callsOf("--bg")[0].args[3], /sent back to sender automatically/);
  for (let i = 0; i < 100 && !daemon.db.getMessage(`relay:${m1.message.msg_id}`); i++) await new Promise((r) => setTimeout(r, 50));
  const reply = daemon.db.getMessage(`relay:${m1.message.msg_id}`);
  assert.equal(reply?.body, "PINEAPPLE");
  assert.equal(reply.kind, "reply");
  assert.equal(reply.from_session_id, "w1");

  // The second message, by another resume of the idle background session, is relayed the same way.
  fake.set({ listing: [entry("sess-reply-00001", "idle", { pid: 0, kind: "background", id: "rp000001" })], short: "rp000002", reply: "SECOND" });
  const m2 = await send(client, "sender", "w1", "Reply with SECOND");
  assert.equal(m2.delivered, true, m2.detail);
  for (let i = 0; i < 100 && !daemon.db.getMessage(`relay:${m2.message.msg_id}`); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(daemon.db.getMessage(`relay:${m2.message.msg_id}`)?.body, "SECOND");
});

test("re-audit 2b F2: with the SessionStart hook installed the resumed session gets a bounded wait to register, then is resumed again; a busy one is never stopped", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-home-"));
  fs.mkdirSync(path.join(home, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: "node /x/hooks/claude/session-start.mjs" }] }] } }));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { client, fake, dir } = await start(t, { channelOptions: { home, registerWaitMs: 150, resumeConfirmMs: 2000 }, options: { retry: { baseMs: 40, maxMs: 200, maxAttempts: 8 } } });
  const transcript = path.join(dir, "sess-bg2.jsonl");
  fs.writeFileSync(transcript, "");
  await reg(client, "sender");
  await reg(client, "w1", { provider_session_id: "sess-bg-0000002", status: "stopped", cwd: os.tmpdir(), channel_endpoint: { transcript_path: transcript } });
  fake.set({ listing: [], short: "bgh00001", transcript });
  assert.equal((await send(client, "sender", "w1", "first")).delivered, true);

  fake.set({ listing: [entry("sess-bg-0000002", "busy", { pid: 0, kind: "background", id: "bgh00001" })] });
  const busy = await send(client, "sender", "w1", "while busy");
  assert.equal(busy.delivered, false);
  assert.equal(fake.callsOf("stop").length, 0, "a busy session is not stopped");

  fake.set({ listing: [entry("sess-bg-0000002", "idle", { pid: 0, kind: "background", id: "bgh00001" })], short: "bgh00002" });
  for (let i = 0; i < 100 && !fs.readFileSync(transcript, "utf8").includes(`msg_id=${busy.message.msg_id}`); i++) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.readFileSync(transcript, "utf8").includes(`msg_id=${busy.message.msg_id}`), "resumed again with it after the wait");
  assert.deepEqual(fake.callsOf("stop").map((c) => c.args), [["stop", "bgh00001"]]);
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
    // The hub's ownership marker is never inherited from whoever runs the tests (a hub agent, say); a test sets it itself.
    const base = { ...process.env };
    delete base.AGENT_HUB_OWNED_SESSION;
    const child = spawn(process.execPath, [path.join(hooksDir, file), ...args], { env: { ...base, ...env }, stdio: ["pipe", "pipe", "pipe"] });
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

test("the hooks docs name the marker the hooks test (AGENT_HUB_OWNED_SESSION=1), not CLAUDE_CODE_ENTRYPOINT", () => {
  const lib = fs.readFileSync(path.join(hooksDir, "lib.mjs"), "utf8");
  assert.match(lib, /process\.env\.AGENT_HUB_OWNED_SESSION === "1"/);
  const ref = fs.readFileSync(path.join(repoRoot, "docs", "reference.md"), "utf8");
  const skipped = ref.split(/\r?\n/).filter((l) => /^- Sessions .*(are )?skipped/.test(l));
  assert.equal(skipped.length, 1, "one line says which sessions the hooks skip");
  assert.match(skipped[0], /`AGENT_HUB_OWNED_SESSION=1`/);
  assert.doesNotMatch(skipped[0], /\(`CLAUDE_CODE_ENTRYPOINT=sdk-ts`\) are skipped/);
});

test("hooks do nothing for a hub-run session (the hub's AGENT_HUB_OWNED_SESSION marker), with the switch off, or with no daemon", async (t) => {
  const on = await hookEnv(t);
  await runHook("session-start.mjs", { session_id: "sdk-1", cwd: os.tmpdir() }, { ...on.env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts", AGENT_HUB_OWNED_SESSION: "1" });
  assert.equal(on.daemon.db.getSession("cc-sdk-1"), null, "the hub registers its own agents");
  const stop = await runHook("stop.mjs", { session_id: "sdk-1", cwd: os.tmpdir() }, { ...on.env, AGENT_HUB_OWNED_SESSION: "1" });
  assert.equal(stop.stdout, "", "nor does its Stop hook drain anything");

  // A hand-started `claude -p` has CLAUDE_CODE_ENTRYPOINT=sdk-ts too (seen live), and no marker: it is registered.
  await runHook("session-start.mjs", { session_id: "print-1", cwd: os.tmpdir() }, { ...on.env, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" });
  assert.ok(on.daemon.db.getSession("cc-print-1"), "a hand-started claude -p is registered");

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
      const ours = s.hooks[event].flatMap((g) => g.hooks).filter((h) => hookLine(h).includes(`hooks/claude/${file}`));
      assert.equal(ours.length, 1, `${event} in ${dir}`);
      assert.deepEqual(ours[0].args.slice(1, 3), ["--url", "http://127.0.0.1:19999"]);
    }
  }
  const mainSettings = JSON.parse(fs.readFileSync(path.join(main, "settings.json"), "utf8"));
  assert.equal(mainSettings.theme, "dark");
  assert.ok(mainSettings.hooks.Stop.flatMap((g) => g.hooks).some((h) => h.command === foreign.command), "the user's own Stop hook is kept");

  // Again: nothing changes. With a moved repo (stale command) it is replaced, not duplicated.
  assert.ok(syncCliConfigs(opts).filter((r) => r.target.endsWith("-hooks")).every((r) => r.status === "unchanged"));
  const stale = JSON.parse(fs.readFileSync(path.join(example, "settings.json"), "utf8"));
  stale.hooks.Stop[0].hooks[0].command = '"node" "C:/old-place/hooks/claude/stop.mjs" --agent-hub-hook';
  fs.writeFileSync(path.join(example, "settings.json"), JSON.stringify(stale));
  syncCliConfigs(opts);
  const fixed = JSON.parse(fs.readFileSync(path.join(example, "settings.json"), "utf8"));
  const stops = fixed.hooks.Stop.flatMap((g) => g.hooks).filter((h) => hookLine(h).includes("hooks/claude/stop.mjs"));
  assert.equal(stops.length, 1);
  assert.ok(!hookLine(stops[0]).includes("old-place"));
});

// -------------------------------------------------------------- installer: hook commands every shell can run

/** A hook as one line: Claude's exec form keeps the program in `command` and its arguments in `args`. */
function hookLine(h) {
  return [h.command, ...(h.args ?? [])].join(" ");
}

test("installer: the Claude hooks use the exec form (program in command, arguments in args), which runs under bash and PowerShell alike", () => {
  const s = installClaudeHooks({}, { daemonUrl: "http://127.0.0.1:19999", tokenFile: "C:\\x y\\t.token" });
  for (const [event, file] of [["SessionStart", "session-start.mjs"], ["Stop", "stop.mjs"], ["Notification", "notification.mjs"]]) {
    const [h] = s.hooks[event].flatMap((g) => g.hooks);
    // A command line that starts with a quoted path is a PowerShell parse error, and Claude uses PowerShell when it
    // finds no Git Bash: the hook then never runs (seen live). In the exec form no shell parses anything.
    assert.equal(h.command, process.execPath.replaceAll("\\", "/"), `${event}: command is the bare program`);
    assert.ok(!h.command.includes('"'));
    assert.deepEqual(h.args, [path.join(repoRoot, "hooks", "claude", file).replaceAll("\\", "/"), "--url", "http://127.0.0.1:19999", "--token-file", "C:/x y/t.token", "--agent-hub-hook"]);
  }
  // Installing again over the exec form changes nothing; an older marked command line of ours is replaced by it.
  assert.deepEqual(installClaudeHooks(s, { daemonUrl: "http://127.0.0.1:19999", tokenFile: "C:\\x y\\t.token" }), s);
  const old = { hooks: { Stop: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${path.join(repoRoot, "hooks", "claude", "stop.mjs")}" --agent-hub-hook`, timeout: 10 }] }] } };
  const replaced = installClaudeHooks(old, {}).hooks.Stop.flatMap((g) => g.hooks);
  assert.equal(replaced.length, 1);
  assert.ok(Array.isArray(replaced[0].args));
  assert.deepEqual(removeClaudeHooks(installClaudeHooks({}, {})), {}, "uninstall recognises the exec form");
});

test("installer: the Codex and Antigravity hook commands start with a bare program name, valid in bash, PowerShell and cmd", () => {
  for (const provider of ["codex", "antigravity"]) {
    const t = JSON.parse(fs.readFileSync(path.join(repoRoot, "hooks", provider, "hooks.json"), "utf8"));
    for (const h of Object.values(t.hooks).flat().flatMap((g) => g.hooks)) assert.match(h.command, /^node "[^"]+" \w+$/, `${provider}: ${h.command}`);
  }
});

// -------------------------------------------------------------- installer: ownership, uninstall, bad JSON

function sandboxHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-inst-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const main = path.join(home, ".claude");
  const example = path.join(home, ".claude-example");
  fs.mkdirSync(main);
  fs.mkdirSync(example);
  return { home, main, example, archiveDir: path.join(home, "archive"), read: (dir) => JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")) };
}

test("installer: a user's own hook that merely names our script is never changed or removed, only the hub's marked entries are", (t) => {
  const { home, main, example, archiveDir, read } = sandboxHome(t);
  // The review's repro: another checkout's copy of the script, run by the user's own hook.
  const mine = { type: "command", command: "node C:/other/repo/hooks/claude/stop.mjs --mine" };
  const echo = { type: "command", command: "echo user-stop" };
  fs.writeFileSync(path.join(main, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [mine, echo] }] } }));
  const opts = { home, apply: true, archiveDir, claudeHooks: true, claudeProfiles: [main, example] };
  syncCliConfigs(opts);
  syncCliConfigs(opts);
  const stop = read(main).hooks.Stop.flatMap((g) => g.hooks);
  assert.ok(stop.some((h) => h.command === mine.command), "kept");
  assert.ok(stop.some((h) => h.command === echo.command));
  assert.equal(stop.filter((h) => hookLine(h).includes("--agent-hub-hook")).length, 1, "ours is there once");

  const marked = installClaudeHooks({}, {});
  assert.ok(Object.values(marked.hooks).every((g) => hookLine(g[0].hooks[0]).includes("--agent-hub-hook")));
});

test("installer --uninstall: removes only the hub's hooks, prunes what it leaves empty, is idempotent and honours a dry run", (t) => {
  const { home, main, example, archiveDir, read } = sandboxHome(t);
  const foreign = { type: "command", command: "node my-own-hook.mjs" };
  fs.writeFileSync(path.join(main, "settings.json"), JSON.stringify({ theme: "dark", hooks: { Stop: [{ hooks: [foreign] }], PreToolUse: [{ matcher: "Bash", hooks: [foreign] }] } }));
  const opts = { home, apply: true, archiveDir, claudeHooks: true, claudeProfiles: [main, example] };
  syncCliConfigs(opts);
  assert.ok(read(example).hooks.SessionStart, "installed in the second account too");

  const dry = syncCliConfigs({ ...opts, apply: false, uninstall: true }).filter((r) => r.target.endsWith("-hooks"));
  assert.ok(dry.every((r) => r.status === "would_update"));
  assert.ok(read(main).hooks.SessionStart, "a dry run changes nothing");

  const removed = syncCliConfigs({ ...opts, uninstall: true }).filter((r) => r.target.endsWith("-hooks"));
  assert.ok(removed.every((r) => r.status === "updated" && r.backup), "each changed file is backed up first");
  assert.deepEqual(read(main), { theme: "dark", hooks: { Stop: [{ hooks: [foreign] }], PreToolUse: [{ matcher: "Bash", hooks: [foreign] }] } }, "exactly the user's settings are left");
  assert.deepEqual(read(example), {}, "a profile that only had ours ends with no hooks key at all");
  assert.ok(syncCliConfigs({ ...opts, uninstall: true }).filter((r) => r.target.endsWith("-hooks")).every((r) => r.status === "unchanged"), "again: nothing to do");
  assert.deepEqual(removeClaudeHooks({ hooks: { Stop: [{ hooks: [foreign] }] } }), { hooks: { Stop: [{ hooks: [foreign] }] } });
});

test("installer --uninstall --restore-backup: puts back the settings.json that predates the hooks", (t) => {
  const { home, main, archiveDir } = sandboxHome(t);
  const original = JSON.stringify({ theme: "light", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } });
  fs.writeFileSync(path.join(main, "settings.json"), original);
  const opts = { home, apply: true, archiveDir, claudeHooks: true, claudeProfiles: [main] };
  syncCliConfigs(opts);
  // The user then adds something of their own after the install; a restore replaces the file, and says which backup it used.
  const dry = syncCliConfigs({ ...opts, apply: false, uninstall: true, restoreBackup: true }).find((r) => r.target.endsWith("-hooks"));
  assert.equal(dry.status, "would_restore");
  const r = syncCliConfigs({ ...opts, uninstall: true, restoreBackup: true }).find((x) => x.target.endsWith("-hooks"));
  assert.equal(r.status, "restored");
  assert.match(r.restoredFrom, /settings\.json\.bak-/);
  assert.equal(fs.readFileSync(path.join(main, "settings.json"), "utf8"), original);
  assert.ok(r.backup, "what was replaced is backed up too");
  // With no clean backup (none was ever taken) it refuses rather than guess.
  const bare = sandboxHome(t);
  fs.writeFileSync(path.join(bare.main, "settings.json"), "{}");
  assert.equal(syncCliConfigs({ home: bare.home, apply: true, archiveDir: bare.archiveDir, claudeHooks: true, uninstall: true, restoreBackup: true, claudeProfiles: [bare.main] }).find((x) => x.target.endsWith("-hooks")).status, "no_clean_backup");
});

test("installer: a profile whose settings.json is not valid JSON is skipped and named; the others are still done and the bad file is untouched", (t) => {
  const { home, main, example, archiveDir, read } = sandboxHome(t);
  const commented = '{\n  // my notes\n  "theme": "dark"\n}\n';
  fs.writeFileSync(path.join(main, "settings.json"), commented);
  fs.writeFileSync(path.join(home, ".claude.json"), "{ not json");
  const results = syncCliConfigs({ home, apply: true, archiveDir, claudeHooks: true, claudeProfiles: [main, example] });
  const bad = results.filter((r) => r.status === "skipped_invalid_json");
  assert.deepEqual(bad.map((r) => r.target).sort(), ["claude-code", "claude-code-hooks"], "both unreadable files of the main profile are named");
  assert.ok(bad.every((r) => r.error));
  assert.equal(fs.readFileSync(path.join(main, "settings.json"), "utf8"), commented, "not clobbered");
  assert.ok(read(example).hooks.Stop, "the second profile was still done");
});

// -------------------------------------------- delivery needs evidence: the socket sends no receipt

test("a peer that answers with an error line is a failed send, not a delivery", async (t) => {
  const inbox = await inboxServer(t, { reply: JSON.stringify({ type: "error", message: "unknown message type" }) });
  const r = await sendToInbox({ socket: inbox.socket, token: "tok" }, "hi");
  assert.equal(r.ok, false);
  assert.match(r.detail, /answered with an error/);
  const junk = await inboxServer(t, { reply: "not json at all" });
  assert.equal((await sendToInbox({ socket: junk.socket, token: "tok" }, "hi")).ok, false);
});

test("written is not delivered: a peer that reads the line and does nothing with it leaves the message pending (never resent), and the detail says why", async (t) => {
  const { client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 300 } });
  const inbox = await inboxServer(t, { consume: false });
  fake.set({ listing: [entry("sess-ignore-0001", "idle")] });
  await reg(client, "sender");
  await reg(client, "deaf", { provider_session_id: "sess-ignore-0001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const r = await send(client, "sender", "deaf", "are you there");
  assert.equal(r.delivered, false, "never reported delivered without evidence");
  assert.notEqual(r.rung, "inbox", "an ambiguous write is not a failure: the ladder does not fall through to the inbox");
  assert.match(r.detail, /did not appear in the session's transcript within/);
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "pending_confirmation");
  assert.equal(inbox.received.length, 1, "it was written once, which is exactly why this is ambiguous and not a plain failure");
});

test("a session whose transcript is unknown cannot confirm anything: ambiguous, pending", async (t) => {
  const { client, fake } = await start(t, { channelOptions: { confirmMs: 200, home: path.join(os.tmpdir(), "no-such-home-wp3") } });
  const inbox = await inboxServer(t);
  fake.set({ listing: [entry("sess-notrans-001", "idle")] });
  await reg(client, "sender");
  await reg(client, "blind", { provider_session_id: "sess-notrans-001", noTranscript: true, channel_type: "claude_socket", channel_endpoint: { socket: inbox.socket, token: "tok" } });
  const r = await send(client, "sender", "blind", "hello");
  assert.equal(r.delivered, false);
  assert.match(r.detail, /transcript is unknown/);
});

test("a peer that closes the moment it is connected is not a delivery", async (t) => {
  const { client, fake } = await start(t, { channelOptions: { confirmMs: 200 } });
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\wp3-closer-${rand()}` : path.join(os.tmpdir(), `wp3-closer-${rand()}.sock`);
  const server = net.createServer((c) => c.destroy());
  await new Promise((r) => server.listen(socket, r));
  t.after(() => new Promise((r) => server.close(r)));
  const transcript = path.join(os.tmpdir(), `wp3-closer-${rand()}.jsonl`);
  fs.writeFileSync(transcript, "");
  t.after(() => fs.rmSync(transcript, { force: true }));
  fake.set({ listing: [entry("sess-closer-0001", "idle")] });
  await reg(client, "sender");
  await reg(client, "slammer", { provider_session_id: "sess-closer-0001", channel_type: "claude_socket", channel_endpoint: { socket, token: "tok", transcript_path: transcript } });
  const r = await send(client, "sender", "slammer", "hello");
  assert.equal(r.delivered, false);
});

test("a megabyte message is cut to a safe size, the whole of it goes to a file the model is pointed at, and it is still delivered with evidence", async (t) => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-spill-"));
  t.after(() => fs.rmSync(spillDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const { client, fake } = await start(t, { channelOptions: { spillDir } });
  const inbox = await inboxServer(t);
  fake.set({ listing: [entry("sess-big-000001", "idle")] });
  await reg(client, "sender");
  await reg(client, "reader", { provider_session_id: "sess-big-000001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const body = "BEGIN " + "x".repeat(1_000_000) + " END";
  const r = await send(client, "sender", "reader", body);
  assert.equal(r.delivered, true, r.detail);
  const wire = inbox.received[0].at(-1).message.content;
  assert.ok(wire.length <= 32_000, `sent ${wire.length} characters`);
  assert.match(wire, new RegExp(`msg_id=${r.message.msg_id}`), "the header survives the cut");
  const file = /Read the whole of it from (\S+\.txt)/.exec(wire)?.[1];
  assert.ok(file, "the text says where the rest is");
  const full = fs.readFileSync(file, "utf8");
  assert.ok(full.includes("BEGIN ") && full.includes(" END") && full.length > 1_000_000, "the file holds the whole message");
  assert.match(r.detail, /seen in the session's transcript; \d+ characters, the rest is in/);
});

test("socket support is gated on the Claude Code versions whose line format is known: a newer or older one goes to the fallback", async (t) => {
  assert.deepEqual(parseClaudeVersion("2.1.335 (Claude Code)"), [2, 1, 335]);
  assert.equal(wireRefusal([2, 1, 335]), null);
  assert.equal(wireRefusal([2, 1, 999]), null, "new patch releases of a known minor are fine");
  assert.match(wireRefusal([2, 2, 0]), /newer than 2\.1\.x.*last exercised on 2\.1\.335/);
  assert.match(wireRefusal([3, 0, 1]), /newer than/);
  assert.match(wireRefusal([2, 1, 233]), /older than 2\.1\.234/);

  for (const [version, expected] of [["2.2.0", /newer than 2\.1\.x/], ["2.1.100", /older than 2\.1\.234/]]) {
    const { client, fake } = await start(t);
    const inbox = await inboxServer(t);
    fake.set({ version, listing: [entry("sess-version-001", "idle")] });
    await reg(client, "sender");
    await reg(client, "guarded", { provider_session_id: "sess-version-001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
    const r = await send(client, "sender", "guarded", "hello");
    assert.equal(r.delivered, false, version);
    assert.match(r.detail, expected);
    assert.equal(inbox.received.length, 0, "nothing was written to a socket whose format is unknown");
  }
});

// ------------------------------------------------ a resume that never shows up does not strand the session

test("a resumed process that is never seen and then dies does not leave the session uncertain for good: after the window it is released and the next message resumes it", async (t) => {
  const { client, fake, daemon } = await start(t, { channelOptions: { liveHintMs: 1500, pidWaitMs: 50 } });
  await reg(client, "sender");
  await reg(client, "ghost", { provider_session_id: "sess-ghost-00001", status: "stopped", cwd: os.tmpdir() });
  fake.set({ listing: [], short: "ghost001" }); // claude --bg answers, but no process is ever listed (it died at once)

  const first = await send(client, "sender", "ghost", "first");
  assert.equal(first.rung, "resume");
  const within = await send(client, "sender", "ghost", "second, right away");
  assert.notEqual(within.rung, "resume", "inside the window the session counts as live: no second resume");
  assert.equal(fake.callsOf("--bg").length, 1);

  // Wait for the release itself once the window is over (the process never appeared), not a fixed 1700 ms against the
  // 1500 ms window: under load the window, counted from the resume, had not always run out by then (audit round 9 T2).
  let status;
  for (const end = Date.now() + 15_000; (status = await client.sessionStatus("ghost")).state !== "stopped"; ) {
    assert.ok(Date.now() < end, `released, not uncertain: ${JSON.stringify(status.evidence)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const later = await send(client, "sender", "ghost", "third");
  // Oldest first: the second message, which was waiting, is the one carried by the new resume; the third queues behind it.
  assert.equal(fake.callsOf("--bg").length, 2, `resumed again: ${later.detail}`);
  assert.equal(daemon.db.getMessage(within.message.msg_id).delivered_by, "claude --bg --resume");
  assert.equal(daemon.db.getMessage(later.message.msg_id).delivery_status, "queued", "in order, behind it");
});

test("a released session that does show up in the listing later is live again, and one with a known pid is not released while that process runs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-release-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cli = fakeCli(dir, { listing: [], short: "rel00001" });
  for (const sid of ["sess-release-001", "sess-release-002"]) writeTranscript(path.join(dir, ".claude"), sid);
  const channel = createClaudeChannels({ command: cli.command, profiles: () => [{ account: "main", configDir: null }], liveHintMs: 600, pidWaitMs: 50, home: dir });
  const session = { session_id: "s", provider_session_id: "sess-release-001", cwd: os.tmpdir(), channel_endpoint: {} };
  const req = { session, message: { msg_id: "m1", kind: "progress", body: "x", from_session_id: "f" }, envelope: "env", mode: "queue" };
  const r = await channel.ops.resume.run(req);
  assert.equal(r.ok, true);
  assert.equal((await channel.list()).get("sess-release-001").state, "busy");
  await new Promise((res) => setTimeout(res, 700));
  assert.equal((await channel.list()).get("sess-release-001").state, "notLoaded", "window over, never seen: released");
  cli.set({ listing: [entry("sess-release-001", "idle")] });
  assert.equal((await channel.list()).get("sess-release-001").state, "idle", "it came up after all: live again");
  cli.set({ listing: [] });
  assert.equal((await channel.list()).has("sess-release-001"), false, "and a session that is simply not listed is unknown again, not stopped");

  // A resumed process whose pid is known stays live while it runs, however long the listing lags.
  cli.set({ listing: [entry("sess-release-002", "busy")] });
  const known = await channel.ops.resume.run({ ...req, session: { ...session, provider_session_id: "sess-release-002" } });
  assert.equal(known.session.pid, process.pid);
  cli.set({ listing: [] });
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual((await channel.list()).get("sess-release-002"), { state: "busy", pid: process.pid });
});

// ------------------------------------- exactly once: an ambiguous write is never socket-written again

const occurrences = (file, id) => (fs.readFileSync(file, "utf8").match(new RegExp(`msg_id=${id}(?![\\w-])`, "g")) ?? []).length;

async function untilDelivered(daemon, msgId, ms = 8000) {
  for (let i = 0; i < ms / 50; i++) {
    if (["delivered", "acked"].includes(daemon.db.getMessage(msgId).delivery_status)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

test("a transcript that is written late is one delivery, not two: the ladder's confirm() finds it and nothing is written again", async (t) => {
  const { client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 300, recheckMs: 2000 }, options: { confirmMs: 1200 } });
  const inbox = await inboxServer(t, { delayMs: 700 });
  fake.set({ listing: [entry("sess-late-000001", "idle")] });
  await reg(client, "sender");
  await reg(client, "slowpoke", { provider_session_id: "sess-late-000001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const r = await send(client, "sender", "slowpoke", "hello");
  assert.equal(r.delivered, false, "the first attempt cannot see it yet");
  assert.match(r.detail, /not written again/);
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "pending_confirmation", "parked, not resent and not sent to the inbox");
  assert.equal(await untilDelivered(daemon, r.message.msg_id), true, "confirm() sees it in the transcript and marks it delivered");
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(inbox.received.length, 1, "written to the socket once");
  assert.equal(occurrences(inbox.transcript, r.message.msg_id), 1, "one copy in the session");
});

test("a transcript compacted between the write and the check is searched from its start: one copy, delivered", async (t) => {
  const { client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 200, recheckMs: 2000 }, options: { confirmMs: 1200 } });
  // The file is long when the offset is taken, then replaced by a shorter one that the message lands in, late.
  const inbox = await inboxServer(t, { compact: true, delayMs: 500, prefill: JSON.stringify({ filler: "x".repeat(4000) }) + "\n" });
  fake.set({ listing: [entry("sess-compact-001", "idle")] });
  await reg(client, "sender");
  await reg(client, "shrinker", { provider_session_id: "sess-compact-001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const r = await send(client, "sender", "shrinker", "hello");
  assert.equal(await untilDelivered(daemon, r.message.msg_id), true);
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(inbox.received.length, 1, "not the four copies a stale offset used to produce");
  assert.equal(occurrences(inbox.transcript, r.message.msg_id), 1);
});

const drainEnv = (dir, daemon) => {
  const tokenFile = path.join(dir, "hook.token");
  fs.writeFileSync(tokenFile, TOKEN);
  return { AGENT_HUB_HOME: dir, AGENT_HUB_DAEMON_URL: daemon.address, AGENT_HUB_DAEMON_TOKEN_FILE: tokenFile, CLAUDE_CODE_ENTRYPOINT: "cli" };
};

/** An inbox that is not listening: the write fails outright, which is a failure and not an ambiguous result. */
const deadInbox = (t, prefill = "") => {
  const socket = process.platform === "win32" ? `\\\\.\\pipe\\wp3-dead-${rand()}` : path.join(os.tmpdir(), `wp3-dead-${rand()}.sock`);
  const transcript = path.join(os.tmpdir(), `wp3-dead-transcript-${rand()}.jsonl`);
  fs.writeFileSync(transcript, prefill);
  t.after(() => fs.rmSync(transcript, { force: true }));
  return { transcript, endpoint: () => ({ socket, token: "tok", transcript_path: transcript }) };
};

test("a message that is written and never seen is written once, parked through every retry, settled as unconfirmed with its sender told, and never handed to the Stop-hook drain", async (t) => {
  const { dir, client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 100, recheckMs: 100 }, options: { confirmMs: 700 } });
  const inbox = await inboxServer(t, { consume: false });
  fake.set({ listing: [entry("sess-never-00001", "idle")] });
  await reg(client, "sender");
  await reg(client, "cc-never", { session_id: "cc-never-00001", provider_session_id: "never-00001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const r = await send(client, "sender", "cc-never-00001", "please read this");
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "pending_confirmation");
  await new Promise((res) => setTimeout(res, 1600)); // past the confirmation deadline and every retry the ladder would make
  assert.equal(inbox.received.length, 1, "one socket write, never a second");
  const row = daemon.db.getMessage(r.message.msg_id);
  assert.equal(row.delivery_status, "failed");
  assert.match(row.delivery_detail, /delivery unconfirmed/);
  assert.equal(daemon.db.getInbox("sender").some((m) => /delivery unconfirmed/.test(m.body)), true, "the sender was told");
  const hook = await runHook("stop.mjs", { session_id: "never-00001", cwd: os.tmpdir(), transcript_path: inbox.transcript, stop_hook_active: false }, drainEnv(dir, daemon));
  assert.equal(hook.stdout, "", "an ambiguous message is not resent by the drain either");
  assert.equal(inbox.received.length, 1);
});

test("a message whose socket write failed outright stays queued and the Stop-hook drain hands it over exactly once", async (t) => {
  const { dir, client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 100, recheckMs: 100 } });
  const inbox = deadInbox(t);
  fake.set({ listing: [entry("sess-dead-000001", "idle")] });
  await reg(client, "sender");
  await reg(client, "cc-dead", { session_id: "cc-dead-000001", provider_session_id: "dead-000001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const r = await send(client, "sender", "cc-dead-000001", "please read this");
  await new Promise((res) => setTimeout(res, 1200)); // every retry the ladder will make
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "queued");

  const env = drainEnv(dir, daemon);
  const hook = await runHook("stop.mjs", { session_id: "dead-000001", cwd: os.tmpdir(), transcript_path: inbox.transcript, stop_hook_active: false }, env);
  const decision = JSON.parse(hook.stdout);
  assert.equal(decision.decision, "block");
  assert.match(decision.reason, new RegExp(`msg_id=${r.message.msg_id}`));
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "acked");
  const again = await runHook("stop.mjs", { session_id: "dead-000001", cwd: os.tmpdir(), transcript_path: inbox.transcript, stop_hook_active: false }, env);
  assert.equal(again.stdout, "", "handed over once");
});

test("an ambiguous message that turns up in the transcript late is settled by confirm() at the session's next turn end, with no resend; a queued one the transcript shows is acknowledged by the drain, not handed over twice; ids match as whole tokens", async (t) => {
  const { dir, client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 100, recheckMs: 100 } });
  const written = await inboxServer(t, { consume: false });
  fake.set({ listing: [entry("sess-skip-000001", "idle")] });
  await reg(client, "sender");
  await reg(client, "cc-skip", { session_id: "cc-skip-000001", provider_session_id: "skip-000001", channel_type: "claude_socket", channel_endpoint: written.endpoint() });
  const late = await send(client, "sender", "cc-skip-000001", "arrived late", { msg_id: "q-10" });
  assert.equal(daemon.db.getMessage(late.message.msg_id).delivery_status, "pending_confirmation", "written, not seen: parked");
  // The session writes q-10 into its transcript after all.
  fs.appendFileSync(written.transcript, JSON.stringify({ content: "[agent-hub] message from sender (claude/main) msg_id=q-10 kind=progress\narrived late" }) + "\n");
  const env = drainEnv(dir, daemon);
  const hook = await runHook("stop.mjs", { session_id: "skip-000001", cwd: os.tmpdir(), transcript_path: written.transcript, stop_hook_active: false }, env);
  assert.equal(hook.stdout, "", "nothing queued, so nothing is handed over");
  for (let i = 0; i < 40 && daemon.db.getMessage(late.message.msg_id).delivery_status === "pending_confirmation"; i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(["delivered", "acked"].includes(daemon.db.getMessage(late.message.msg_id).delivery_status), true, "the turn end asked confirm(), which found it");
  assert.equal(written.received.length, 1, "written to the socket once");

  // A second recipient whose socket write failed outright: r-1 is queued for the drain, r-10 is already in its transcript.
  // r-1 is a prefix of r-10 and must not be taken for it.
  const dead = deadInbox(t);
  fake.set({ listing: [entry("sess-skip-000001", "idle"), entry("sess-skip-000002", "idle")] });
  await reg(client, "cc-skip2", { session_id: "cc-skip-000002", provider_session_id: "skip-000002", channel_type: "claude_socket", channel_endpoint: dead.endpoint() });
  const seen = await send(client, "sender", "cc-skip-000002", "arrived by another route", { msg_id: "r-10" });
  const other = await send(client, "sender", "cc-skip-000002", "never arrived", { msg_id: "r-1" });
  // Wait for the event, not a fixed slack: the ladder has made every retry of r-10 it will (queued, no next attempt; r-1
  // waits behind it untried). A retry still
  // due when r-10 lands in the transcript would find it there and mark it delivered before the drain could ack it (audit
  // round 8 T1: under load the 1200 ms sleep was not always enough).
  const settled = (id, tried) => {
    const m = daemon.db.getMessage(id);
    return m.delivery_status === "queued" && m.attempts >= tried && m.next_attempt_at === null;
  };
  for (const end = Date.now() + 15_000; !(settled(seen.message.msg_id, 1) && settled(other.message.msg_id, 0)); ) {
    assert.ok(Date.now() < end, `the ladder never stopped retrying: ${JSON.stringify([daemon.db.getMessage("r-10"), daemon.db.getMessage("r-1")])}`);
    await new Promise((res) => setTimeout(res, 25));
  }
  fs.appendFileSync(dead.transcript, JSON.stringify({ content: "[agent-hub] message from sender (claude/main) msg_id=r-10 kind=progress\narrived by another route" }) + "\n");
  const hook2 = await runHook("stop.mjs", { session_id: "skip-000002", cwd: os.tmpdir(), transcript_path: dead.transcript, stop_hook_active: false }, env);
  const reason = JSON.parse(hook2.stdout).reason;
  assert.match(reason, /msg_id=r-1 /);
  assert.doesNotMatch(reason, /msg_id=r-10/, "already in the session: not handed over again");
  assert.equal(daemon.db.getMessage(seen.message.msg_id).delivery_status, "acked", "but acknowledged, so it is not drained forever");
  assert.equal(daemon.db.getMessage(other.message.msg_id).delivery_status, "acked");
});

test("a copy already in the transcript is the delivery: a fresh channel (a daemon restart) writes nothing to the socket", async (t) => {
  const inbox = await inboxServer(t, { prefill: JSON.stringify({ content: "[agent-hub] message from x (claude/main) msg_id=m-already kind=progress" }) + "\n" });
  const channel = createClaudeChannels({ command: { command: process.execPath, args: ["-e", "0"] }, profiles: () => [] });
  const out = await channel.ops.wake.run({
    session: { session_id: "s", account: "main", provider_session_id: "p", channel_endpoint: inbox.endpoint(), human_attended: false },
    message: { msg_id: "m-already", kind: "progress", body: "x", from_session_id: "x" },
    envelope: "[agent-hub] message from x (claude/main) msg_id=m-already kind=progress\nx",
    mode: "queue",
  });
  assert.equal(out.ok, true);
  assert.match(out.detail, /already in the session's transcript/);
  assert.equal(inbox.received.length, 0);
});

test("msg_id is matched as a whole token", () => {
  assert.equal(messageIdPresent("... msg_id=abc-10 kind=progress", "abc-1"), false);
  assert.equal(messageIdPresent("... msg_id=abc-1 kind=progress", "abc-1"), true);
  assert.equal(messageIdPresent("... msg_id=abc-1", "abc-1"), true, "at the end of the text");
  assert.equal(messageIdPresent("msg_id=aXb kind=x", "a.b"), false, "the id is not a pattern");
  assert.equal(messageIdPresent("msg_id=a.b kind=x", "a.b"), true);
});

// ------------------------------------------------------------------------ a refused version is loud

test("a refused Claude Code version raises one warning, however many messages follow, and AGENT_HUB_CLAUDE_WIRE_MAX widens the range", async (t) => {
  const warnings = [];
  const { client, fake } = await start(t, { channelOptions: { onWarning: (m) => warnings.push(m) } });
  const inbox = await inboxServer(t);
  fake.set({ version: "2.2.0", listing: [entry("sess-warn-000001", "idle")] });
  await reg(client, "sender");
  await reg(client, "careful", { provider_session_id: "sess-warn-000001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  await send(client, "sender", "careful", "one");
  await send(client, "sender", "careful", "two");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /inbox socket is not being used.*2\.2\.0.*AGENT_HUB_CLAUDE_WIRE_MAX/);
  assert.equal(inbox.received.length, 0);

  process.env.AGENT_HUB_CLAUDE_WIRE_MAX = "2.2";
  try {
    const wide = await start(t);
    const inbox2 = await inboxServer(t);
    wide.fake.set({ version: "2.2.0", listing: [entry("sess-wide-000001", "idle")] });
    await reg(wide.client, "sender");
    await reg(wide.client, "open", { provider_session_id: "sess-wide-000001", channel_type: "claude_socket", channel_endpoint: inbox2.endpoint() });
    assert.equal((await send(wide.client, "sender", "open", "hi")).delivered, true);
  } finally {
    delete process.env.AGENT_HUB_CLAUDE_WIRE_MAX;
  }
});

// ------------------------------------------------------------------------------------ spill files

test("spill files: named by a hash (no two ids share one), owner-only, pruned after seven days, and removed when the Stop hook acks the message", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-spill2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const big = (c) => c.repeat(500);
  const a = fitEnvelope(big("A"), 100, "a/b", dir);
  const b = fitEnvelope(big("B"), 100, "a_b", dir);
  assert.notEqual(a.spilled, b.spilled, "the old sanitised names collided on these two");
  assert.match(path.basename(a.spilled), /^[0-9a-f]{32}\.txt$/);
  assert.equal(path.basename(a.spilled), spillFileName("a/b"));
  assert.equal(fs.readFileSync(a.spilled, "utf8"), big("A"));
  assert.equal(fs.readFileSync(b.spilled, "utf8"), big("B"));
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(a.spilled).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o077, 0, "the directory is not readable by others");
  }

  // Older than seven days is removed the next time one is written; a file that is not ours, or a recent one, is left.
  const old = path.join(dir, spillFileName("ancient"));
  fs.writeFileSync(old, "old");
  const eightDays = (Date.now() - 8 * 86_400_000) / 1000;
  fs.utimesSync(old, eightDays, eightDays);
  fs.writeFileSync(path.join(dir, "keep.txt"), "mine");
  fs.utimesSync(path.join(dir, "keep.txt"), eightDays, eightDays);
  fitEnvelope(big("C"), 100, "c", dir);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(path.join(dir, "keep.txt")), true);
  assert.equal(fs.existsSync(a.spilled), true);
  assert.equal(pruneSpill(dir, 1, Date.now() + 10_000), 3, "with a one-millisecond age every spill file goes, and only those");

  // The Stop hook removes the file of a message it hands over and acks.
  const { dir: sdir, client, fake, daemon } = await start(t, { channelOptions: { confirmMs: 100, recheckMs: 100, spillDir: dir, socketMaxChars: 200 } });
  const inbox = deadInbox(t); // the write fails outright, so the message is queued for the Stop-hook drain
  fake.set({ listing: [entry("sess-spill-00001", "idle")] });
  await reg(client, "sender");
  await reg(client, "cc-spill", { session_id: "cc-spill-00001", provider_session_id: "spill-00001", channel_type: "claude_socket", channel_endpoint: inbox.endpoint() });
  const r = await send(client, "sender", "cc-spill-00001", "z".repeat(2000));
  const file = path.join(dir, spillFileName(r.message.msg_id));
  assert.equal(fs.existsSync(file), true, "spilled when the socket write was attempted");
  const tokenFile = path.join(sdir, "hook.token");
  fs.writeFileSync(tokenFile, TOKEN);
  await runHook("stop.mjs", { session_id: "spill-00001", cwd: os.tmpdir(), transcript_path: inbox.transcript, stop_hook_active: false }, { AGENT_HUB_HOME: sdir, AGENT_HUB_SPILL_DIR: dir, AGENT_HUB_DAEMON_URL: daemon.address, AGENT_HUB_DAEMON_TOKEN_FILE: tokenFile, CLAUDE_CODE_ENTRYPOINT: "cli" });
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "acked");
  assert.equal(fs.existsSync(file), false, "removed when acked");
  void createHash;
});

// ------------------------------------------------------- installer: the old unmarked hooks it wrote itself

test("installer: the unmarked hooks an earlier version of this script wrote are replaced and removed, by exact match only", (t) => {
  const { home, main, archiveDir, read } = sandboxHome(t);
  const fwd = (x) => x.replaceAll("\\", "/");
  const script = fwd(path.join(repoRoot, "hooks", "claude", "stop.mjs"));
  const legacy = { type: "command", command: `"${fwd(process.execPath)}" "${script}" --url "http://127.0.0.1:8786"` };
  const legacyBare = { type: "command", command: `"node" "${script}"` };
  // Look-alikes that are the user's: another checkout, the same script with an extra argument of theirs, an unquoted form.
  const otherRepo = { type: "command", command: '"node" "C:/other/repo/hooks/claude/stop.mjs"' };
  const extraArg = { type: "command", command: `"node" "${script}" --mine` };
  const unquoted = { type: "command", command: `node ${script}` };
  fs.writeFileSync(path.join(main, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [legacy, legacyBare, otherRepo, extraArg, unquoted] }] } }));
  const opts = { home, apply: true, archiveDir, claudeHooks: true, claudeProfiles: [main] };
  syncCliConfigs(opts);
  const commands = read(main).hooks.Stop.flatMap((g) => g.hooks).map(hookLine);
  assert.ok(!commands.includes(legacy.command) && !commands.includes(legacyBare.command), "both old forms are gone");
  for (const mine of [otherRepo, extraArg, unquoted]) assert.ok(commands.includes(mine.command), `kept: ${mine.command}`);
  assert.equal(commands.filter((c) => c.includes("--agent-hub-hook")).length, 1, "one hook of ours, no duplicate");

  // Uninstall also clears the old forms, still touching nothing else.
  fs.writeFileSync(path.join(main, "settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [legacy, extraArg] }] } }));
  syncCliConfigs({ ...opts, uninstall: true });
  assert.deepEqual(read(main).hooks.Stop, [{ hooks: [extraArg] }]);
});

test("F6: an AGENT_HUB_CLAUDE_BIN that is a plain .cmd is a spawn error, not a rejected promise (Node throws EINVAL synchronously)", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claude-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cmd = path.join(dir, "claude.cmd");
  fs.writeFileSync(cmd, "@echo off\r\necho hi\r\n");
  const r = await runClaude({ command: cmd, args: [] }, ["agents", "--json"]);
  assert.equal(r.code, null);
  assert.match(r.spawnError, /is a \.cmd or \.bat file/);
  assert.equal(r.refused, true);
});

test("audit round 8 F1/F2: a .cmd AGENT_HUB_CLAUDE_BIN says nothing was started, and the refusal is final (resume and start)", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claude-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cmd = path.join(dir, "claude.bat");
  fs.writeFileSync(cmd, "@echo off\r\necho hi\r\n");
  writeTranscript(path.join(dir, ".claude"), "s-cmd");
  const channel = createClaudeChannels({ command: { command: cmd, args: [] }, profiles: () => [{ account: "main", configDir: null }], home: dir });
  const message = { msg_id: "m-cmd", body: "hi" };
  const resumed = await channel.ops.resume.run({ session: { session_id: "claude:s-cmd", provider_session_id: "s-cmd", cwd: dir }, message, envelope: "hi", mode: "queue" });
  const started = await channel.ops.start.run({ session: { session_id: "claude:new", cwd: dir }, message, envelope: "hi", mode: "queue" });
  for (const out of [resumed, started]) {
    assert.equal(out.ok, false);
    assert.notEqual(out.ambiguous, true);
    assert.equal(out.permanent, true);
    assert.match(out.detail, /^claude could not be started \(.*\.cmd or \.bat file.*\); nothing was started$/s);
  }
});

// PR #44 review: only a .cmd that is there and is not an npm shim is refused for good. One that is not installed yet, or an
// npm shim whose script is missing part way through an install or upgrade, can start a moment later: retried, not final.
test("PR #44 review: a claude .cmd that is missing or half installed is not a final refusal (resume and start)", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claude-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, "not-installed-yet.cmd");
  const halfInstalled = path.join(dir, "half.cmd");
  fs.writeFileSync(halfInstalled, ["@echo off", '"%_prog%" "%dp0%\\node_modules\\gone\\cli.js" %*', ""].join("\r\n"));
  for (const cmd of [missing, halfInstalled]) {
    const r = await runClaude({ command: cmd, args: [] }, ["agents", "--json"]);
    assert.ok(r.spawnError);
    assert.notEqual(r.refused, true, cmd);
    writeTranscript(path.join(dir, ".claude"), "s-cmd");
    const channel = createClaudeChannels({ command: { command: cmd, args: [] }, profiles: () => [{ account: "main", configDir: null }], home: dir });
    const message = { msg_id: "m-cmd", body: "hi" };
    const resumed = await channel.ops.resume.run({ session: { session_id: "claude:s-cmd", provider_session_id: "s-cmd", cwd: dir }, message, envelope: "hi", mode: "queue" });
    const started = await channel.ops.start.run({ session: { session_id: "claude:new", cwd: dir }, message, envelope: "hi", mode: "queue" });
    for (const out of [resumed, started]) {
      assert.equal(out.ok, false);
      assert.notEqual(out.ambiguous, true);
      assert.notEqual(out.permanent, true, cmd);
      assert.match(out.detail, /nothing was started$/);
    }
  }
});

// Audit round 10 F1: cloud push passed the message as a command-line argument, so one over Windows' 32,767-character
// limit could never start (spawn ENAMETOOLONG), and the spawn error was dropped: the detail read "claude -p --cloud failed: ".
const BIG = "[agent-hub] message from peer msg_id=big1\r\n" + Array.from({ length: 1100 }, (_, i) => `${i} naïve café ✓ 日本語 🚀 "q" \ %PATH%`).join("\n") + "\nEND";

test("cloud_push sends a message over the command-line limit on stdin, intact, with nothing of it on the command line", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit10-cloud-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cli = fakeCli(dir);
  const channel = createClaudeChannels({ command: cli.command, profiles: () => [{ account: "main", configDir: null }], home: dir });
  assert.ok(BIG.length > 32_767, `${BIG.length}`);
  const out = await channel.ops.cloud_push.run({ session: { session_id: "lane", provider_session_id: "session_01X", account: "main" }, envelope: BIG, message: { msg_id: "big1" }, mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  const [call] = cli.callsOf("-p");
  assert.deepEqual(call.args, ["-p", "--cloud", "session_01X", "--output-format", "json"]);
  assert.equal(fs.readFileSync(path.join(dir, "fake-claude.json.stdin"), "utf8"), BIG, "the whole message, unicode and line breaks intact");
});

// Follow-up to #47: a cloud push follows the rule of a local resume or start. A claude that is missing (part way through an
// upgrade) or an npm shim whose script is not there yet can start a moment later, so it is not final; it is marked
// `notStarted`, which the ladder retries inside its bound. Only a refused binary (a .cmd that is not an npm shim) is final.
test("cloud_push that cannot start claude says why; a missing claude is not final, it is retried in the ladder's bound", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit10-cloud-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const missing = path.join(dir, "no-such-claude.exe");
  const channel = createClaudeChannels({ command: { command: missing, args: [] }, profiles: () => [{ account: "main", configDir: null }], home: dir });
  const out = await channel.ops.cloud_push.run({ session: { session_id: "lane", provider_session_id: "session_01X", account: "main" }, envelope: "hi", message: { msg_id: "m" }, mode: "queue" });
  assert.equal(out.ok, false);
  assert.notEqual(out.permanent, true, "a binary missing mid-upgrade can start a moment later");
  assert.equal(out.notStarted, true);
  assert.match(out.detail, /^claude could not be started \(.*ENOENT.*\); nothing was sent to the cloud session$/s);
});

test("cloud_push: a refused .cmd claude is final; a half-installed npm shim is not (the #44/#46 rule)", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff10-cloud-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const refused = path.join(dir, "claude.bat");
  fs.writeFileSync(refused, "@echo off\r\necho hi\r\n");
  const half = path.join(dir, "half.cmd");
  fs.writeFileSync(half, ["@echo off", '"%_prog%" "%dp0%\\node_modules\\gone\\cli.js" %*', ""].join("\r\n"));
  const push = (command) =>
    createClaudeChannels({ command: { command, args: [] }, profiles: () => [{ account: "main", configDir: null }], home: dir }).ops.cloud_push.run({
      session: { session_id: "lane", provider_session_id: "session_01X", account: "main" },
      envelope: "hi",
      message: { msg_id: "m" },
      mode: "queue",
    });
  const final = await push(refused);
  assert.equal(final.permanent, true);
  assert.notEqual(final.notStarted, true);
  assert.match(final.detail, /\.cmd or \.bat file.*nothing was sent to the cloud session$/s);
  const retried = await push(half);
  assert.notEqual(retried.permanent, true);
  assert.equal(retried.notStarted, true);
  assert.match(retried.detail, /does not exist/);
});

async function cloudPushNotices(t, command, unresumableMs, args = []) {
  const { client } = await start(t, { channelOptions: { command: { command, args } }, options: { unresumableMs } });
  await reg(client, "sender");
  await reg(client, "lane", { status: "cloud", provider_session_id: "session_01X", channel_type: "mcp_poll", channel_endpoint: { cloud: true, provider: "claude", cloud_session_id: "session_01X" } });
  const sent = await send(client, "sender", "lane", "hello cloud", { kind: "question" });
  const id = sent.message.msg_id;
  let row;
  for (const end = Date.now() + 20_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    row = (await client.getInbox("lane", false)).messages.find((m) => m.msg_id === id);
    const st = row?.delivery_status;
    if (st && st !== "queued" && st !== "pending") break;
  }
  await new Promise((r) => setTimeout(r, 500)); // a retry would have run by now (retry.baseMs is 20 ms)
  const notes = (await client.getInbox("sender", false)).messages.filter((m) => String(m.body).includes(id));
  return { row, notes };
}

// End to end through the ladder: a claude that cannot be started is retried, as a local resume is, inside the bound, and
// then the message is failed with exactly one notice (the unread interim one is withdrawn). Before, it was failed at once.
test("a cloud push whose claude is missing is retried inside the bound, then failed with one FAILED notice to the sender", async (t) => {
  const { row, notes } = await cloudPushNotices(t, path.join(os.tmpdir(), "no-such-claude-ff10.exe"), 600);
  assert.equal(row.delivery_status, "failed", JSON.stringify(row));
  assert.ok(row.attempts >= 2, `retried before failing (attempts ${row.attempts})`);
  assert.equal(notes.length, 1, JSON.stringify(notes.map((m) => m.body)));
  assert.match(notes[0].body, /FAILED: cloud push failed \(.*claude could not be started .*nothing was sent to the cloud session.*Send it again once that is fixed\./s);
});

test("a cloud push whose claude is a refused .cmd is failed at once, with one FAILED notice and no retry", { skip: process.platform !== "win32" ? "Windows only" : false }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ff10-cloud-bat-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const bat = path.join(dir, "claude.bat");
  fs.writeFileSync(bat, "@echo off\r\necho hi\r\n");
  // A long bound: a refused binary must not wait for it.
  const { row, notes } = await cloudPushNotices(t, bat, 60_000);
  assert.equal(row.delivery_status, "failed", JSON.stringify(row));
  assert.ok(row.attempts <= 1, `not retried (attempts ${row.attempts})`);
  assert.equal(notes.length, 1, JSON.stringify(notes.map((m) => m.body)));
  assert.match(notes[0].body, /FAILED: cloud push failed \(.*\.cmd or \.bat file.*will not be retried/s);
});

// Audit round 11 F1: a cloud push that starts and then fails (claude exit 1 after reading the message) was retried without
// bound: `retry: true`, never bounded, parked with no retry time once its attempts ran out, and then tried again by every
// drain. The poller PATCHes the lane's endpoint and reports a turn end each time it sees one, and each forced a drain, so a
// push that landed before failing drove itself for ever. Now it is retried inside the same bound as a push that could not
// start, then failed with one FAILED notice, and nothing about the lane re-drives it before its time.
test("a cloud push that starts and then fails is bounded: no loop from the poller's turn ends, one FAILED notice, then silence", async (t) => {
  const { mock } = await import("node:test");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit11-loop-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cli = fakeCli(dir, { push: "fail" });
  // The default 60 s bound; maxAttempts 4 is what used to park the message after 4 tries.
  const { client, daemon } = await start(t, { cli });
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.after(() => mock.timers.reset());
  const endpoint = { cloud: true, provider: "claude", cloud_session_id: "session_01X" };
  await reg(client, "sender");
  await reg(client, "lane", { status: "cloud", provider_session_id: "session_01X", channel_type: "mcp_poll", channel_endpoint: endpoint });
  const id = (await send(client, "sender", "lane", "hello cloud", { kind: "question" })).message.msg_id;
  const pushes = () => cli.callsOf("-p").length;
  const row = () => daemon.db.getMessage(id);
  const settle = () => new Promise((r) => setTimeout(r, 250));
  await settle();
  assert.ok(pushes() >= 1, "the push started");

  // The poller every 10 s of fake time for 5 minutes: each tick reports a turn end on the lane (as a push that landed would
  // cause) and PATCHes its endpoint with last_turn_ended_at, exactly what CloudPoller does.
  const perTick = [];
  let failedAtTick = -1;
  for (let tick = 0; tick < 30; tick++) {
    mock.timers.tick(10_000);
    await client.notify({ event: "turn_end", session_id: "lane", event_id: `cloud-poll:lane:${Date.now()}` });
    await client.updateSession("lane", { channel_endpoint: { ...endpoint, last_turn_ended_at: Date.now() } });
    await settle();
    perTick.push(pushes());
    if (failedAtTick < 0 && row().delivery_status === "failed") failedAtTick = tick;
  }
  assert.equal(row().delivery_status, "failed", JSON.stringify(row()));
  assert.ok(failedAtTick >= 0 && failedAtTick <= 7, `failed once the 60 s bound passed (tick ${failedAtTick}, pushes per tick ${perTick})`);
  assert.ok(pushes() <= 12, `attempts bounded (${pushes()} pushes over 5 min, per tick ${perTick})`);
  // Nothing after the failure: the last 20 ticks of turn ends and PATCHes started no push.
  assert.equal(perTick.at(-1), perTick[failedAtTick], `no push after the failure (per tick ${perTick})`);
  const notes = (await client.getInbox("sender", false)).messages.filter((m) => String(m.body).includes(id));
  assert.equal(notes.length, 1, `one notice, the interim one withdrawn: ${JSON.stringify(notes.map((m) => m.body))}`);
  assert.match(notes[0].body, /FAILED: cloud push failed \(.*simulated failure after start.*will not be retried.*Send it again once that is fixed\./s);
});

test("a cloud push that starts and then fails is retried inside the bound with backoff, then failed with one FAILED notice", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit11-bound-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cli = fakeCli(dir, { push: "fail" });
  const { row, notes } = await cloudPushNotices(t, cli.command.command, 600, cli.command.args);
  assert.equal(row.delivery_status, "failed", JSON.stringify(row));
  assert.ok(row.attempts >= 2, `retried before failing (attempts ${row.attempts})`);
  assert.equal(cli.callsOf("-p").length, row.attempts + 1, "one push per counted attempt, plus the last one that settled it");
  assert.equal(notes.length, 1, JSON.stringify(notes.map((m) => m.body)));
  assert.match(notes[0].body, /FAILED: cloud push failed \(.*simulated failure after start.*Send it again once that is fixed\./s);
});

test("a poller turn end and endpoint PATCH do not push a cloud message that is waiting for its backoff", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audit11-due-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const cli = fakeCli(dir, { push: "fail" });
  const { client, daemon } = await start(t, { cli, options: { retry: { baseMs: 10_000, maxMs: 10_000, maxAttempts: 4 } } });
  const endpoint = { cloud: true, provider: "claude", cloud_session_id: "session_01X" };
  await reg(client, "sender");
  await reg(client, "lane", { status: "cloud", provider_session_id: "session_01X", channel_type: "mcp_poll", channel_endpoint: endpoint });
  const id = (await send(client, "sender", "lane", "hello cloud", { kind: "question" })).message.msg_id;
  for (const end = Date.now() + 5000; daemon.db.getMessage(id).attempts < 1 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
  assert.equal(cli.callsOf("-p").length, 1);
  assert.ok(Date.parse(daemon.db.getMessage(id).next_attempt_at) > Date.now() + 5000, "waiting for its backoff");
  for (let i = 0; i < 3; i++) {
    await client.notify({ event: "turn_end", session_id: "lane", event_id: `cloud-poll:lane:${i}` });
    await client.updateSession("lane", { channel_endpoint: { ...endpoint, last_turn_ended_at: Date.now() + i } });
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(cli.callsOf("-p").length, 1, "not pushed before its time");
});

test("R18-4: a hook session keeps its recorded profile even when the hub's claude provider points at a folder named .claude or another .claude-example", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claude-r184-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const example = path.join(dir, ".claude-example");
  fs.mkdirSync(example);
  const profiles = [{ account: "main", configDir: null }, { account: "example", configDir: example }];
  const saved = process.env.AGENT_HUB_CONFIG;
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_CONFIG : (process.env.AGENT_HUB_CONFIG = saved)));
  for (const providerDir of [path.join(dir, "work", ".claude"), path.join(dir, "other", ".claude-example"), path.join(dir, "claude-other")]) {
    const cfg = path.join(dir, "config.json");
    fs.writeFileSync(cfg, JSON.stringify({ providers: { claude: { command: "node", args: ["x/claude-agent-acp/dist/index.js"], env: { CLAUDE_CONFIG_DIR: providerDir } } } }));
    process.env.AGENT_HUB_CONFIG = cfg;
    // The main hook session (with and without a socket) records no dir: the default ~/.claude.
    for (const ep of [null, { socket: "\\\\.\\pipe\\x", token: "t", config_dir: null }]) {
      assert.equal(configDirOf({ session_id: "s", cli_type: "claude-code", provider: "claude", account: "main", channel_endpoint: ep }, profiles, dir), null, providerDir);
    }
    // An example hook row without a socket stays in the person's own ~/.claude-example.
    assert.equal(configDirOf({ session_id: "s", cli_type: "claude-code", provider: "claude", account: "example", channel_endpoint: null }, profiles, dir), example, providerDir);
    // The hub's own worker of that provider does run there.
    assert.equal(configDirOf({ session_id: "s", cli_type: "acp-claude", provider: "claude", account: null, channel_endpoint: null }, profiles, dir), providerDir);
  }
});

test("PR #8 round 5: a Claude provider of any name resumes in its own CLAUDE_CONFIG_DIR from the hub's config", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-claude-w-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const writerDir = path.join(dir, ".claude-writer");
  const cfg = path.join(dir, "config.json");
  const example = path.join(dir, ".claude-example");
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      providers: {
        writer: { command: "node", args: ["x/claude-agent-acp/dist/index.js"], env: { CLAUDE_CONFIG_DIR: writerDir } },
        // The case the review raised: the hub's own `claude` provider set to the second account.
        claude: { command: "node", args: ["x/claude-agent-acp/dist/index.js"], env: { CLAUDE_CONFIG_DIR: example } },
      },
    }),
  );
  const saved = process.env.AGENT_HUB_CONFIG;
  process.env.AGENT_HUB_CONFIG = cfg;
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_CONFIG : (process.env.AGENT_HUB_CONFIG = saved)));
  fs.mkdirSync(example);
  const profiles = [{ account: "main", configDir: null }, { account: "example", configDir: example }];
  // A session the hub started (acp-claude) runs in its provider's own dir, whatever the provider is called.
  assert.equal(configDirOf({ session_id: "s", cli_type: "acp-claude", provider: "writer", account: null, channel_endpoint: null }, profiles, dir), writerDir);
  // The person's own main-account session, registered by the Claude hook as provider `claude`, stays in the main home.
  assert.equal(configDirOf({ session_id: "s", cli_type: "claude-code", provider: "claude", account: "main", channel_endpoint: null }, profiles, dir), null);
  // A hook session of the second account without a recorded dir keeps the person's own `~/.claude-example`.
  assert.equal(configDirOf({ session_id: "s", cli_type: "claude-code", provider: "claude", account: "example", channel_endpoint: null }, profiles, dir), example);
  // A recorded dir (a resume, or the hook) wins over everything.
  assert.equal(configDirOf({ session_id: "s", cli_type: "acp-claude", provider: "writer", account: null, channel_endpoint: { config_dir: "C:/recorded" } }, profiles, dir), "C:/recorded");
  // R18-2: a hub session that recorded the default profile (null) stays there, whatever its provider's env says now.
  assert.equal(configDirOf({ session_id: "s", cli_type: "acp-claude", provider: "writer", account: null, channel_endpoint: { config_dir: null } }, profiles, dir), null);
});

test("review of fa48646, 6: a Claude cloud lane records the profile its summon ran in, and follow-ups use it, also when that folder is named .claude", async (t) => {
  const { startCloudLane } = await import("../dist/cloud/index.js");
  const { claudeCloud } = await import("../dist/cloud/claude-cloud.js");
  const { codexCloud } = await import("../dist/cloud/codex-cloud.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-cloud-dir-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, "work", ".claude");
  fs.mkdirSync(work, { recursive: true });
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ providers: { claude: { command: "node", args: ["x/claude-agent-acp/dist/index.js"], env: { CLAUDE_CONFIG_DIR: work } } } }));
  const saved = process.env.AGENT_HUB_CONFIG;
  process.env.AGENT_HUB_CONFIG = cfg;
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_CONFIG : (process.env.AGENT_HUB_CONFIG = saved)));
  // The summon, with a fake CLI and a fake daemon client that keeps what is registered.
  const rec = async () => ({ code: 0, stdout: '{"session_id":"session_01X","url":"https://claude.ai/code/session_01X"}', stderr: "", timedOut: false, notFound: false });
  const rows = new Map();
  const client = {
    registerSession: async (r) => (rows.set(r.session_id, { ...r }), {}),
    updateSession: async (id, patch) => (rows.set(id, { ...rows.get(id), ...patch }), {}),
    health: async () => ({}),
  };
  const providers = { claude: claudeCloud(rec, cfg, rec, () => "unknown"), codex: codexCloud(rec) };
  const out = await startCloudLane({ client, providers, killed: () => false }, { provider: "claude", account: "main", task: "t", cwd: dir, project: "https://github.com/acme/x" });
  assert.equal(out.ok, true, out.error);
  const row = rows.get(out.session_id);
  assert.equal(row.cli_type, "claude", "a cloud row, not acp-*");
  assert.equal(row.channel_endpoint.config_dir, path.resolve(work), "the profile the summon ran in, kept after the update");
  const profiles = [{ account: "main", configDir: null }];
  assert.equal(configDirOf({ ...row, account: "main" }, profiles, dir), path.resolve(work), "a follow-up runs where the lane was summoned");
  // A lane registered before this change, with no recorded dir: looked up as the summon does.
  const legacy = { session_id: "cloud-old", cli_type: "claude", provider: "claude", account: "main", channel_endpoint: { cloud: true, cloud_session_id: "session_01Y" } };
  assert.equal(configDirOf(legacy, profiles, dir), work);
  // A hook session of the same account still keeps ~/.claude.
  assert.equal(configDirOf({ session_id: "h", cli_type: "claude-code", provider: "claude", account: "main", channel_endpoint: null }, profiles, dir), null);
});

// ------------------------------------------------------------------------- resume permission posture (agy-resume-hang)

// A `claude --bg` session has no ACP client: a request the hub would have answered waits for a person who never comes.
test("a resumed hub agent gets the posture its hub gave it: auto is Claude's auto, an allowlist or deny is dontAsk, ask is refused with one piece of advice", async (t) => {
  const { client, fake, daemon } = await start(t);
  await reg(client, "sender");
  const posture = { auto: { hub_permission_mode: "auto" }, reader: { hub_permission_mode: "auto", hub_tools: ["read", "search"], hub_tools_enforcement: "partial" }, deny: { hub_permission_mode: "deny" }, ask: { hub_permission_mode: "ask" } };
  for (const [name, ep] of Object.entries(posture)) {
    await reg(client, `w-${name}`, { provider_session_id: `sess-posture-${name}`, status: "stopped", cwd: os.tmpdir(), channel_endpoint: { config_dir: null, ...ep } });
  }
  fake.set({ listing: [], short: "post0001" });
  for (const name of ["auto", "reader", "deny"]) {
    const r = await send(client, "sender", `w-${name}`, `go ${name}`);
    assert.equal(r.rung, "resume", JSON.stringify(r));
  }
  const ask = await send(client, "sender", "w-ask", "go ask");
  assert.notEqual(ask.delivered, true);
  const calls = fake.callsOf("--bg").map((c) => c.args);
  assert.deepEqual(
    calls.map((a) => a.slice(0, 3)),
    [["--bg", "--permission-mode", "auto"], ["--bg", "--permission-mode", "dontAsk"], ["--bg", "--permission-mode", "dontAsk"]],
    "an allowlisted auto agent is not given auto; ask spawned nothing",
  );
  assert.ok(calls.every((a) => a.indexOf("--permission-mode") < a.indexOf("--resume")));
  const end = Date.now() + 5000;
  let notice;
  while (!notice && Date.now() < end) {
    notice = (await client.getInbox("sender", false)).messages.find((m) => m.msg_id === `notice:${ask.message.msg_id}:undeliverable`);
    if (!notice) await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(notice?.body ?? "", /w-ask was dispatched with permission_mode "ask"/);
  assert.equal((notice.body.match(/agent_resume/g) ?? []).length, 1, `the advice once, from the ladder: ${notice.body}`);
  assert.equal(daemon.db.getSession("w-ask").status, "stopped");
});

test("an ask agent whose dispatching hub still runs has its message held for agent_resume, not failed", async (t) => {
  const { client, fake, daemon } = await start(t, { options: { unresumableMs: 300, heldRecheckMs: 50 } });
  const hub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { stdio: "ignore", windowsHide: true });
  t.after(() => hub.kill());
  await new Promise((r) => hub.once("spawn", r));
  await reg(client, "sender");
  await reg(client, "w-askh", { cli_type: "acp-claude", provider: "claude", provider_session_id: "sess-ask-held1", status: "stopped", cwd: os.tmpdir(), channel_type: "webhook", channel_endpoint: { url: "http://127.0.0.1:1/deliver", token: "t", hub_permission_mode: "ask" }, hub_pid: hub.pid, host: os.hostname() });
  fake.set({ listing: [] });
  const r = await send(client, "sender", "w-askh", "HELD-ASK", { kind: "question", notify: ["failed"] });
  assert.equal(r.message.delivery_status, "queued", JSON.stringify(r));
  assert.match(r.detail, /held for agent_resume/);
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(daemon.db.getMessage(r.message.msg_id).delivery_status, "queued", "still held past the unresumable bound");
  assert.equal(fake.callsOf("--bg").length, 0, "nothing was started");
  const toSender = daemon.db.db.prepare("SELECT * FROM messages WHERE to_session_id = 'sender'").all();
  const held = toSender.filter((n) => n.msg_id === `notice:${r.message.msg_id}:failed`);
  assert.equal(held.length, 1);
  assert.match(held[0].body, /permission_mode "ask"/);
  assert.equal(toSender.filter((n) => n.msg_id === `notice:${r.message.msg_id}:undeliverable`).length, 0);
});

test("an account that cannot use --permission-mode auto is resumed once more with Claude's default, and the sender is told", async (t) => {
  const { client, fake } = await start(t);
  await reg(client, "sender");
  const transcript = writeTranscript(path.join(currentHome, ".claude"), "sess-noauto-0001");
  await reg(client, "w-noauto", { provider_session_id: "sess-noauto-0001", status: "stopped", cwd: os.tmpdir(), channel_endpoint: { config_dir: null, hub_permission_mode: "auto" } });
  fake.set({ listing: [], short: "noau0001", autoUnavailable: true, transcript, reply: "ANSWERED" });
  const r = await send(client, "sender", "w-noauto", "go");
  assert.equal(r.rung, "resume", JSON.stringify(r));
  const calls = fake.callsOf("--bg").map((c) => c.args);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].slice(0, 3), ["--bg", "--permission-mode", "auto"]);
  assert.ok(!calls[1].includes("--permission-mode"), `the retry has no mode: ${calls[1].join(" ")}`);
  const end = Date.now() + 5000;
  let inbox = [];
  while (Date.now() < end) {
    inbox = (await client.getInbox("sender", false)).messages;
    if (inbox.some((m) => m.msg_id === `notice:${r.message.msg_id}:resumed_turn`) && inbox.some((m) => m.msg_id === `relay:${r.message.msg_id}`)) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  assert.equal(inbox.find((m) => m.msg_id === `relay:${r.message.msg_id}`)?.body, "ANSWERED");
  assert.match(inbox.find((m) => m.msg_id === `notice:${r.message.msg_id}:resumed_turn`)?.body ?? "", /refused or ignored --permission-mode auto for this account .*default permission mode/);
});

test("finalReply reports a refused tool call and whether the turn was seen to end", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-final-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, "s.jsonl");
  const line = (o) => JSON.stringify(o) + "\n";
  const refusal = "Permission to use mcp__probe__probe_ping has been denied because Claude Code is running in don't ask mode.";
  fs.writeFileSync(
    f,
    line({ type: "user", message: { content: "[agent-hub] message msg_id=m-1 kind=question" } }) +
      line({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "mcp__probe__probe_ping" }] } }) +
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: refusal }] } }) +
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "Exit code 1: file not found" }] } }) +
      // The OS refusing a file is the tool's own output, not Claude Code refusing the call (PR #9 review).
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t3", is_error: true, content: "Exit code 1\nbash: /root/x: Permission denied" }] } }) +
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t4", is_error: true, content: [{ type: "text", text: "EACCES: permission denied, open 'C:\\\\x'" }] }] } }) +
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t5", is_error: true, content: "<tool_use_error>Permission for this action was denied by the Claude Code auto mode classifier. Reason: x</tool_use_error>" }] } }) +
      line({ type: "system", subtype: "turn_duration" }),
  );
  const got = await finalReply(f, 0, "m-1", 2000, 20);
  assert.equal(got.ended, true);
  assert.equal(got.text, null);
  assert.equal(got.denied.length, 2, `only Claude's own refusals: ${JSON.stringify(got.denied)}`);
  assert.equal(got.denied[0], refusal);
  assert.match(got.denied[1], /denied by the Claude Code auto mode classifier/);
  fs.writeFileSync(f, line({ type: "user", message: { content: "msg_id=m-2" } }));
  assert.deepEqual(await finalReply(f, 0, "m-2", 100, 20), { text: null, ended: false });
});

// PR #9 re-review: Claude's default is the profile's defaultMode (acceptEdits, say), so a deny or allowlisted agent whose
// dontAsk is refused is not resumed again without a mode; it is refused, with a notice.
test("a deny or allowlisted agent whose dontAsk Claude refuses is not resumed in Claude's default mode", async (t) => {
  const { client, fake } = await start(t);
  await reg(client, "sender");
  await reg(client, "w-nodont", { provider_session_id: "sess-nodont-001", status: "stopped", cwd: os.tmpdir(), channel_endpoint: { config_dir: null, hub_permission_mode: "auto", hub_tools: ["read"] } });
  fake.set({ listing: [], short: "nodo0001", dontAskUnavailable: true });
  const r = await send(client, "sender", "w-nodont", "go");
  assert.notEqual(r.delivered, true);
  const calls = fake.callsOf("--bg").map((c) => c.args);
  assert.equal(calls.length, 1, `no retry without a mode: ${JSON.stringify(calls)}`);
  assert.deepEqual(calls[0].slice(0, 3), ["--bg", "--permission-mode", "dontAsk"]);
  const end = Date.now() + 5000;
  let notice;
  while (!notice && Date.now() < end) {
    notice = (await client.getInbox("sender", false)).messages.find((m) => m.msg_id === `notice:${r.message.msg_id}:undeliverable`);
    if (!notice) await new Promise((res) => setTimeout(res, 50));
  }
  assert.match(notice?.body ?? "", /refused or ignored --permission-mode dontAsk .*need that mode, so it was not resumed/);
});
