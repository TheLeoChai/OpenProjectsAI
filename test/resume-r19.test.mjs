// Audit round 19 on PR #9: the resume posture's remaining gaps.
// R19-1: a hub-started Codex or agy agent is resumed without the profile's agent-hub, as its live worker was.
// R19-2: a hub-started row with no recorded posture resumes in the most restrictive one, and the sender is told.
// R19-3: a resumed turn the daemon was waiting on when it died is told to the sender by the next daemon.
// R19-4: a session credential cannot register a row on a conversation another row holds; its children resume restricted.
// R19-5: stderr is redacted before it is cut; chat_mode resumes restricted.
// Every vendor home here is a sandbox; nothing reads the person's real profiles.
import "./fixtures/temp-hub-config.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";
import { exitGuard } from "./fixtures/codex-sandbox.mjs";
import { createAntigravityChannels } from "../dist/channels/antigravity.js";
import { createCodexChannels, codexResumeHubOffArgs } from "../dist/channels/codex.js";
import { claudeResumePostureArgs } from "../dist/channels/claude-channel.js";
import { resumePosture, unrecordedPostureNotice } from "../dist/channels/resume-posture.js";
import { codexAgentHubNames, isAgentHubServer } from "../dist/profile-mcp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeAgy = path.join(here, "fixtures", "fake-agy.mjs");
const fakeCodex = path.join(here, "fixtures", "fake-codex-exec.mjs");
const TOKEN = "r19-test-token-0123456789abcdef";
exitGuard(after);

// No test may build a profile copy under the person's own state dir.
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-r19-state-"));
const savedState = process.env.AGENT_HUB_STATE_DIR;
process.env.AGENT_HUB_STATE_DIR = stateRoot;
after(() => {
  if (savedState === undefined) delete process.env.AGENT_HUB_STATE_DIR;
  else process.env.AGENT_HUB_STATE_DIR = savedState;
});

async function removeDir(dir) {
  for (let i = 0; i < 40; i++) {
    try {
      // Junctions inside are removed as links by rmSync on Windows; their targets are inside the same temp dir anyway.
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => removeDir(dir));
  return dir;
}

async function startDaemon(t, channels, dir = tempDir(t, "agent-hub-r19-daemon-"), extra = {}) {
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
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await daemon.stop();
  };
  t.after(stop);
  return { daemon, client: new SessionClient(daemon.address, TOKEN), stop, dir };
}

const reg = (client, id, over = {}) => client.registerSession({ session_id: id, cli_type: "fake", provider: "fake", name: id, status: "idle", ...over });

async function waitFor(fn, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** What scripts/sync-cli-configs.mjs writes into a Codex config.toml and agy's mcp_config.json (sections 3 and 4). */
const SYNC_CODEX_ENTRY = `\n\n[mcp_servers.agent-hub]\nstartup_timeout_sec = 60\ncommand = '${process.execPath}'\nargs = ['C:\\\\x\\\\mcp-agent-hub\\\\dist\\\\index.js']\n\n[mcp_servers.agent-hub.env]\nAGENT_HUB_CLIENT_CLI = "codex"\n`;
const SYNC_AGY_ENTRY = { command: "node", args: ["C:/x/mcp-agent-hub/dist/index.js"], timeoutSeconds: 600, env: { AGENT_HUB_CLIENT_CLI: "antigravity" } };

// ---------------------------------------------------------------- R19-1

test("R19-1: what sync-cli-configs.mjs writes into the Codex and agy profiles is what the filter leaves out", () => {
  // The script's own entries (it keeps writing them: they are how a person's own Codex or agy session reaches the hub).
  assert.deepEqual(codexAgentHubNames(`[mcp_servers.linear]\ncommand = "npx"\nargs = ["linear"]${SYNC_CODEX_ENTRY}`), ["agent-hub"]);
  assert.equal(isAgentHubServer("agent-hub", SYNC_AGY_ENTRY), true);
  // Under another name too: the command and the AGENT_HUB_ env name give it away.
  assert.equal(isAgentHubServer("orchestrator", SYNC_AGY_ENTRY), true);
  assert.equal(isAgentHubServer("linear", { command: "npx", args: ["linear"] }), false);
});

test("R19-1: a hub-started agy conversation resumes on the profile copy without the agent-hub, in every posture; a hand-started one keeps its profile", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-agy-");
  const home = path.join(dir, "home");
  const profileDir = path.join(dir, "profiles");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "conv.txt"), "conversation");
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { "agent-hub": SYNC_AGY_ENTRY, probe: { command: "node", args: ["probe.js"] } } }));
  const log = path.join(dir, "agy.log");
  const ch = createAntigravityChannels({
    launch: { command: process.execPath, args: [fakeAgy] },
    env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: home, HOME: home },
    resumeStartTimeoutMs: 10_000,
    profileDir,
  });
  const runs = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const resume = async (id, cli_type, endpoint) => {
    const out = await ch.ops.resume.run({ session: { session_id: id, name: id, cli_type, provider: "antigravity", provider_session_id: `c-${id}`, cwd: dir, channel_endpoint: endpoint }, message: {}, envelope: "x", mode: "queue" });
    assert.equal(out.ok, true, out.detail);
    await out.reply;
    return runs().at(-1);
  };
  for (const [id, ep] of [["auto", { hub_permission_mode: "auto" }], ["deny", { hub_permission_mode: "deny" }], ["legacy", null]]) {
    const run = await resume(id, "acp-antigravity", ep);
    assert.notEqual(run.home, home, `${id}: not the real profile`);
    assert.ok(run.home.startsWith(profileDir), `${id}: ${run.home}`);
    const cfg = JSON.parse(fs.readFileSync(path.join(run.home, ".gemini", "config", "mcp_config.json"), "utf8"));
    assert.deepEqual(Object.keys(cfg.mcpServers), ["probe"], `${id}: the agent-hub is left out, the rest kept`);
    assert.equal(fs.readFileSync(path.join(run.home, ".gemini", "antigravity-cli", "conv.txt"), "utf8"), "conversation", "conversations stay linked to the real folder");
    if (process.platform === "win32") assert.equal(run.homeEnv, home, "HOME stays the real one for the turn's own tools");
  }
  const hand = await resume("hand", "antigravity", null);
  assert.equal(hand.home, home, "a session a person started keeps its profile as it is");
  assert.deepEqual(hand.args.slice(0, 2), ["--conversation", "c-hand"]);
  assert.equal(hand.args.includes("--mode"), false, "and its vendor default");
});

test("R19-1: a hub-started agy resume whose profile copy cannot be built is not started on the real profile", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-agyfail-");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { "agent-hub": SYNC_AGY_ENTRY } }));
  // A file where the profile folder should be: nothing can be made under it.
  const profileDir = path.join(dir, "not-a-folder");
  fs.writeFileSync(profileDir, "x");
  const log = path.join(dir, "agy.log");
  const ch = createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: home, HOME: home }, profileDir });
  const out = await ch.ops.resume.run({ session: { session_id: "x", cli_type: "acp-antigravity", provider_session_id: "c-x", cwd: dir, channel_endpoint: { hub_permission_mode: "auto" } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(out.ok, false);
  assert.match(out.detail, /profile copy without the agent-hub could not be built.*nothing was started/);
  assert.equal(fs.existsSync(log), false, "agy never ran");
});

test("R19-1: a hub-started Codex thread resumes with the profile's agent-hub entries turned off, in every posture; a hand-started one keeps its config", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-codex-");
  const codexHome = path.join(dir, "codex-home");
  fs.mkdirSync(codexHome);
  fs.writeFileSync(path.join(codexHome, "config.toml"), `[mcp_servers.probe]\ncommand = "node"\nargs = ["probe.js"]\n\n[mcp_servers."hub two"]\ncommand = "node"\nargs = ["C:/y/agent-hub/dist/index.js"]${SYNC_CODEX_ENTRY}`);
  const log = path.join(dir, "argv.log");
  const spy = path.join(dir, "spy.mjs");
  fs.writeFileSync(spy, `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");\nawait import(${JSON.stringify(pathToFileURL(fakeCodex).href)});\n`);
  const ch = createCodexChannels({ launch: { command: process.execPath, args: [spy] }, codexHome });
  const run = async (id, cli_type, endpoint) => {
    const out = await ch.ops.resume.run({ session: { session_id: id, name: id, cli_type, provider_session_id: `thread-${id}`, cwd: null, channel_endpoint: endpoint }, message: { msg_id: `m-${id}`, kind: "question", body: "x", from_session_id: "A" }, envelope: "ANSWER:DONE", mode: "queue", signal: new AbortController().signal });
    assert.equal(out.ok, true, out.detail);
    return out.reply;
  };
  const off = ["-c", 'mcp_servers={"hub two"={enabled=false},agent-hub={enabled=false}}'];
  await run("auto", "acp-codex", { hub_permission_mode: "auto" });
  await run("deny", "acp-codex", { hub_permission_mode: "deny" });
  const legacy = await run("legacy", "acp-codex", null);
  await run("hand", "codex", null);
  const argv = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(argv, [
    ["exec", "resume", "--json", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", ...off, "thread-auto", "-"],
    ["exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', ...off, "thread-deny", "-"],
    // R19-2: no posture recorded on a row the hub created: the read-only sandbox, as deny.
    ["exec", "resume", "--json", "--skip-git-repo-check", "-c", 'sandbox_mode="read-only"', ...off, "thread-legacy", "-"],
    ["exec", "resume", "--json", "--skip-git-repo-check", "thread-hand", "-"],
  ]);
  assert.match(legacy.notice, /legacy has no recorded permission mode.*most restrictive mode \(Codex's read-only sandbox/);
  // No agent-hub in the profile: nothing is added.
  fs.writeFileSync(path.join(codexHome, "config.toml"), `[mcp_servers.probe]\ncommand = "node"\nargs = ["probe.js"]\n`);
  assert.deepEqual(codexResumeHubOffArgs({ session_id: "x", cli_type: "acp-codex" }, codexHome), []);
});

// ---------------------------------------------------------------- R19-2, R19-6

test("R19-2 and R19-6: a hub-started row with no posture, and a chat_mode agent under auto, resume restricted; hand-started rows keep the default", () => {
  const s = (cli_type, ep) => ({ session_id: "x", name: "x", cli_type, channel_endpoint: ep });
  assert.equal(resumePosture(s("acp-claude", null)), "deny");
  assert.equal(resumePosture(s("acp-codex", { tools: ["parent_message"] })), "deny");
  assert.equal(resumePosture(s("claude", null)), undefined, "a hook-registered session: the vendor's default");
  assert.equal(resumePosture(s("acp-codex", { hub_permission_mode: "auto", hub_chat_mode: true })), "restricted");
  assert.equal(resumePosture(s("acp-codex", { hub_permission_mode: "auto" })), "full");
  assert.deepEqual(claudeResumePostureArgs(s("acp-claude", null)), ["--permission-mode", "dontAsk"]);
  assert.deepEqual(claudeResumePostureArgs(s("acp-claude", { hub_permission_mode: "auto", hub_chat_mode: true })), ["--permission-mode", "dontAsk"]);
  assert.deepEqual(claudeResumePostureArgs(s("claude", null)), []);
  assert.match(unrecordedPostureNotice(s("acp-claude", null), "dontAsk"), /x has no recorded permission mode.*\(dontAsk\).*Dispatch it again/);
  assert.equal(unrecordedPostureNotice(s("acp-claude", { hub_permission_mode: "deny" }), "dontAsk"), undefined);
  assert.equal(unrecordedPostureNotice(s("claude", null), "dontAsk"), undefined);
});

test("R19-2: a hub-started agy conversation with no recorded posture resumes in plan mode, and the sender is told", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-agy-legacy-");
  const log = path.join(dir, "agy.log");
  const ch = createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: dir, HOME: dir, FAKE_AGY_REPLY: "ANSWERED" }, resumeStartTimeoutMs: 10_000, profileDir: path.join(dir, "profiles") });
  const { client } = await startDaemon(t, [ch]);
  await reg(client, "peer");
  await reg(client, "old-agy", { cli_type: "acp-antigravity", provider: "antigravity", provider_session_id: "conv-old", status: "stopped", cwd: dir, human_attended: false });
  const id = (await client.sendMessage({ from_session_id: "peer", to_session_id: "old-agy", kind: "question", body: "write a file" })).message.msg_id;
  const inbox = await waitFor(async () => {
    const m = (await client.getInbox("peer", false)).messages;
    return m.some((x) => x.msg_id === `notice:${id}:resumed_turn`) && m.some((x) => x.msg_id === `relay:${id}`) ? m : null;
  });
  assert.ok(inbox, "both the answer and the notice arrived");
  const run = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual(run.args.slice(0, 4), ["--conversation", "conv-old", "--mode", "plan"]);
  const notice = inbox.find((x) => x.msg_id === `notice:${id}:resumed_turn`);
  assert.match(notice.body, /old-agy has no recorded permission mode.*agy's plan mode/);
  assert.equal(inbox.find((x) => x.msg_id === `relay:${id}`).body.trim(), "ANSWERED");
});

test("R19-6: a chat_mode dispatch records it on the session row", async (t) => {
  const { AgentRegistry } = await import("../dist/registry.js");
  const dir = tempDir(t, "agent-hub-r19-registry-");
  const fakeProvider = path.join(here, "fixtures", "fake-acp-agent.mjs");
  const registry = new AgentRegistry({
    providers: { fake: { command: process.execPath, args: [fakeProvider], env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json") } } },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
  });
  t.after(() => registry.shutdown());
  const registered = [];
  registry.setSessionContext({ url: "http://127.0.0.1:9", authToken: "admin-token", registerSession: async (input) => (registered.push(input), input) }, "parent-session");
  await registry.spawn({ name: "debater", permissionMode: "auto", configOptions: { collaboration_mode: "plan" } });
  await registry.spawn({ name: "builder", permissionMode: "auto" });
  const ep = (name) => registered.find((r) => r.name === name)?.channel_endpoint;
  assert.equal(ep("debater").hub_chat_mode, true);
  assert.equal(ep("builder").hub_chat_mode, undefined);
  assert.equal(resumePosture({ session_id: "d", cli_type: "acp-fake", channel_endpoint: ep("debater") }), "restricted");
});

// ---------------------------------------------------------------- R19-3

test("R19-3: a resumed turn the daemon was waiting on when it stopped is told to the sender by the next daemon; a relayed one is not", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-restart-");
  let release;
  const hanging = new Promise((r) => (release = r));
  t.after(() => release?.(null));
  const channel = (reply) => ({
    key: "fake",
    ops: {
      resume: { supported: true, mechanism: "fake resume", relaysReply: true, run: async () => ({ ok: true, mode: "queue", detail: "fake", reply: reply(), session: { pid: 999_999_9 } }) },
    },
    status: async () => null,
  });
  // First daemon: one turn that never ends (the daemon dies first), one that is answered.
  let n = 0;
  const first = await startDaemon(t, [channel(() => (++n === 1 ? hanging : Promise.resolve({ text: "ANSWERED" })))], dir);
  await reg(first.client, "peer");
  await reg(first.client, "slow", { cli_type: "fake", provider: "fake", provider_session_id: "c-slow", status: "stopped", human_attended: false });
  await reg(first.client, "fast", { cli_type: "fake", provider: "fake", provider_session_id: "c-fast", status: "stopped", human_attended: false });
  const slow = (await first.client.sendMessage({ from_session_id: "peer", to_session_id: "slow", kind: "question", body: "run the tests" })).message.msg_id;
  assert.ok(await waitFor(() => first.daemon.db.getMessage(slow)?.delivery_status === "delivered"), "delivered");
  const fast = (await first.client.sendMessage({ from_session_id: "peer", to_session_id: "fast", kind: "question", body: "hi" })).message.msg_id;
  assert.ok(await waitFor(() => first.daemon.db.getMessage(`relay:${fast}`)), "the answered turn was relayed");
  assert.deepEqual(first.daemon.db.resumedTurns().map((r) => r.msg_id), [slow], "only the turn still running is recorded");
  await first.stop();
  // The next daemon on the same database: one notice for the lost turn, nothing for the relayed one.
  const second = await startDaemon(t, [], dir);
  const notice = await waitFor(() => second.daemon.db.getMessage(`notice:${slow}:resumed_turn`));
  assert.ok(notice, "the sender was told");
  assert.equal(notice.to_session_id, "peer");
  assert.equal(notice.kind, "blocker");
  assert.match(notice.body, /slow was resumed for your message .* but the hub's session daemon stopped before that turn ended, so its answer was not relayed/);
  assert.match(notice.body, /pid 9999999\) has ended/);
  assert.match(notice.body, /agent_transcript/);
  assert.equal(second.daemon.db.getMessage(`notice:${fast}:resumed_turn`), null);
  assert.deepEqual(second.daemon.db.resumedTurns(), [], "nothing left to tell");
  // A third start tells nobody again.
  await second.stop();
  const third = await startDaemon(t, [], dir);
  await new Promise((r) => setTimeout(r, 300));
  const toPeer = (await third.client.getInbox("peer", false)).messages.filter((m) => m.msg_id === `notice:${slow}:resumed_turn`);
  assert.deepEqual(toPeer.map((m) => m.msg_id), [`notice:${slow}:resumed_turn`], "still the one notice");
});

// ---------------------------------------------------------------- R19-4

test("R19-4: a session credential cannot register or repoint a row onto a conversation another row holds", async (t) => {
  const { client, daemon } = await startDaemon(t, []);
  const secret = "worker-secret-0123456789abcdef";
  await reg(client, "wk", { cli_type: "acp-codex", provider: "codex", provider_session_id: "thread-1", secret, channel_endpoint: { hub_permission_mode: "deny", hub_tools: ["read"], hub_tools_enforcement: "partial" } });
  await reg(client, "other", { cli_type: "acp-antigravity", provider: "antigravity", provider_session_id: "conv-other" });
  const own = new SessionClient(daemon.address, secret);
  const child = (id, psid, cli_type = "acp-codex") => own.registerSession({ session_id: id, parent_session_id: "wk", cli_type, provider: "codex", provider_session_id: psid, status: "stopped" });
  await assert.rejects(child("twin", "thread-1"), /provider_session_id thread-1 belongs to session wk/, "its own conversation");
  await assert.rejects(child("twin2", "conv-other", "acp-antigravity"), /belongs to session other/, "another agent's");
  await assert.rejects(child("twin3", "thread-1", "codex"), /belongs to session wk/, "under a hand-started cli_type too");
  assert.equal(daemon.db.getSession("twin"), null);
  // A child on a conversation of its own is allowed, and recorded as deny whatever it asked for.
  await child("kid", "thread-kid");
  assert.equal(resumePosture(daemon.db.getSession("kid")), "deny");
  assert.equal(daemon.db.getSession("kid").channel_endpoint.hub_posture_source, "session_child");
  // Re-registering itself with its own conversation is fine; repointing itself onto another row's is not.
  await own.registerSession({ session_id: "wk", cli_type: "acp-codex", provider: "codex", provider_session_id: "thread-1", status: "idle" });
  await assert.rejects(own.updateSession("wk", { provider_session_id: "conv-other" }), /belongs to session other/);
  // The kid's own credential cannot lift its posture either.
  const kidSecret = "kid-secret-0123456789abcdef0";
  daemon.db.setSecret("kid", kidSecret);
  const kid = new SessionClient(daemon.address, kidSecret);
  await kid.updateSession("kid", { channel_endpoint: { hub_permission_mode: "auto", hub_posture_source: null } });
  assert.equal(resumePosture(daemon.db.getSession("kid")), "deny");
  // The admin token is not limited.
  await client.registerSession({ session_id: "hook-twin", cli_type: "codex", provider: "codex", provider_session_id: "thread-1", status: "idle" });
  assert.equal(daemon.db.getSession("hook-twin").provider_session_id, "thread-1");
});

// ---------------------------------------------------------------- R19-5

test("R19-5: stderr is redacted before it is cut, so a cut inside a token leaves none of it", async (t) => {
  const token = "sk-ant-api03-" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(3);
  // The last 300 characters start inside the token.
  const stderr = `boot\nANTHROPIC_API_KEY=${token}\n${"plain output. ".repeat(17)}\n`;
  const tailOfToken = token.slice(-50);
  // agy: a run that exits without its result quotes stderr.
  const dir = tempDir(t, "agent-hub-r19-redact-");
  const ch = createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { FAKE_AGY_SIGNED_IN: "1", USERPROFILE: dir, HOME: dir, FAKE_AGY_MODE: "noresult", FAKE_AGY_STDERR: stderr }, resumeStartTimeoutMs: 10_000 });
  const out = await ch.ops.resume.run({ session: { session_id: "a", provider_session_id: "c-a", cwd: dir, channel_endpoint: { hub_permission_mode: "deny" } }, message: {}, envelope: "x", mode: "queue" });
  assert.equal(out.ok, true, out.detail);
  const end = await out.reply;
  assert.equal(end.ended, false);
  assert.ok(!end.note.includes(tailOfToken), end.note);
  assert.match(end.note, /(plain output. ){10}/, "the rest of stderr is still quoted");
  // Codex: the same.
  const saved = process.env.FAKE_CODEX_STDERR;
  process.env.FAKE_CODEX_STDERR = stderr;
  t.after(() => (saved === undefined ? delete process.env.FAKE_CODEX_STDERR : (process.env.FAKE_CODEX_STDERR = saved)));
  const cx = createCodexChannels({ launch: { command: process.execPath, args: [fakeCodex] }, codexHome: dir });
  const c = await cx.ops.resume.run({ session: { session_id: "c", provider_session_id: "thread-c", cwd: null, channel_endpoint: { hub_permission_mode: "deny" } }, message: { msg_id: "m", kind: "question", body: "x", from_session_id: "A" }, envelope: "NO_TURN_END", mode: "queue", signal: new AbortController().signal });
  const cend = await c.reply;
  assert.equal(cend.ended, false);
  assert.ok(!cend.note.includes(tailOfToken), cend.note);
  // The ladder's own cut of the vendor's note: redacted first, so the head of a token across the cut is masked too.
  const ch2 = createAntigravityChannels({});
  ch2.ops.resume = { supported: true, mechanism: "fake", relaysReply: true, run: async () => ({ ok: true, mode: "queue", detail: "fake", reply: Promise.resolve({ text: null, note: `${"z".repeat(570)} key=${token}` }) }) };
  const { client } = await startDaemon(t, [ch2]);
  await reg(client, "peer");
  await reg(client, "agy:n", { cli_type: "antigravity", provider: "antigravity", provider_session_id: "c-n", status: "stopped", human_attended: false });
  const id = (await client.sendMessage({ from_session_id: "peer", to_session_id: "agy:n", kind: "question", body: "go" })).message.msg_id;
  const notice = await waitFor(async () => (await client.getInbox("peer", false)).messages.find((m) => m.msg_id === `notice:${id}:resumed_turn`));
  assert.ok(notice);
  assert.ok(!notice.body.includes(token.slice(0, 20)), notice.body);
});

test("R19-7: a plan-mode resume killed on agy's --mode warning is reported only once its process has exited", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-modekill-");
  const log = path.join(dir, "agy.log");
  const env = { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: dir, HOME: dir, FAKE_AGY_MODE: "modewarn", FAKE_AGY_TURN_MS: "1500", FAKE_AGY_ACT_FILE: path.join(dir, "acted.txt") };
  const deny = { session_id: "mw", provider_session_id: "c-mw", cwd: dir, channel_endpoint: { hub_permission_mode: "deny" } };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pidOf = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).at(-1).pid;
  const before = await createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env, resumeStartTimeoutMs: 10_000 }).ops.resume.run({ session: deny, message: {}, envelope: "x", mode: "queue" });
  assert.equal(before.ok, false);
  assert.equal(alive(pidOf()), false, "gone when the failure is reported");
  const after = await createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { ...env, FAKE_AGY_WARN_AFTER_OUTPUT: "1" }, resumeStartTimeoutMs: 10_000 }).ops.resume.run({ session: deny, message: {}, envelope: "x", mode: "queue" });
  assert.equal(after.ok, true, after.detail);
  const end = await after.reply;
  assert.match(end.notice, /Nothing in that turn ran/);
  assert.equal(alive(pidOf()), false, "gone when the turn is treated as ended");
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(fs.existsSync(env.FAKE_AGY_ACT_FILE), false);
});
