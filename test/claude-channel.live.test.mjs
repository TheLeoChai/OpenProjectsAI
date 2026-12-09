// Live proof of the Claude channel with real Claude Code processes (WP3). Skipped unless
// AGENT_HUB_LIVE_CLAUDE=1: it starts background Claude sessions (haiku, a few short turns) and spends tokens.
//
// Nothing here touches the live hub, its state or ports, or any real settings: a sandbox profile named
// `.claude-second` holds a copy of a signed-in profile's credentials with no MCP servers, the hooks are installed
// into that copy only, and the daemon runs in this process on a free port with its own state directory.
//   AGENT_HUB_LIVE_CLAUDE=1 node --test --test-timeout=300000 test/claude-channel.live.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { execFile, spawnSync } from "node:child_process";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { createClaudeChannels } from "../dist/channels/claude-channel.js";
import { syncCliConfigs } from "../scripts/sync-cli-configs.mjs";
import { liveClaudeSkipReason, makeClaudeSandbox } from "./helpers/claude-sandbox.mjs";

const skip = liveClaudeSkipReason() ?? false;
const TOKEN = "claude-live-test-token-1234567";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, ms = 90_000, diag = () => "") {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}. ${diag()}`);
    await sleep(500);
  }
}

let w = null; // the world: sandbox profile, daemon, client, helpers

before(async () => {
  if (skip) return;
  // Bash is allowed so a long command is a busy turn, not a permission prompt (a blocked session reads as waiting).
  const sb = makeClaudeSandbox({ name: "live", profileDirName: ".claude-second", settings: { permissions: { allow: ["Bash"] } } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wp3-live-daemon-"));
  const resumes = [];
  const channel = createClaudeChannels({ profiles: () => [{ account: "second", configDir: sb.configDir }] });
  const realResume = channel.ops.resume.run;
  channel.ops.resume.run = async (req) => (resumes.push(req.message.msg_id), realResume(req));
  const daemon = new SessionDaemon({
    port: 0,
    dbPath: path.join(dir, "sessions.db"),
    token: TOKEN,
    comms: true,
    stateDir: dir,
    channels: [channel],
    statusTtlMs: 300,
  });
  await daemon.start();
  const tokenFile = path.join(dir, "daemon.token");
  fs.writeFileSync(tokenFile, TOKEN);
  // Hooks go into the sandbox profile only: `home` is the sandbox root, never the real home.
  syncCliConfigs({ home: sb.root, apply: true, archiveDir: path.join(sb.root, "archive"), claudeProfiles: [sb.configDir], claudeHooks: true, daemonUrl: daemon.address, tokenFile });
  const hookLog = path.join(dir, "hooks.log");
  sb.env.AGENT_HUB_HOOK_LOG = hookLog; // what the hooks did, for a failure message
  const hookTail = () => (fs.existsSync(hookLog) ? fs.readFileSync(hookLog, "utf8").trim().split("\n").slice(-25).join(" | ") : "(no hook log)");
  const client = new SessionClient(daemon.address, TOKEN);
  // The daemon's answer to a send can take longer than SessionClient's 10 s (a resume starts a process), so these wait.
  const call = async (method, route, body) => {
    const res = await fetch(`${daemon.address}${route}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(90_000),
    });
    return res.json();
  };
  const sendMessage = (body) => call("POST", "/v1/messages", body);
  const sessionStatus = (id) => call("GET", `/v1/sessions/${encodeURIComponent(id)}/status`);

  const claude = (args, opts = {}) => spawnSync("claude", args, { cwd: sb.cwd, env: sb.env, encoding: "utf8", timeout: 60_000, ...opts });
  const claudeAsync = (args) =>
    new Promise((resolve) => {
      execFile("claude", args, { cwd: sb.cwd, env: sb.env, encoding: "utf8", timeout: 60_000 }, (err, stdout, stderr) =>
        resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: stdout ?? "", stderr: stderr ?? "" }),
      );
    });
  // Not spawnSync: the daemon runs in this process, and a synchronous call here would stop it answering its hooks for as long as it takes.
  const agents = (all = false) =>
    new Promise((resolve) => {
      execFile("claude", ["agents", "--json", ...(all ? ["--all"] : [])], { cwd: sb.cwd, env: sb.env, encoding: "utf8", timeout: 60_000 }, (err, stdout) => {
        try {
          resolve(err ? [] : JSON.parse(stdout || "[]"));
        } catch {
          resolve([]);
        }
      });
    });
  const started = new Set();
  const startSession = async (prompt) => {
    const r = await claudeAsync(["--bg", "--model", "haiku", prompt]);
    const short = /backgrounded\s*\S\s*(\S+)/.exec(r.stdout)?.[1];
    assert.ok(short, `claude --bg failed: ${r.stdout} ${r.stderr}`);
    const entry = await waitFor("the session in claude agents", async () => (await agents()).find((e) => e.id === short));
    started.add(entry.sessionId);
    return { short, sessionId: entry.sessionId, rowId: `cc-${entry.sessionId}` };
  };
  const transcript = (sessionId) => {
    const root = path.join(sb.configDir, "projects");
    for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
      const f = path.join(root, d, `${sessionId}.jsonl`);
      if (fs.existsSync(f)) return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    }
    return [];
  };
  const textOf = (m) => (typeof m?.message?.content === "string" ? m.message.content : (m?.message?.content ?? []).map((c) => c.text ?? "").join(""));
  const assistantTexts = (sessionId) => transcript(sessionId).filter((e) => e.type === "assistant").map(textOf);
  const registered = (rowId) => waitFor(`${rowId} to register and go idle`, () => {
    const row = daemon.db.getSession(rowId);
    return row?.status === "idle" ? row : null;
  });
  const keeper = await startSession("Reply with exactly the word KEEPER and nothing else.");
  await client.registerSession({ session_id: "orchestrator", cli_type: "claude-code", provider: "claude", name: "orchestrator", status: "active" });
  w = { claudeAsync, hookTail, keeper, sb, dir, daemon, client, sendMessage, sessionStatus, claude, agents, startSession, transcript, textOf, assistantTexts, registered, resumes, started };
});

after(async () => {
  if (!w) return;
  for (const e of await w.agents()) w.claude(["stop", e.id ?? e.sessionId]);
  w.claude(["daemon", "stop", "--any"]);
  await w.daemon.stop();
  await sleep(500);
  w.sb.cleanup();
  fs.rmSync(w.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("an idle session is woken by a message from another agent, with no polling, and the sender is told of the reply", { skip, timeout: 240_000 }, async () => {
  const s = await w.startSession("Reply with exactly the word READY and nothing else.");
  const row = await w.registered(s.rowId);
  assert.equal(row.account, "second", "the account comes from CLAUDE_CONFIG_DIR");
  assert.equal(row.channel_type, "claude_socket");
  assert.ok(row.channel_endpoint.socket && row.channel_endpoint.token, "the SessionStart hook registered the inbox socket");
  console.log(`# idle wake: session ${s.sessionId} (${row.name}), account ${row.account}, pid ${row.adapter_pid}`);

  const r = await w.sendMessage({ from_session_id: "orchestrator", to_session_id: s.rowId, kind: "progress", body: "Reply with exactly the word KIWI and nothing else." });
  assert.equal(r.rung, "wake");
  assert.equal(r.delivered, true);
  await waitFor("KIWI", () => w.assistantTexts(s.sessionId).some((t) => /KIWI/.test(t)), 90_000, () => `it said: ${JSON.stringify(w.assistantTexts(s.sessionId))}; row ${JSON.stringify(w.daemon.db.getSession(s.rowId)?.status)}`);
  const peer = w.transcript(s.sessionId).filter((e) => e.type === "user").map(w.textOf).find((t) => t.includes("[agent-hub] message from orchestrator"));
  assert.ok(peer, "the envelope reached the model as a user turn");
  assert.match(peer, new RegExp(`msg_id=${r.message.msg_id}`));
  assert.equal(new Set((await w.agents(true)).filter((e) => e.sessionId === s.sessionId).map((e) => e.sessionId)).size, 1);

  // The sender was told, without asking: delivered, then the turn end with the reply.
  const notice = await waitFor("the turn_end notice in the sender's inbox", () => w.daemon.db.getInbox("orchestrator").find((m) => m.metadata?.notice === "turn_end" && /KIWI/.test(m.body)), 90_000, () => `inbox ${JSON.stringify(w.daemon.db.getInbox("orchestrator").map((m) => [m.metadata?.notice, m.body.slice(0, 60)]))}; row ${w.daemon.db.getSession(s.rowId)?.status}; hooks: ${w.hookTail()}`);
  assert.match(notice.body, /finished a turn/);
  assert.ok(w.daemon.db.getInbox("orchestrator").some((m) => m.metadata?.notice === "delivered"));
  console.log(`# idle wake: reply KIWI under session ${s.sessionId}, msg ${r.message.msg_id} delivered by ${w.daemon.db.getMessage(r.message.msg_id).delivered_by}`);
});

test("a running session gets a message mid-turn, read between tool calls rather than as a new turn", { skip, timeout: 240_000 }, async () => {
  const s = await w.startSession(
    'Use the Bash tool to run exactly `node -e "setTimeout(function(){}, 45000)"` in the foreground (never with run_in_background) and wait for it to finish, then reply with exactly the word DONE. If another session sends you a message while you work, follow it and add the word it asks for to your reply.',
  );
  await waitFor("the Bash call to start", () => w.transcript(s.sessionId).some((e) => e.type === "assistant" && JSON.stringify(e.message?.content).includes('"tool_use"')));
  await waitFor("the session to be busy", async () => (await w.agents()).find((e) => e.sessionId === s.sessionId)?.status === "busy", 60_000, () => `listing: (see the daemon evidence); said: ${JSON.stringify(w.assistantTexts(s.sessionId))}`);
  const row = await waitFor("registration", () => w.daemon.db.getSession(s.rowId));
  const turnsBefore = w.transcript(s.sessionId).filter((e) => e.type === "user" && e.origin?.kind === "human").length;

  const r = await w.sendMessage({ from_session_id: "orchestrator", to_session_id: s.rowId, kind: "progress", body: "Add the word MANGO to your final reply.", mode: "steer" });
  // The listing's label can flap between busy and idle while a long foreground tool runs, and the channel does the same for both
  // (a socket write), so what proves "mid-turn" is the transcript below, not the label; the label is recorded for the log.
  assert.equal(r.delivered, true, r.detail);
  assert.ok(["running", "idle", "waiting_input"].includes(r.state), r.state);
  console.log(`# mid-turn: session ${s.sessionId} (${row.name}), message ${r.message.msg_id} delivered by ${w.daemon.db.getMessage(r.message.msg_id).delivered_by}; the daemon read it as ${r.state} (rung ${r.rung}, mode ${r.mode_used}) while claude agents listed it busy`);

  await waitFor("the final reply", () => w.assistantTexts(s.sessionId).some((t) => /MANGO/.test(t) && /DONE/.test(t)), 150_000);
  const t = w.transcript(s.sessionId);
  // A message read between tool calls is stored as an attachment of the running turn, not as a user prompt, so look at every entry.
  const peerAt = t.findIndex((e) => JSON.stringify(e).includes("[agent-hub] message from orchestrator"));
  const finalAt = t.findLastIndex((e) => e.type === "assistant" && /MANGO/.test(w.textOf(e)));
  assert.ok(peerAt >= 0 && finalAt > peerAt, `the message was read inside the running turn, before the final reply (message at ${peerAt}, final reply at ${finalAt} of ${t.length}; entry types ${t.map((e) => e.type).join(",")})`);
  console.log(`# mid-turn: the message is transcript entry ${peerAt} (type ${t[peerAt].type}); the reply that used it is entry ${finalAt} of ${t.length}`);
  assert.equal(t.filter((e) => e.type === "user" && e.origin?.kind === "human").length, turnsBefore, "no separate prompt turn was started for it");
  // It arrived while the long foreground command was running: after that tool call began and before the reply that used it.
  const toolAt = t.findIndex((e) => e.type === "assistant" && JSON.stringify(e.message?.content).includes("setTimeout"));
  assert.ok(toolAt >= 0 && peerAt > toolAt, `the message came after the long command started (command at ${toolAt}, message at ${peerAt})`);
});

test("a stopped session is resumed under the same session id with the message, and a second message right after does not resume it again", { skip, timeout: 280_000 }, async () => {
  const s = await w.startSession("Reply with exactly the word READY and nothing else.");
  await w.registered(s.rowId);
  await w.claudeAsync(["stop", s.short]);
  await waitFor("the session to be gone from claude agents", async () => !(await w.agents()).some((e) => e.sessionId === s.sessionId));
  const resumesBefore = w.resumes.length;

  const status = await w.sessionStatus(s.rowId);
  assert.equal(status.state, "stopped", JSON.stringify(status.evidence));

  const first = await w.sendMessage({ from_session_id: "orchestrator", to_session_id: s.rowId, kind: "progress", body: "Reply with exactly the word PEAR and nothing else." });
  assert.equal(first.rung, "resume", first.detail);
  assert.equal(first.delivered, true, first.detail);
  // Straight away, while claude agents may not list the resumed process yet and the new socket is not registered.
  const second = await w.sendMessage({ from_session_id: "orchestrator", to_session_id: s.rowId, kind: "progress", body: "Then reply with exactly the word PLUM and nothing else." });
  assert.notEqual(second.rung, "resume", "no second resume of the same session");

  await waitFor("PEAR", () => w.assistantTexts(s.sessionId).some((t) => /PEAR/.test(t)), 120_000);
  await waitFor("PLUM", () => w.assistantTexts(s.sessionId).some((t) => /PLUM/.test(t)), 120_000, () => `message rows ${JSON.stringify(w.daemon.db.getInbox(s.rowId).map((m) => [m.msg_id.slice(0, 8), m.delivery_status, m.delivered_by, m.attempts, (m.delivery_detail ?? "").slice(0, 200)]))}; row ${JSON.stringify(w.daemon.db.getSession(s.rowId)?.channel_endpoint)}; said ${JSON.stringify(w.assistantTexts(s.sessionId))}; hooks ${w.hookTail()}`);
  assert.equal(w.resumes.length - resumesBefore, 1, "exactly one resume");
  const ids = new Set((await w.agents(true)).map((e) => e.sessionId));
  for (const id of ids) assert.ok(w.started.has(id), `claude agents --all shows a session this test did not start (a copy?): ${id}`);
  const resumed = (await w.agents()).find((e) => e.sessionId === s.sessionId);
  assert.ok(resumed, "the same session id is live again");
  console.log(`# resume: stopped session ${s.sessionId} resumed once (pid ${resumed.pid}); replies PEAR and PLUM under the same id; no copies among ${ids.size} sessions`);
});
