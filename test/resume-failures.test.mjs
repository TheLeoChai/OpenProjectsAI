// Re-audit round 2 (b), F1-F3: a resume that runs and fails is bounded like one that cannot be attempted, a final refusal
// fails the message at once with what to do, and the sender's later messages are not held behind it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const TOKEN = "resume-failures-token-1234567890";

async function start(t, { channels, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-fail-"));
  const d = new SessionDaemon({ port: 0, dbPath: path.join(dir, "s.db"), token: TOKEN, comms: true, stateDir: dir, channels, statusTtlMs: 0, resumeSettleMs: 0, retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 }, ...options });
  await d.start();
  t.after(async () => {
    await d.stop().catch(() => undefined);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { d, c: new SessionClient(d.address, TOKEN) };
}
const reg = (c, id, o = {}) => c.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...o });
const toSession = (d, id) => d.db.db.prepare("SELECT * FROM messages WHERE to_session_id = ?").all(id);
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail("condition not met in time");
}

/** A provider whose sessions are never loaded, so every message to a stopped one goes to `resume`. */
function stoppedProvider(resume) {
  const calls = [];
  return {
    calls,
    channel: {
      key: "fake",
      status: async () => ({ state: "notLoaded" }),
      ops: { resume: { supported: true, mechanism: "fake resume", run: async (r) => (r.session.session_id === "w1" && calls.push(r.message.body), resume(r)) } },
    },
  };
}

test("F1 a resume the provider refuses for good fails the message at once, tells the sender why and what to do, and the sender's next message flows", async (t) => {
  const p = stoppedProvider(async (r) =>
    /first/.test(r.message.body)
      ? { ok: false, permanent: true, detail: "claude-2 does not trust C:/x; open it once in claude-2 or dispatch with a trusted cwd" }
      : { ok: true, session: { channel_type: "claude_socket" } },
  );
  const { d, c } = await start(t, { channels: [p.channel], unresumableMs: 60_000 });
  await reg(c, "A");
  await reg(c, "w1", { status: "stopped", provider_session_id: "s-1" });

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  assert.equal(m1.delivered, false);
  assert.equal(d.db.getMessage(m1.message.msg_id).delivery_status, "failed", "failed now, not after the 60 s bound");
  const finals = toSession(d, "A").filter((m) => m.msg_id === `notice:${m1.message.msg_id}:undeliverable`);
  assert.equal(finals.length, 1);
  assert.match(finals[0].body, /FAILED: .*does not trust C:\/x; open it once in claude-2 or dispatch with a trusted cwd/);

  const m2 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "second" });
  assert.equal(m2.delivered, true, "not held behind the failed one");
  assert.deepEqual(p.calls, ["first", "second"], "the refused message was tried once");
});

test("F1 a resume that runs and fails without a final answer is retried only inside the unresumable bound, then failed; later messages flow", async (t) => {
  let broken = true;
  const p = stoppedProvider(async () => (broken ? { ok: false, detail: "claude --bg --resume refused: something odd" } : { ok: true, session: { channel_type: "claude_socket" } }));
  const { d, c } = await start(t, { channels: [p.channel], unresumableMs: 500, retry: { baseMs: 20, maxMs: 80, maxAttempts: 3 } });
  await reg(c, "A");
  await reg(c, "w1", { status: "stopped", provider_session_id: "s-2" });

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "first", notify: ["failed"] });
  assert.equal(m1.delivered, false);
  const m2 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "second", notify: ["failed"] });
  assert.equal(d.db.getMessage(m2.message.msg_id).delivery_status, "queued", "inside the bound the second waits behind the first");
  const interim = toSession(d, "A").find((m) => m.msg_id === `notice:${m1.message.msg_id}:failed`);
  assert.match(interim.body, /tried again for up to 1 s/);

  // Past the retry policy's own attempt count (3) it is still retried until the bound, not parked for good.
  await until(() => d.db.getMessage(m1.message.msg_id).delivery_status === "failed");
  assert.ok(p.calls.filter((b) => b === "first").length >= 2, "retried inside the bound");
  assert.match(d.db.getMessage(m1.message.msg_id).delivery_detail, /something odd\); it was not delivered and will not be retried/);
  assert.equal(toSession(d, "A").filter((m) => m.msg_id === `notice:${m1.message.msg_id}:undeliverable`).length, 1);

  await until(() => d.db.getMessage(m2.message.msg_id).delivery_status === "failed");
  broken = false;
  const m3 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "third" });
  assert.equal(m3.delivered, true);
});

test("F3 the final reply of a turn a resume channel started goes back to the sender as a reply, and the envelope says so instead of naming peer_send", async (t) => {
  const envelopes = [];
  const p = stoppedProvider(async (r) => {
    envelopes.push(r.envelope);
    return { ok: true, reply: Promise.resolve("PINEAPPLE"), session: { channel_type: "claude_socket", channel_endpoint: { reply_relay: true } } };
  });
  p.channel.ops.resume.relaysReply = true;
  const { d, c } = await start(t, { channels: [p.channel] });
  await reg(c, "A", { status: "active", channel_type: "mcp_poll" });
  // Registered as the hub registers its agents: the uplink's tools, which the resumed process will not have.
  await reg(c, "w1", { status: "stopped", provider_session_id: "s-3", channel_type: "webhook", channel_endpoint: { url: "http://127.0.0.1:1/never", tools: ["peer_send", "parent_message"] } });

  const m1 = await c.sendMessage({ from_session_id: "A", to_session_id: "w1", kind: "question", body: "What was the secret word?" });
  assert.equal(m1.delivered, true);
  assert.match(envelopes[0], /Put your answer in your final reply in this turn; it is sent back to A automatically, so do not also send it with a tool/);
  assert.doesNotMatch(envelopes[0], /peer_send/);
  await until(() => d.db.getMessage(`relay:${m1.message.msg_id}`));
  const reply = d.db.getMessage(`relay:${m1.message.msg_id}`);
  assert.equal(reply.from_session_id, "w1");
  assert.equal(reply.to_session_id, "A");
  assert.equal(reply.kind, "reply");
  assert.equal(reply.reply_to_msg_id, m1.message.msg_id);
  assert.equal(reply.body, "PINEAPPLE");
  assert.equal(d.db.getSession("w1").channel_endpoint.tools, undefined, "the hub's tools are not claimed for the resumed process");
});

test("F3 codex exec resume hands back the turn's last agent message, and records the exec so the session is not taken for a TUI", async () => {
  const { createCodexChannels } = await import("../dist/channels/codex.js");
  const fake = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "fixtures", "fake-codex-exec.mjs");
  const ch = createCodexChannels({ launch: { command: process.execPath, args: [fake] } });
  assert.equal(ch.ops.resume.relaysReply, true);
  const session = { session_id: "w2", provider_session_id: "thread-0001", cwd: null, channel_endpoint: null };
  const out = await ch.ops.resume.run({ session, message: { msg_id: "m-1", kind: "question", body: "x", from_session_id: "A" }, envelope: "[agent-hub] message\nANSWER:PINEAPPLE", mode: "queue", signal: new AbortController().signal });
  assert.equal(out.ok, true, out.detail);
  assert.equal((await out.reply).text, "PINEAPPLE");
  assert.equal(out.session.channel_endpoint.reply_relay, true);
  assert.equal(out.session.channel_endpoint.exec_pid, out.session.pid);
});

// The agy-resume-hang gap, in Codex: `codex exec` never prompts, so an MCP call a hub-started `auto` worker would have had
// approved failed with "requires approval, but approval policy is never" (codex-cli 0.165.0, run live).
test("codex exec resume passes the hub's posture (auto bypasses approvals, deny keeps Codex's config, ask is refused) and reports denials", async (t) => {
  const { createCodexChannels } = await import("../dist/channels/codex.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-codex-posture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, "spy.mjs");
  const real = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "fixtures", "fake-codex-exec.mjs");
  const log = path.join(dir, "argv.log");
  fs.writeFileSync(fake, `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nawait import(${JSON.stringify(pathToFileURL(real).href)});\n`);
  const ch = createCodexChannels({ launch: { command: process.execPath, args: [fake] } });
  const run = (mode, extra = {}, envelope = "[agent-hub] message\nNEEDS_MCP\nANSWER:DONE") =>
    ch.ops.resume.run({
      session: { session_id: `w-${mode}`, name: `w-${mode}`, provider_session_id: `thread-${mode}`, cwd: null, channel_endpoint: { hub_permission_mode: mode, ...extra } },
      message: { msg_id: `m-${mode}`, kind: "question", body: "x", from_session_id: "A" },
      envelope,
      mode: "queue",
      signal: new AbortController().signal,
    });
  const auto = await run("auto");
  assert.equal(auto.ok, true, auto.detail);
  assert.deepEqual(await auto.reply, { text: "DONE" });
  const deny = await run("deny");
  assert.equal(deny.ok, true, deny.detail);
  assert.deepEqual(await deny.reply, { text: "DONE", denied: ["probe/probe_ping: MCP tool call requires approval, but approval policy is never"] });
  // auto narrowed to read-only by the dispatch's tool allowlist: the read-only sandbox, no bypass, so the MCP call is refused.
  const reader = await run("auto", { hub_tools: ["read", "search", "think", "fetch"], hub_tools_enforcement: "partial" });
  assert.equal(reader.ok, true, reader.detail);
  assert.deepEqual((await reader.reply).denied, ["probe/probe_ping: MCP tool call requires approval, but approval policy is never"]);
  // A process that ends before reporting the turn's end: not called an empty answer.
  const crashed = await run("deny", {}, "[agent-hub] message\nNO_TURN_END");
  assert.equal(crashed.ok, true, crashed.detail);
  const lost = await crashed.reply;
  assert.equal(lost.ended, false);
  assert.match(lost.note, /codex exited 3 without reporting the turn's end; stderr: thread panicked/);
  const ask = await run("ask");
  assert.equal(ask.ok, false);
  assert.equal(ask.permanent, true);
  assert.equal(ask.hubCanResume, true);
  assert.match(ask.detail, /permission_mode "ask".*codex exec/);
  const argv = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(argv, [
    ["exec", "resume", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "thread-auto", "-"],
    ["exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', "thread-deny", "-"],
    ["exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', "thread-auto", "-"],
    ["exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', "thread-deny", "-"],
  ], "the allowlisted agent got the read-only sandbox, not the bypass; ask spawned nothing");
});
