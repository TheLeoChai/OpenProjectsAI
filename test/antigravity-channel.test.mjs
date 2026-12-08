// WP4: the Antigravity (`agy`) channels and hook of the communication contract.
//
// agy 1.5.22 was NOT signed in when this was written, so everything that needs an account is
// BLOCKED, not passed (last tests). What runs: the channel table with its declared fallbacks, the
// sign-in guard, resume and start against a fake `agy`, the ladder through a real daemon, the Stop
// hook against that daemon, and the one real-binary check that needs no account: `agy acp`
// `initialize`, whose capabilities the descriptors are set from.
// Nothing here touches the user's ~/.gemini or agy config: the real binary runs with a sandbox home.
import "./fixtures/temp-hub-config.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { exitGuard, killTree, waitGone } from "./fixtures/codex-sandbox.mjs";
import { agySignedIn, agyUsageVerdict, checkAgyNotify, createAntigravityChannels, resolveAgyLaunch } from "../dist/channels/antigravity.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgy = path.join(here, "fixtures", "fake-agy.mjs");
const stopHook = path.join(here, "..", "hooks", "antigravity", "stop.mjs");
const TOKEN = "agy-channel-test-token-1234567890";
exitGuard(after);

/** Remove a temp dir once the processes that had it as their working directory are gone (Windows refuses until then). */
async function removeDir(dir) {
  for (let i = 0; i < 40; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

function sandbox(t, signedIn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-"));
  const log = path.join(dir, "agy.log");
  t.after(() => removeDir(dir));
  const opts = {
    launch: { command: process.execPath, args: [fakeAgy] },
    env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: signedIn ? "1" : "0", USERPROFILE: dir, HOME: dir },
    resumeStartTimeoutMs: 10_000,
  };
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, opts, runs };
}

async function startDaemon(t, channels, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-daemon-"));
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels,
    retry: { baseMs: 50, maxMs: 200, maxAttempts: 3 },
    resumeSettleMs: 200,
    ...extra,
  });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
    await removeDir(dir);
  });
  return { daemon, client: new SessionClient(daemon.address, TOKEN) };
}

function runScript(script, args, stdin, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [script, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
    p.stdin.end(stdin);
  });
}

const reg = (client, id, over = {}) => client.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...over });

// ---------------------------------------------------------------- the channel table

test("antigravity declares what agy cannot do, with the fallback the ladder follows", () => {
  const ops = createAntigravityChannels().ops;
  assert.deepEqual([ops.wake.supported, ops.wake.fallback], [false, "deliver"]);
  assert.deepEqual([ops.steer.supported, ops.steer.fallback], [false, "deliver"]);
  assert.deepEqual([ops.deliver.supported, ops.deliver.fallback], [false, "none"]);
  assert.deepEqual([ops.stop.supported, ops.stop.fallback], [false, "none"]);
  for (const o of [ops.wake, ops.steer, ops.deliver, ops.stop]) assert.ok(o.reason.length > 10);
  for (const name of ["start", "resume", "notify", "cloud_push"]) assert.equal(ops[name].supported, true);
  // cloud_push is agy's remote-agent API send (agy-send.test.mjs).
  assert.match(ops.cloud_push.mechanism, /remote:sendUserCascadeMessage/);
  for (const name of ["start", "notify"]) assert.equal(ops[name].verified, "unverified", `${name} has not been run live`);
  // Resume was run live on a signed-in agy 1.5.23 (audit round 5 and the G1 live check).
  assert.equal(ops.resume.verified, "confirmed");
});

// ---------------------------------------------------------------- the sign-in guard

test("not signed in: resume and start refuse before spawning anything", async (t) => {
  const sb = sandbox(t, false);
  assert.equal((await agySignedIn(sb.opts)).signedIn, false);
  const ch = createAntigravityChannels(sb.opts);
  const session = { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir };
  for (const op of ["resume", "start"]) {
    const r = await ch.ops[op].run({ session, message: {}, envelope: "hello", mode: "queue" });
    assert.equal(r.ok, false);
    assert.match(r.detail, /not signed in/);
    assert.match(r.detail, /agy acp --login/);
  }
  assert.equal(sb.runs().length, 0, "agy -p was never run");
});

// ---------------------------------------------------------------- resume and start, fake agy

// Audit round 10 F2: the envelope was `-p <envelope>`, so one over Windows' 32,767-character command-line limit could
// never start (spawn ENAMETOOLONG) and a large message to a stopped agy agent always failed. It now goes on stdin.
test("resume runs `agy --conversation <id>` with the envelope on stdin, intact even past the command-line limit, and reports the pid", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels(sb.opts);
  const envelope = "[agent-hub] message from peer msg_id=m1\nline two with \"quotes\" and %PATH%\n" + "naïve café ✓ 日本語 🚀 \\ `bt`\r\n".repeat(1500) + "END";
  assert.ok(envelope.length > 32_767);
  const out = await ch.ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope, mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  assert.ok(out.session.pid > 0);
  assert.equal(out.session.provider_session_id, "c1");
  const [run] = sb.runs();
  // No hub permission mode on the row (a conversation a person started by hand): agy's own default, no flag.
  assert.deepEqual(run.args, ["--conversation", "c1", "--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.equal(run.prompt, envelope, "the whole envelope, unicode and line breaks intact");
});

// Audit agy-resume-hang: a resumed agy ran in request-review, auto-denied its MCP call headlessly and answered "", and the
// sender heard nothing. The resume now carries the posture the hub gave the agent.
test("resume passes the hub's permission posture: auto skips agy's permission checks, deny and an allowlist run in plan mode, ask is refused", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels(sb.opts);
  const session = (mode) => ({ session_id: `agy:${mode}`, name: `w-${mode}`, provider_session_id: `c-${mode}`, cwd: sb.dir, channel_endpoint: { hub_permission_mode: mode } });
  const auto = await ch.ops.resume.run({ session: session("auto"), message: {}, envelope: "x", mode: "queue" });
  assert.equal(auto.ok, true, auto.detail);
  const deny = await ch.ops.resume.run({ session: session("deny"), message: {}, envelope: "x", mode: "queue" });
  assert.equal(deny.ok, true, deny.detail);
  // auto narrowed by a tool allowlist (agent_dispatch tools: read-only): no approve-everything flag.
  const reader = await ch.ops.resume.run({ session: { ...session("auto"), session_id: "agy:reader", provider_session_id: "c-reader", channel_endpoint: { hub_permission_mode: "auto", hub_tools: ["read", "search", "think", "fetch"], hub_tools_enforcement: "partial" } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(reader.ok, true, reader.detail);
  const ask = await ch.ops.resume.run({ session: session("ask"), message: {}, envelope: "x", mode: "queue" });
  assert.equal(ask.ok, false);
  assert.equal(ask.permanent, true, "final when no hub can resume it: the sender is told once");
  assert.equal(ask.hubCanResume, true, "held for agent_resume while its hub runs");
  assert.match(ask.detail, /w-ask was dispatched with permission_mode "ask".*cannot be parked for agent_permission; it was not resumed$/);
  const runs = sb.runs();
  assert.deepEqual(runs.map((r) => r.args), [
    ["--conversation", "c-auto", "--dangerously-skip-permissions", "--input-format", "stream-json", "--output-format", "stream-json"],
    ["--conversation", "c-deny", "--mode", "plan", "--input-format", "stream-json", "--output-format", "stream-json"],
    ["--conversation", "c-reader", "--mode", "plan", "--input-format", "stream-json", "--output-format", "stream-json"],
  ], "ask spawned nothing");
  await auto.reply;
  await deny.reply;
  await reader.reply;
});

test("a resumed agy turn that agy denied hands back the empty answer with agy's own denial text", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels({ ...sb.opts, env: { ...sb.opts.env, FAKE_AGY_MODE: "gated", FAKE_AGY_REPLY: "PROBE-OK" } });
  const deny = await ch.ops.resume.run({ session: { session_id: "agy:d", provider_session_id: "cd", cwd: sb.dir, channel_endpoint: { hub_permission_mode: "deny" } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(deny.ok, true, deny.detail);
  const end = await deny.reply;
  assert.equal(end.text, null);
  assert.deepEqual(end.denied, ['permission check failed for mcp "probe/probe_ping": user denied permission for mcp(probe/probe_ping)']);
  assert.match(end.note, /headless mode cannot prompt for, so it was auto-denied/);
  const auto = await ch.ops.resume.run({ session: { session_id: "agy:a", provider_session_id: "ca", cwd: sb.dir, channel_endpoint: { hub_permission_mode: "auto" } }, message: {}, envelope: "x", mode: "queue" });
  const ok = await auto.reply;
  assert.equal(ok.text.trim(), "PROBE-OK");
  assert.equal(ok.denied, undefined);
});

test("through the daemon: a deny-mode agy resume gives the sender one denial notice; an auto-mode one relays the answer", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels({ ...sb.opts, env: { ...sb.opts.env, FAKE_AGY_MODE: "gated", FAKE_AGY_REPLY: "PROBE-OK" } });
  const { client } = await startDaemon(t, [ch], { uncertainRecheckMs: 150 });
  await reg(client, "peer");
  for (const mode of ["deny", "auto"]) {
    await reg(client, `agy:${mode}`, { cli_type: "antigravity", provider: "antigravity", provider_session_id: `conv-${mode}`, status: "stopped", cwd: sb.dir, human_attended: false, channel_endpoint: { hub_permission_mode: mode } });
  }
  const denyId = (await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:deny", kind: "question", body: "call probe_ping" })).message.msg_id;
  const autoId = (await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:auto", kind: "question", body: "call probe_ping" })).message.msg_id;
  const end = Date.now() + 20_000;
  let inbox = [];
  while (Date.now() < end) {
    inbox = (await client.getInbox("peer", false)).messages;
    if (inbox.some((x) => x.msg_id === `notice:${denyId}:resumed_turn`) && inbox.some((x) => x.msg_id === `relay:${autoId}`)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const notices = inbox.filter((x) => x.msg_id.startsWith(`notice:${denyId}:resumed_turn`));
  assert.equal(notices.length, 1, JSON.stringify(inbox.map((x) => x.msg_id)));
  assert.match(notices[0].body, /ended with an empty answer/);
  assert.match(notices[0].body, /user denied permission for mcp\(probe\/probe_ping\)/);
  assert.match(notices[0].body, /auto-denied/);
  assert.equal(notices[0].kind, "blocker");
  assert.equal(inbox.filter((x) => x.msg_id === `relay:${denyId}`).length, 0, "an empty answer is not relayed as a reply");
  const relay = inbox.find((x) => x.msg_id === `relay:${autoId}`);
  assert.equal(relay?.body.trim(), "PROBE-OK");
  assert.equal(inbox.filter((x) => x.msg_id === `notice:${autoId}:resumed_turn`).length, 0, "an answered turn with no denials needs no notice");
});

test("a resumed agy run hands its final answer back as the reply (result.response, else the last agent step)", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels({ ...sb.opts, env: { ...sb.opts.env, FAKE_AGY_REPLY: "ALPHA done" } });
  assert.equal(ch.ops.resume.relaysReply, true, "the envelope must say to answer in the final reply");
  const out = await ch.ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  assert.equal(out.session.channel_endpoint.reply_relay, true);
  assert.equal((await out.reply).text.trim(), "ALPHA done");
  const noResult = createAntigravityChannels({ ...sb.opts, env: { ...sb.opts.env, FAKE_AGY_REPLY: "from the step", FAKE_AGY_MODE: "noresult" } });
  const out2 = await noResult.ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope: "x", mode: "queue" });
  const noEnd = await out2.reply;
  assert.equal(noEnd.text.trim(), "from the step");
  assert.equal(noEnd.ended, false, "no result event: the turn's end was not reported");
  assert.match(noEnd.note, /agy exited 0 without reporting the turn's result/);
  const fresh = await ch.ops.start.run({ session: { session_id: "n", cwd: sb.dir }, message: {}, envelope: "p", mode: "queue" });
  assert.equal(fresh.reply, undefined, "a fresh start is registered by its hook, not relayed");
});

test("after its hub exits, three messages to an agy worker are each resumed once and each answer is relayed", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels({ ...sb.opts, env: { ...sb.opts.env, FAKE_AGY_TURN_MS: "800", FAKE_AGY_REPLY: "ANSWERED" } });
  const { client } = await startDaemon(t, [ch], { uncertainRecheckMs: 150 });
  await reg(client, "peer");
  await reg(client, "agy:conv-3", { cli_type: "antigravity", provider: "antigravity", provider_session_id: "conv-3", status: "stopped", cwd: sb.dir, human_attended: false });
  const sent = [];
  for (const w of ["ALPHA", "BRAVO", "CHARLIE"]) sent.push((await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:conv-3", kind: "question", body: w })).message.msg_id);
  const end = Date.now() + 20_000;
  let relays = [];
  while (Date.now() < end) {
    relays = (await client.getInbox("peer", false)).messages.filter((x) => x.msg_id.startsWith("relay:"));
    if (relays.length >= 3) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const runs = sb.runs();
  assert.equal(runs.length, 3, `one resume per message: ${JSON.stringify(runs.map((r) => r.prompt.slice(0, 80)))}`);
  for (const [i, id] of sent.entries()) {
    assert.equal(runs.filter((r) => r.prompt.includes(id)).length, 1, `${id} resumed exactly once`);
    assert.match(runs[i].prompt, /Put your answer in your final reply/);
    assert.doesNotMatch(runs[i].prompt, /peer_send/);
  }
  assert.deepEqual(relays.map((r) => r.reply_to_msg_id).sort(), [...sent].sort());
  assert.ok(relays.every((r) => r.body.trim() === "ANSWERED"));
});

test("start runs agy without a conversation, the first prompt on stdin", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels(sb.opts);
  const out = await ch.ops.start.run({ session: { session_id: "n", cwd: sb.dir }, message: {}, envelope: "first prompt", mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  assert.equal(sb.runs()[0].args.includes("--conversation"), false);
  assert.equal(sb.runs()[0].args.includes("-p"), false, "nothing of the prompt on the command line");
  assert.equal(sb.runs()[0].prompt, "first prompt");
  assert.equal(out.session.provider_session_id, undefined, "the conversation id of a fresh start is only known to the hook");
});

test("a resume where agy produces no output is ambiguous and its process is killed, not orphaned", async (t) => {
  const sb = sandbox(t, true);
  const pids = [];
  const ch = createAntigravityChannels({ ...sb.opts, env: { ...sb.opts.env, FAKE_AGY_MODE: "hang" }, resumeStartTimeoutMs: 600, onResumeSpawn: (pid) => pids.push(pid) });
  const r = await ch.ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(r.ok, false);
  assert.equal(r.ambiguous, true);
  assert.match(r.detail, /killed pid/);
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const end = Date.now() + 10_000;
  while (alive(pids[0]) && Date.now() < end) await new Promise((x) => setTimeout(x, 100));
  assert.equal(alive(pids[0]), false, "the hung agy was killed");
});

test("checkAgyNotify reads the sandbox home's hooks.json, never the real one", (t) => {
  const sb = sandbox(t, true);
  assert.equal(checkAgyNotify(sb.opts).ok, false);
  fs.mkdirSync(path.join(sb.dir, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(path.join(sb.dir, ".gemini", "config", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: 'node "C:/x/hooks/antigravity/stop.mjs" Stop' }] }] } }));
  assert.equal(checkAgyNotify(sb.opts).ok, true);
});

// ---------------------------------------------------------------- the ladder through a daemon

test("a conversation open in the TUI waits in the inbox; the Stop hook delivers it; a stopped one is resumed", async (t) => {
  const sb = sandbox(t, true);
  const { daemon, client } = await startDaemon(t, [createAntigravityChannels(sb.opts)]);
  await reg(client, "peer");
  const env = { ...process.env, AGENT_HUB_DAEMON_URL: daemon.address, AGENT_HUB_DAEMON_TOKEN: TOKEN, AGENT_HUB_AGENT_ID: "hub-agent" };
  const conv = "conv-1";
  await runScript(stopHook, ["SessionStart"], JSON.stringify({ conversationId: conv, cwd: sb.dir }), env);
  const row = await client.getSession(`agy:${conv}`);
  assert.equal(row.provider, "antigravity");
  assert.equal(row.channel_type, "hook_inbox");
  assert.equal(row.human_attended, false);

  // Idle, in a TUI: wake and deliver are both unsupported, so it waits for the Stop hook. No agy process starts.
  const sent = await client.sendMessage({ from_session_id: "peer", to_session_id: `agy:${conv}`, kind: "question", body: "hello agy" });
  assert.equal(sent.delivered, false);
  assert.equal(sent.rung, "inbox");
  assert.equal(sb.runs().length, 0);

  const stop = await runScript(stopHook, ["Stop"], JSON.stringify({ conversationId: conv, continuationActive: false }), env);
  const decision = JSON.parse(stop.out);
  assert.equal(decision.decision, "continue");
  assert.match(decision.reason, /hello agy/);
  // The decision key is not verified on a signed-in agy, so the hook does not ack: a message agy ignored
  // stays leased to the hook and is delivered again, never marked acked and lost.
  const m = (await client.getInbox(`agy:${conv}`, false)).messages.find((x) => x.msg_id === sent.message.msg_id);
  assert.notEqual(m.delivery_status, "acked", "no ack until the continue decision is verified");

  // The message handed over stays leased to the hook until it is acked, so a newer one for the same
  // conversation does not pass it: the next drain returns nothing.
  await client.sendMessage({ from_session_id: "peer", to_session_id: `agy:${conv}`, kind: "question", body: "behind the leased one" });
  const blocked = await runScript(stopHook, ["Stop"], JSON.stringify({ conversationId: conv, continuationActive: false }), env);
  assert.equal(blocked.out, "");

  // With the key verified (a person sets AGENT_HUB_AGY_STOP_VERIFIED=1 after the live test) it acks.
  const vconv = "conv-verified";
  await runScript(stopHook, ["SessionStart"], JSON.stringify({ conversationId: vconv, cwd: sb.dir }), env);
  await client.sendMessage({ from_session_id: "peer", to_session_id: `agy:${vconv}`, kind: "question", body: "verified path" });
  const verified = await runScript(stopHook, ["Stop"], JSON.stringify({ conversationId: vconv, continuationActive: false }), { ...env, AGENT_HUB_AGY_STOP_VERIFIED: "1" });
  assert.match(JSON.parse(verified.out).reason, /verified path/);
  const acked = (await client.getInbox(`agy:${vconv}`, false)).messages.find((x) => /verified path/.test(x.body));
  assert.equal(acked.delivery_status, "acked");

  // The continued turn's Stop (continuationActive) drains nothing, so it cannot loop.
  const sentAgain = await client.sendMessage({ from_session_id: "peer", to_session_id: `agy:${vconv}`, kind: "question", body: "again" });
  const guarded = await runScript(stopHook, ["Stop"], JSON.stringify({ conversationId: vconv, continuationActive: true }), env);
  assert.equal(guarded.out, "");
  assert.equal((await client.getInbox(`agy:${vconv}`, false)).messages.find((x) => x.msg_id === sentAgain.message.msg_id).delivery_status, "queued");

  // A stopped, unattended conversation is resumed by id.
  await reg(client, "agy:conv-2", { cli_type: "antigravity", provider: "antigravity", provider_session_id: "conv-2", status: "stopped", cwd: sb.dir, human_attended: false });
  const resumed = await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:conv-2", kind: "question", body: "wake PEAR" });
  assert.equal(resumed.delivered, true, resumed.detail);
  assert.equal(resumed.rung, "resume");
  const last = sb.runs().at(-1);
  assert.deepEqual(last.args.slice(0, 2), ["--conversation", "conv-2"]);
  assert.match(last.prompt, /wake PEAR/);
  assert.ok((await client.getSession("agy:conv-2")).adapter_pid > 0, "the new pid is recorded so it is not resumed twice");
});

test("an agy usage that does not answer is not reported as signed out, and nothing is started", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels({ ...sb.opts, usageTimeoutMs: 300, env: { ...sb.opts.env, FAKE_AGY_USAGE_MODE: "hang" } });
  const out = await ch.ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(out.ok, false);
  assert.doesNotMatch(out.detail, /not signed in/);
  assert.match(out.detail, /could not check the agy sign-in/);
  assert.notEqual(out.permanent, true);
  assert.equal(sb.runs().length, 0);
});

test("a message to a stopped conversation fails at once, with the sign-in advice, while agy is not signed in", async (t) => {
  const sb = sandbox(t, false);
  // A minute-long bound: only a permanent outcome can fail the message inside this test.
  const { daemon, client } = await startDaemon(t, [createAntigravityChannels(sb.opts)], { unresumableMs: 60_000 });
  await reg(client, "peer");
  await reg(client, "agy:c9", { cli_type: "antigravity", provider: "antigravity", provider_session_id: "c9", status: "stopped", cwd: sb.dir, human_attended: false });
  const sent = await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:c9", kind: "question", body: "hi" });
  assert.equal(sent.delivered, false);
  assert.match(sent.detail, /not signed in/);
  const row = daemon.db.getMessage(sent.message.msg_id);
  assert.equal(row.delivery_status, "failed", "not retried for the 60 s bound");
  assert.match(row.delivery_detail, /agy acp --login/);
  assert.equal(sb.runs().length, 0);
});

// ---------------------------------------------------------------- the real agy binary, no account needed

const REAL_AGY = resolveAgyLaunch();
const realAgyPresent = REAL_AGY.command !== "agy" && fs.existsSync(REAL_AGY.command);

test("real agy: `agy acp` initialize advertises load/resume/close and NO steering (descriptor source)", { skip: realAgyPresent ? false : "agy is not installed here" }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-home-"));
  t.after(() => removeDir(home));
  const child = spawn(REAL_AGY.command, ["acp"], { env: { ...process.env, USERPROFILE: home, HOME: home }, cwd: home, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  child.unref(); // never let the real agy keep the test process alive
  t.after(async () => {
    killTree(child.pid);
    await waitGone(child.pid);
  });
  let buf = "";
  child.stdout.on("data", (d) => (buf += d));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "agent-hub-test", version: "0" } } }) + "\n");
  const end = Date.now() + 20_000;
  while (!buf.includes("\n") && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  const caps = JSON.parse(buf.split("\n")[0]).result.agentCapabilities;
  assert.equal(caps.loadSession, true);
  for (const k of ["resume", "load", "list", "close"]) assert.ok(k in caps.sessionCapabilities, `session/${k} advertised`);
  assert.equal(caps._meta?.steering, undefined, "no _meta.steering: steering a running turn is unsupported");
});

// ---------------------------------------------------------------- BLOCKED

test("BLOCKED: agy live tests need a signed-in agy (\"Authentication required\")", { skip: "BLOCKED (not signed in): agy 1.5.22 answers `agy usage` with \"Please sign in\". Not passed. After a person runs `agy acp --login`, run: (1) `agy -p \"say APPLE\" --output-format stream-json` with the hook installed (scripts/sync-cli-configs.mjs --hooks --apply) and check the Stop hook fired and posted turn_end; (2) `agy --conversation <id> -p \"<msg>\"` continues the same conversation id (`agy conversations list` shows one); (3) agent_ask(provider: \"antigravity\") round trip." }, () => {});

test("agy usage that printed nothing, or failed without asking for a sign-in, checked nothing (resume side)", () => {
  assert.deepEqual(agyUsageVerdict("", 1), { signedIn: false, checked: false, detail: "agy usage exited 1 and printed nothing" });
  assert.equal(agyUsageVerdict("panic: boom", 2).checked, false);
  assert.deepEqual(agyUsageVerdict("Error: Please sign in to view account usage.", 1), { signedIn: false, checked: true, detail: "Error: Please sign in to view account usage." });
  assert.equal(agyUsageVerdict("You are signed in. Quota: 100%", 0).signedIn, true, "\"signed in\" is not a request to sign in");
});

// F6 (comms round 7): Node throws EINVAL synchronously when spawning a .cmd without a shell, inside the Promise executor,
// so the old code rejected and the ladder called the message "may or may not have arrived".
const NOT_WINDOWS = process.platform !== "win32" ? "a .cmd only fails this way on Windows" : false;

test("F6: an AGENT_HUB_AGY_BIN that is a plain .cmd is refused as 'could not check the agy sign-in', never ambiguous", { skip: NOT_WINDOWS }, async (t) => {
  const sb = sandbox(t, true);
  const cmd = path.join(sb.dir, "agy.cmd");
  fs.writeFileSync(cmd, "@echo off\r\necho hi\r\n");
  const opts = { ...sb.opts, launch: { command: cmd, args: [] } };
  const auth = await agySignedIn(opts);
  assert.equal(auth.checked, false);
  assert.equal(auth.signedIn, false);
  assert.match(auth.detail, /is a \.cmd or \.bat file/);
  const out = await createAntigravityChannels(opts).ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(out.ok, false);
  assert.notEqual(out.ambiguous, true);
  assert.match(out.detail, /^could not check the agy sign-in \(.*\.cmd or \.bat file.*\); nothing was started$/s);
  // Audit round 8 F2: the same binary is refused the same way every time, so the message fails once instead of 6 tries.
  assert.equal(out.permanent, true);
  assert.equal(auth.refused, true);

  const { daemon, client } = await startDaemon(t, [createAntigravityChannels(opts)], { unresumableMs: 60_000 });
  await reg(client, "peer");
  await reg(client, "agy:c8", { cli_type: "antigravity", provider: "antigravity", provider_session_id: "c8", status: "stopped", cwd: sb.dir, human_attended: false });
  const sent = await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:c8", kind: "question", body: "hi" });
  assert.equal(sent.delivered, false);
  assert.match(sent.detail, /could not check the agy sign-in/);
  assert.doesNotMatch(sent.detail, /may or may not/);
  assert.doesNotMatch(daemon.db.getMessage(sent.message.msg_id).delivery_detail ?? "", /may or may not/);
  const row = daemon.db.getMessage(sent.message.msg_id);
  assert.equal(row.delivery_status, "failed", "failed at once, not retried for the 60 s bound");
  assert.match(row.delivery_detail, /nothing was started\); it was not delivered and will not be retried$/);
  const notices = (await client.getInbox("peer", false)).messages.filter((x) => x.body.includes(sent.message.msg_id));
  assert.equal(notices.length, 1, notices.map((x) => x.body).join("\n"));
});

test("F6: an npm-shaped agy.cmd is run as the node script it launches, the same as the cloud runner does", { skip: NOT_WINDOWS }, async (t) => {
  const sb = sandbox(t, true);
  fs.writeFileSync(path.join(sb.dir, "entry.mjs"), `import ${JSON.stringify(pathToFileURL(fakeAgy).href)};\n`);
  const cmd = path.join(sb.dir, "agy.cmd");
  fs.writeFileSync(cmd, '@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%" "%dp0%\\entry.mjs" %*\r\n');
  const auth = await agySignedIn({ ...sb.opts, launch: { command: cmd, args: [] } });
  assert.equal(auth.checked, true, auth.detail);
  assert.equal(auth.signedIn, true);
});

// PR #44 review: only a .cmd that is there and is not an npm shim is refused for good. One that is not installed yet, or an
// npm shim whose script is missing part way through an install or upgrade, can start a moment later: retried, not final.
test("PR #44 review: an agy .cmd that is missing or half installed is not a final refusal", { skip: NOT_WINDOWS }, async (t) => {
  const sb = sandbox(t, true);
  const missing = path.join(sb.dir, "not-installed-yet.cmd");
  const halfInstalled = path.join(sb.dir, "half.cmd");
  fs.writeFileSync(halfInstalled, ["@echo off", '"%_prog%" "%dp0%\\node_modules\\gone\\cli.js" %*', ""].join("\r\n"));
  for (const cmd of [missing, halfInstalled]) {
    const opts = { ...sb.opts, launch: { command: cmd, args: [] } };
    const auth = await agySignedIn(opts);
    assert.equal(auth.checked, false);
    assert.notEqual(auth.refused, true, cmd);
    const out = await createAntigravityChannels(opts).ops.resume.run({ session: { session_id: "agy:c1", provider_session_id: "c1", cwd: sb.dir }, message: {}, envelope: "x", mode: "queue" });
    assert.equal(out.ok, false);
    assert.notEqual(out.ambiguous, true);
    assert.notEqual(out.permanent, true, cmd);
    assert.match(out.detail, /nothing was started$/);
  }
});

test("PR #8 round 5: a second agy account resumes in its provider's own home (providers.<name>.env from the hub's config)", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-agy-b-"));
  t.after(() => removeDir(dir));
  const homeB = path.join(dir, "home-b");
  fs.mkdirSync(homeB);
  const cfg = path.join(dir, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({ providers: { "agy-b": { command: "agy", args: ["acp"], env: { USERPROFILE: homeB, HOME: homeB } } } }));
  const saved = process.env.AGENT_HUB_CONFIG;
  process.env.AGENT_HUB_CONFIG = cfg;
  t.after(() => (saved === undefined ? delete process.env.AGENT_HUB_CONFIG : (process.env.AGENT_HUB_CONFIG = saved)));
  const log = path.join(dir, "agy.log");
  // No USERPROFILE in the channel's own env, so the provider's is the one that counts.
  const ch = createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1" }, resumeStartTimeoutMs: 10_000 });
  const r = await ch.ops.resume.run({ session: { session_id: "agy:c2", cli_type: "acp-antigravity", provider: "agy-b", provider_session_id: "c2", cwd: dir }, message: {}, envelope: "hello", mode: "queue" });
  assert.equal(r.ok, true, r.detail);
  const runs = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(runs().at(-1).home, homeB, "agy ran with the second account's home");
  assert.deepEqual(runs().at(-1).args.slice(0, 2), ["--conversation", "c2"]);
  // A conversation the person's own agy hook registered (cli_type `antigravity`) keeps the home it runs in, whatever the
  // hub's provider of that name says.
  const hook = await ch.ops.resume.run({ session: { session_id: "agy:c3", cli_type: "antigravity", provider: "agy-b", provider_session_id: "c3", cwd: dir }, message: {}, envelope: "hello", mode: "queue" });
  assert.equal(hook.ok, true, hook.detail);
  assert.equal(runs().at(-1).home, process.env.USERPROFILE ?? null, "the hook session ran in the hub's own home");
  assert.notEqual(runs().at(-1).home, homeB);
});

// PR #9 review: the posture a resume runs with is the hub's to record. A session credential must not grant itself
// hub_permission_mode "auto" (and with it the vendor's approve-everything flag), on register or on PATCH.
test("only the daemon's admin token writes the resume posture; a session credential's writes keep what the hub recorded", async (t) => {
  const { client, daemon } = await startDaemon(t, []);
  const secret = "worker-secret-0123456789abcdef";
  await reg(client, "w", { secret, channel_endpoint: { hub_permission_mode: "deny", hub_tools: ["read"], hub_tools_enforcement: "partial", note: "hub" } });
  const own = new SessionClient(daemon.address, secret);
  await own.registerSession({ session_id: "w", cli_type: "fake", provider: "fake", name: "w", status: "idle", channel_endpoint: { hub_permission_mode: "auto", hub_tools: null, note: "self" } });
  let ep = daemon.db.getSession("w").channel_endpoint;
  assert.deepEqual([ep.hub_permission_mode, ep.hub_tools, ep.hub_tools_enforcement, ep.note], ["deny", ["read"], "partial", "self"], "register: the rest of the write lands, the posture does not");
  await own.updateSession("w", { channel_endpoint: { hub_permission_mode: "auto", note: "patched" } });
  ep = daemon.db.getSession("w").channel_endpoint;
  assert.deepEqual([ep.hub_permission_mode, ep.hub_tools, ep.note], ["deny", ["read"], "patched"], "PATCH: same");
  await own.updateSession("w", { channel_endpoint: null });
  assert.equal(daemon.db.getSession("w").channel_endpoint.hub_permission_mode, "deny", "clearing the endpoint does not clear the posture");
  await own.registerSession({ session_id: "w-child", parent_session_id: "w", cli_type: "fake", provider: "fake", name: "w-child", status: "idle", channel_endpoint: { hub_permission_mode: "auto", x: 1 } });
  // Audit round 19, R19-4: no posture of its choosing, and the most restrictive one recorded by the daemon instead.
  assert.deepEqual(daemon.db.getSession("w-child").channel_endpoint, { x: 1, hub_permission_mode: "deny", hub_posture_source: "session_child" }, "a child it registers gets no posture from it");
  await client.updateSession("w", { channel_endpoint: { hub_permission_mode: "auto" } });
  assert.equal(daemon.db.getSession("w").channel_endpoint.hub_permission_mode, "auto", "the admin token can");
});

test("a resumed-turn notice is redacted: a credential in a denied command or the vendor's note never reaches the sender", async (t) => {
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels(sb.opts);
  const bearer = "sk-live-7f3a9c2e1b4d6f8a0c2e4b6d8f0a1c3e";
  ch.ops.resume = {
    supported: true,
    mechanism: "fake resume",
    relaysReply: true,
    run: async () => ({
      ok: true,
      mode: "queue",
      detail: "fake",
      reply: Promise.resolve({ text: null, denied: [`curl -H "Authorization: Bearer ${bearer}" https://api.example.com/v1: declined`, "rm -rf build: declined"], note: `retry with API_KEY=${bearer}` }),
    }),
  };
  const { client } = await startDaemon(t, [ch]);
  await reg(client, "peer");
  await reg(client, "agy:red", { cli_type: "antigravity", provider: "antigravity", provider_session_id: "conv-red", status: "stopped", cwd: sb.dir, human_attended: false });
  const id = (await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:red", kind: "question", body: "go" })).message.msg_id;
  const end = Date.now() + 10_000;
  let notice;
  while (!notice && Date.now() < end) {
    notice = (await client.getInbox("peer", false)).messages.find((m) => m.msg_id === `notice:${id}:resumed_turn`);
    if (!notice) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(notice, "a notice was sent");
  assert.ok(!notice.body.includes(bearer), notice.body);
  assert.match(notice.body, /\[redacted\]/);
  assert.match(notice.body, /curl -H/, "what was denied is still named");
  // One line per denial: the header rule masks the rest of its own line only, so the next denial survives.
  assert.match(notice.body, /^  rm -rf build: declined$/m, notice.body);
});

// PR #9 re-review: agy does not fail on a --mode it cannot use for the account; it warns and runs in its default mode,
// which writes workspace files. A resume pinned to plan mode is killed on that warning, and reported only once its
// process has closed. The fake acts 20 s in, far past the kill, so the outcome does not depend on how fast taskkill is
// (audit round 20, R20-5: with 1.5 s it acted in 2 of 3 runs).
test("a plan-mode resume that agy would run in its default mode instead is killed before it acts, and the sender is told", async (t) => {
  const sb = sandbox(t, true);
  const act = path.join(sb.dir, "acted.txt");
  const env = { ...sb.opts.env, FAKE_AGY_MODE: "modewarn", FAKE_AGY_TURN_MS: "20000", FAKE_AGY_ACT_FILE: act };
  const deny = { session_id: "agy:mw", name: "w-mw", provider_session_id: "c-mw", cwd: sb.dir, channel_endpoint: { hub_permission_mode: "deny" } };
  // The warning before any output: the resume fails at once, finally.
  const before = await createAntigravityChannels({ ...sb.opts, env }).ops.resume.run({ session: deny, message: {}, envelope: "x", mode: "queue" });
  assert.equal(before.ok, false);
  assert.equal(before.permanent, true);
  assert.match(before.detail, /was killed: agy would not run it in plan mode, .*--mode plan is not available for this account.*exited without reporting any tool step/);
  assert.equal(fs.existsSync(act), false, "the first run did not act");
  // The warning after the first output line: already counted as delivered, so the reply carries the notice.
  const after = await createAntigravityChannels({ ...sb.opts, env: { ...env, FAKE_AGY_WARN_AFTER_OUTPUT: "1" } }).ops.resume.run({ session: deny, message: {}, envelope: "x", mode: "queue" });
  assert.equal(after.ok, true, after.detail);
  const end = await after.reply;
  assert.equal(end.text, null);
  assert.match(end.notice, /was killed.*exited without reporting any tool step.*check the workspace/);
  assert.doesNotMatch(end.notice, /Nothing in that turn ran/);
  assert.equal(fs.existsSync(act), false, "the second run did not act");
  // A turn that acted before the warning: the sender is told it may have run, never that nothing ran.
  const acted = await createAntigravityChannels({ ...sb.opts, env: { ...env, FAKE_AGY_ACT_BEFORE_WARN: "1" } }).ops.resume.run({ session: deny, message: {}, envelope: "x", mode: "queue" });
  const said = acted.ok ? (await acted.reply).notice : acted.detail;
  assert.match(said, /already reported tool steps \(write_file\).*may have run/i);
  assert.equal(fs.existsSync(act), true);
  // A full-posture resume passes no --mode, so the same agy runs normally.
  const auto = await createAntigravityChannels({ ...sb.opts, env: { ...env, FAKE_AGY_TURN_MS: "300" } }).ops.resume.run({ session: { ...deny, channel_endpoint: { hub_permission_mode: "auto" } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(auto.ok, true);
  assert.equal((await auto.reply).text.trim(), "ok");
});

test("an explicit allowlist naming every kind still counts as restricted; only no allowlist is unrestricted", async (t) => {
  const { TOOL_KINDS } = await import("../dist/tool-kinds.js");
  const { resumePosture } = await import("../dist/channels/resume-posture.js");
  const s = (ep) => ({ session_id: "x", channel_endpoint: ep });
  assert.equal(resumePosture(s({ hub_permission_mode: "auto", hub_tools: [...TOOL_KINDS] })), "restricted");
  assert.equal(resumePosture(s({ hub_permission_mode: "auto", hub_tools: [] })), "restricted");
  assert.equal(resumePosture(s({ hub_permission_mode: "auto" })), "full");
  const sb = sandbox(t, true);
  const ch = createAntigravityChannels(sb.opts);
  const out = await ch.ops.resume.run({ session: { session_id: "agy:all", provider_session_id: "c-all", cwd: sb.dir, channel_endpoint: { hub_permission_mode: "auto", hub_tools: [...TOOL_KINDS] } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  await out.reply;
  assert.deepEqual(sb.runs()[0].args, ["--conversation", "c-all", "--mode", "plan", "--input-format", "stream-json", "--output-format", "stream-json"]);
});
