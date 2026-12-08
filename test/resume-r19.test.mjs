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

test("R19-1: a hub-started agy conversation resumes in its real home with every agent-hub entry denied for the session, in every posture; a hand-started one keeps its profile", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-agy-");
  const home = path.join(dir, "home");
  const work = path.join(dir, "work");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(path.join(work, ".agents"), { recursive: true });
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { "agent-hub": SYNC_AGY_ENTRY, probe: { command: "node", args: ["probe.js"] } } }));
  // A workspace config (agy loads <workspace>/.agents/mcp_config.json too) with a hub under another name.
  fs.writeFileSync(path.join(work, ".agents", "mcp_config.json"), JSON.stringify({ mcpServers: { "team hub": { command: "node", args: ["C:/z/mcp-agent-hub/dist/index.js"] }, lint: { command: "eslint-mcp" } } }));
  // The person's own rules: kept, whatever agy does with --settings.
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), "{\n  // own rules\n  \"permissions\": { \"allow\": [\"command(git status)\"], \"deny\": [\"command(rm)\"] },\n  \"model\": \"x\",\n  \"enableTerminalSandbox\": true\n}\n");
  const log = path.join(dir, "agy.log");
  const ch = createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: home, HOME: home }, resumeStartTimeoutMs: 10_000 });
  const runs = () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const resume = async (id, cli_type, endpoint) => {
    const out = await ch.ops.resume.run({ session: { session_id: id, name: id, cli_type, provider: "antigravity", provider_session_id: `c-${id}`, cwd: work, channel_endpoint: endpoint }, message: {}, envelope: "x", mode: "queue" });
    assert.equal(out.ok, true, out.detail);
    await out.reply;
    return runs().at(-1);
  };
  for (const [id, ep] of [["auto", { hub_permission_mode: "auto" }], ["deny", { hub_permission_mode: "deny" }], ["legacy", null]]) {
    const run = await resume(id, "acp-antigravity", ep);
    assert.equal(run.home, home, `${id}: the real home, for agy and everything the turn runs`);
    assert.equal(run.homeEnv, home, `${id}: HOME too`);
    assert.match(run.noHub, /agent-hub-no-profile-hub-.*\.json$/, `${id}: the marker path the hub's own entry checks`);
    assert.equal(run.noHubPid, run.pid, `${id}: the marker names this agy process, so only its own MCP servers take it as theirs`);
    const i = run.args.indexOf("--settings");
    assert.ok(i > 0, `${id}: ${JSON.stringify(run.args)}`);
    assert.deepEqual(
      JSON.parse(run.args[i + 1]),
      { permissions: { allow: ["command(git status)"], deny: ["command(rm)", "mcp(agent-hub/*)", "mcp(team hub/*)"] }, model: "x", enableTerminalSandbox: true },
      `${id}: the whole settings file, with only the hub entries added to deny`,
    );
  }
  // The marker is removed when agy exits.
  await waitFor(() => !fs.existsSync(runs().at(-1).noHub), 5000);
  assert.equal(fs.existsSync(runs().at(-1).noHub), false);
  // A string deny is kept, as a list.
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), JSON.stringify({ permissions: { deny: "command(curl)" } }));
  {
    const run = await resume("strdeny", "acp-antigravity", { hub_permission_mode: "auto" });
    const i = run.args.indexOf("--settings");
    assert.deepEqual(JSON.parse(run.args[i + 1]), { permissions: { deny: ["command(curl)", "mcp(agent-hub/*)", "mcp(team hub/*)"] } });
  }
  const hand = await resume("hand", "antigravity", null);
  assert.equal(hand.home, home);
  assert.equal(hand.args.includes("--settings"), false, "a session a person started keeps its profile as it is");
  assert.equal(hand.noHub, null);
  assert.equal(hand.args.includes("--mode"), false, "and its vendor default");
  // No agent-hub anywhere: nothing added.
  fs.writeFileSync(path.join(home, ".gemini", "config", "mcp_config.json"), JSON.stringify({ mcpServers: { probe: { command: "node", args: ["probe.js"] } } }));
  fs.rmSync(path.join(work, ".agents"), { recursive: true });
  const plain = await resume("plain", "acp-antigravity", { hub_permission_mode: "auto" });
  assert.equal(plain.args.includes("--settings"), false);
  assert.equal(plain.noHub, null);
});

test("R19-1 review, finding 3: an agy MCP config or settings file that cannot be read or parsed refuses the resume; nothing starts", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-agyfail-");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  const log = path.join(dir, "agy.log");
  const ch = createAntigravityChannels({ launch: { command: process.execPath, args: [fakeAgy] }, env: { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: home, HOME: home } });
  const run = () => ch.ops.resume.run({ session: { session_id: "x", cli_type: "acp-antigravity", provider_session_id: "c-x", cwd: dir, channel_endpoint: { hub_permission_mode: "auto" } }, message: {}, envelope: "x", mode: "queue" });
  const cfg = path.join(home, ".gemini", "config", "mcp_config.json");
  fs.writeFileSync(cfg, '{ "mcpServers": { "agent-hub": { "command": ');
  let out = await run();
  assert.equal(out.ok, false);
  assert.notEqual(out.permanent, true, "retried inside the ladder's bound, like a failed copy build");
  assert.match(out.detail, /MCP configuration could not be read to leave the agent-hub out \(.*mcp_config\.json could not be parsed\); nothing was started/);
  // A folder where the file should be: cannot be read.
  fs.rmSync(cfg);
  fs.mkdirSync(cfg);
  out = await run();
  assert.match(out.detail, /mcp_config\.json could not be read/);
  fs.rmdirSync(cfg);
  // The person's settings.json, needed to keep their rules, unparseable.
  fs.writeFileSync(cfg, JSON.stringify({ mcpServers: { "agent-hub": SYNC_AGY_ENTRY } }));
  fs.writeFileSync(path.join(home, ".gemini", "antigravity-cli", "settings.json"), "{ not json");
  out = await run();
  assert.match(out.detail, /settings\.json could not be parsed/);
  assert.equal(fs.existsSync(log), false, "agy never ran");
});

test("R19-1 review, finding 5, and its review: the agy resume homes an earlier build made are swept, links removed as links, nothing reached through a link", async (t) => {
  const { sweepAgyResumeHomes } = await import("../dist/profile-mcp.js");
  const dir = tempDir(t, "agent-hub-r19-sweep-");
  const target = path.join(dir, "profiles", "agy", "abc123");
  fs.mkdirSync(path.join(target, "config"), { recursive: true });
  fs.writeFileSync(path.join(target, "config", "keep.txt"), "real");
  const home = path.join(dir, "profiles", "agy-home", "abc123");
  fs.mkdirSync(home, { recursive: true });
  fs.symlinkSync(target, path.join(home, ".gemini"), process.platform === "win32" ? "junction" : "dir");
  // A folder holding something the hub did not make is left alone.
  const other = path.join(dir, "profiles", "agy-home", "zzz");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, "note.txt"), "x");
  assert.deepEqual(sweepAgyResumeHomes(path.join(dir, "profiles")), [home]);
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.readFileSync(path.join(target, "config", "keep.txt"), "utf8"), "real", "the link's target is untouched");
  assert.equal(fs.existsSync(path.join(other, "note.txt")), true);
  assert.deepEqual(sweepAgyResumeHomes(path.join(dir, "nothing")), []);
  // An id folder that is itself a junction: skipped, and what it points at is untouched.
  const outside = path.join(dir, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "precious.txt"), "keep");
  fs.symlinkSync(outside, path.join(dir, "profiles", "agy-home", "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(sweepAgyResumeHomes(path.join(dir, "profiles")), []);
  assert.equal(fs.readFileSync(path.join(outside, "precious.txt"), "utf8"), "keep");
  // `agy-home` itself a junction: nothing under it is touched.
  const p2 = path.join(dir, "profiles2");
  fs.mkdirSync(p2);
  const elsewhere = path.join(dir, "elsewhere", "abc");
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(path.dirname(elsewhere), path.join(p2, "agy-home"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(sweepAgyResumeHomes(p2), []);
  assert.equal(fs.existsSync(elsewhere), true, "an empty folder behind a linked agy-home is not removed");
});

test("R19-1 review of 3a3e43b, finding 3: the hub's own entry exits only when the agy the marker names is its direct parent", async (t) => {
  const { spawn } = await import("node:child_process");
  const dir = tempDir(t, "agent-hub-r19-marker-");
  const marker = path.join(dir, "marker.json");
  const hub = path.join(here, "..", "dist", "index.js");
  // Stands in for agy: writes the marker with its own pid (as the resume does), then starts the hub directly, or through
  // one more process (a test or script the resumed turn runs). It reports the hub's exit code and stderr.
  const parent = path.join(dir, "parent.mjs");
  fs.writeFileSync(parent, `import fs from "node:fs";
import { spawn } from "node:child_process";
const [marker, hub, how] = process.argv.slice(2);
fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
const argv = how === "direct" ? [hub] : ["-e", "const c=require('node:child_process').spawn(process.execPath,[process.argv[1]],{stdio:['ignore','ignore','inherit']});c.on('exit',(x)=>process.exit(x??1));process.on('SIGTERM',()=>{c.kill();process.exit(1)})", hub];
const c = spawn(process.execPath, argv, { stdio: ["ignore", "ignore", "pipe"] });
let err = "";
c.stderr.on("data", (d) => {
  err += d;
  if (/starting as usual/.test(err)) { process.stdout.write(JSON.stringify({ code: null, stderr: err })); c.kill(); process.exit(0); }
});
c.on("exit", (code) => { process.stdout.write(JSON.stringify({ code, stderr: err })); process.exit(0); });
`);
  const run = (how) =>
    new Promise((resolve) => {
      const env = { ...process.env, AGENT_HUB_NO_PROFILE_HUB: marker, AGENT_HUB_DAEMON_PORT: "0", AGENT_HUB_EVENTS_PORT: "0", AGENT_HUB_SELF_UPDATE: "0", AGENT_HUB_AUTO_UPDATE: "0", AGENT_HUB_UPDATE_CHECK: "0", AGENT_HUB_STATE_DIR: path.join(dir, "runs") };
      delete env.AGENT_HUB_MODE;
      const p = spawn(process.execPath, [parent, marker, hub, how], { env, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      p.stdout.on("data", (d) => (out += d));
      const timer = setTimeout(() => p.kill(), 30_000);
      p.on("exit", () => (clearTimeout(timer), resolve(JSON.parse(out || '{"code":"timeout","stderr":""}'))));
    });
  const direct = await run("direct");
  assert.equal(direct.code, 0, direct.stderr);
  assert.match(direct.stderr, /not started: this is the profile's agent-hub server of a resumed agy turn \(agy pid \d+, AGENT_HUB_NO_PROFILE_HUB\)/);
  const nested = await run("nested");
  assert.notEqual(nested.code, 0, "a hub started deeper in the turn does not exit on the marker");
  assert.match(nested.stderr, /AGENT_HUB_NO_PROFILE_HUB is set but this process's parent \(pid \d+\) is not the resumed agy it names; starting as usual/);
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
  // A config.toml that cannot be read refuses the resume, nothing spawned (finding 3). One Codex cannot parse is refused
  // by Codex itself ("Error loading config.toml: ... unclosed table", codex-cli 0.165.0), so it never runs unfiltered.
  const before = fs.readFileSync(log, "utf8");
  fs.rmSync(path.join(codexHome, "config.toml"));
  fs.mkdirSync(path.join(codexHome, "config.toml"));
  const refused = await ch.ops.resume.run({ session: { session_id: "r", cli_type: "acp-codex", provider_session_id: "thread-r", cwd: null, channel_endpoint: { hub_permission_mode: "auto" } }, message: { msg_id: "m-r", kind: "question", body: "x", from_session_id: "A" }, envelope: "x", mode: "queue", signal: new AbortController().signal });
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /config could not be read to leave the agent-hub out \(.*config\.toml could not be read.*nothing was started/);
  assert.equal(fs.readFileSync(log, "utf8"), before, "codex never ran");
  fs.rmdirSync(path.join(codexHome, "config.toml"));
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

test("R19-3 review, finding 1: a turn the new daemon resumes while its start-up hub sweep is still running is not reported lost", async (t) => {
  const dir = tempDir(t, "agent-hub-r19-race-");
  // A hub row whose identity probe is slow: recover() awaits it before it finishes earlier daemons' turns.
  const slowProbe = async () => {
    await new Promise((r) => setTimeout(r, 3000));
    return "same";
  };
  const replyAfter = (ms, text) => new Promise((r) => setTimeout(() => r({ text }), ms));
  const channel = {
    key: "fake",
    ops: { resume: { supported: true, mechanism: "fake resume", relaysReply: true, run: async () => ({ ok: true, mode: "queue", detail: "fake", reply: replyAfter(5000, "LATE ANSWER") }) } },
    status: async () => null,
  };
  // The database as a previous daemon left it: a hub row, and one turn of its own that it never finished.
  const first = await startDaemon(t, [], dir);
  await reg(first.client, "peer");
  await reg(first.client, "hubrow", { cli_type: "claude", status: "active", hub_pid: process.ppid });
  first.daemon.db.setHubIdentity("hubrow", `${process.ppid}:same`);
  await reg(first.client, "worker", { cli_type: "fake", provider: "fake", provider_session_id: "c-w", status: "stopped", human_attended: false });
  // The earlier run's turn went to another agent, one no channel here serves.
  await reg(first.client, "gone", { cli_type: "other", provider: "other", provider_session_id: "c-g", status: "stopped", human_attended: false });
  const old = (await first.client.sendMessage({ from_session_id: "peer", to_session_id: "gone", kind: "question", body: "old" })).message.msg_id;
  first.daemon.db.recordResumedTurn(old, "gone", null, "an-earlier-run");
  await first.stop();
  // The new daemon: the message sent right after its start is resumed during the 3 s sweep.
  const second = await startDaemon(t, [channel], dir, { liveness: { pidIdentity: slowProbe } });
  const fresh = (await second.client.sendMessage({ from_session_id: "peer", to_session_id: "worker", kind: "question", body: "new" })).message.msg_id;
  const oldNotice = await waitFor(() => second.daemon.db.getMessage(`notice:${old}:resumed_turn`), 10_000);
  assert.ok(oldNotice, "the earlier run's turn is reported lost");
  const relay = await waitFor(() => second.daemon.db.getMessage(`relay:${fresh}`), 15_000);
  assert.equal(relay?.body, "LATE ANSWER", "the new turn's real answer arrives");
  assert.equal(second.daemon.db.getMessage(`notice:${fresh}:resumed_turn`), null, "and it was never called lost");
  assert.deepEqual(second.daemon.db.resumedTurns(), []);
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
  // Compared trimmed and without case; an id with whitespace is refused (review finding 4).
  await assert.rejects(child("twin4", "THREAD-1"), /belongs to session wk/, "another case");
  await assert.rejects(child("twin5", " thread-1 "), /only ASCII letters, digits/);
  await assert.rejects(child("twin6", "thread-1\n"), /only ASCII letters, digits/);
  // Zero-width and other Unicode that could look like another row's id (review of 3a3e43b, finding 4).
  await assert.rejects(child("twin7", "thread\u200b-1"), /only ASCII letters, digits/);
  await assert.rejects(child("twin8", "thr\u00e9ad-1"), /only ASCII letters, digits/);
  await assert.rejects(child("twin9", "thread/1"), /only ASCII letters, digits/);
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
  const env = { FAKE_AGY_LOG: log, FAKE_AGY_SIGNED_IN: "1", USERPROFILE: dir, HOME: dir, FAKE_AGY_MODE: "modewarn", FAKE_AGY_TURN_MS: "20000", FAKE_AGY_ACT_FILE: path.join(dir, "acted.txt") };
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
  assert.match(end.notice, /exited without reporting any tool step/);
  assert.doesNotMatch(end.notice, /Nothing in that turn ran/);
  assert.equal(alive(pidOf()), false, "gone when the turn is treated as ended");
  await new Promise((r) => setTimeout(r, 2000));
  assert.equal(fs.existsSync(env.FAKE_AGY_ACT_FILE), false);
});
