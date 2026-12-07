// example's example of 7 Dec: idle agents are stopped so they do not hold memory, and old worktrees and files the hub made
// are removed reliably. Each rule that keeps something (never reap, never delete) has its own case here.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, describe } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AgentRegistry } from "../dist/registry.js";
import { AgentStore } from "../dist/store.js";
import { AdapterOwners } from "../dist/adapter-owners.js";
import { createWorktree } from "../dist/worktree.js";
import { removeTreeNoFollow, runCleanup } from "../dist/housekeeping.js";
import { SessionDaemon } from "../dist/session-daemon.js";
import { SessionClient } from "../dist/session-client.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "fake-acp-agent.mjs");
const isWin = process.platform === "win32";
const DAY = 86_400_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Removed once every test is over: a test's own after hooks run in the order they were added, so a folder removed there
// would go before the registry that holds files in it has shut down.
const made = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agent-hub-hk-${prefix}-`));
  made.push(dir);
  return dir;
}

function hubConfig(dir, extra = {}) {
  return {
    providers: { fake: { command: process.execPath, args: [fixture], env: { FAKE_ACP_STATE: path.join(dir, "fake-provider.json") } } },
    defaultProvider: "fake",
    permissionMode: "auto",
    stateDir: path.join(dir, "runs"),
    maxEvents: 1000,
    eventsPort: 0,
    updateCheck: false,
    autoUpdate: false,
    idleReapMs: 60_000,
    ...extra,
  };
}

async function ask(run, text) {
  run.startTurn(text);
  const r = await run.wait(10_000);
  assert.ok(r, "turn did not finish");
  return r.turn;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

async function gone(pid, ms = 10_000) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await sleep(50);
  return !alive(pid);
}

/** A reap pass that sees every agent as idle for an hour. */
const later = () => ({ now: Date.now() + 60 * 60_000 });

describe("idle reaper", () => {
  test("an idle agent is reaped, stays resumable with why on its record, and a message brings it back with its history", async (t) => {
    const dir = tmp(t, "reap");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const events = [];
    reg.setBus({ publish: (e) => events.push(e) });
    const run = await reg.spawn({ name: "worker" });
    await ask(run, "remember alpha");
    const pid = run.adapterPid;
    assert.ok(pid);

    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["worker"]);
    assert.ok(await gone(pid), "the adapter process is gone");
    assert.equal(reg.list().length, 0);
    const record = reg.store.find("worker");
    assert.ok(record.reaped_at, "reaped_at is recorded");
    assert.match(record.reap_reason, /idle for \d+ minute/);
    assert.equal(record.stopped_at, undefined, "reaped is not stopped");
    assert.deepEqual(events.filter((e) => e.type === "agent_reaped").map((e) => e.name), ["worker"], "one notice on the bus");

    const back = await reg.resolve("worker");
    assert.equal(back.id, run.id);
    const turn = await ask(back, "and beta");
    assert.match(turn.text, /heard 2: remember alpha \| and beta/, "the provider session kept its history");
    assert.equal(reg.store.find("worker").reaped_at, undefined, "the resume clears the reap marker");
  });

  test("the inbox path revives a reaped agent; an agent it did not reap is not invented", async (t) => {
    const dir = tmp(t, "revive");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "inboxed" });
    await ask(run, "one");
    await reg.reapIdle(later());
    assert.equal(reg.held(run.id), undefined);
    const revived = await reg.heldOrRevive(run.id);
    assert.equal(revived?.id, run.id);
    assert.equal(await reg.heldOrRevive("00000000-0000-0000-0000-000000000000"), undefined);
  });

  test("dry run lists the agent and stops nothing", async (t) => {
    const dir = tmp(t, "dry");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "dry" });
    await ask(run, "x");
    const report = await reg.reapIdle({ ...later(), dryRun: true });
    assert.deepEqual(report.reaped.map((e) => e.name), ["dry"]);
    assert.equal(reg.held(run.id), run);
    assert.ok(alive(run.adapterPid));
    assert.equal(reg.store.find("dry").reaped_at, undefined);
  });

  test("never reaped: an agent idle for less than the limit", async (t) => {
    const dir = tmp(t, "young");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "young" });
    await ask(run, "x");
    const report = await reg.reapIdle();
    assert.deepEqual(report.reaped, []);
    assert.equal(reg.held(run.id), run);
  });

  test("never reaped: a turn running", async (t) => {
    const dir = tmp(t, "running");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "busy" });
    run.startTurn("SLEEP:3000 working");
    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /it is running|a turn is running/);
    assert.equal(reg.held(run.id), run);
    await run.wait(10_000);
  });

  test("never reaped: a parked permission request", async (t) => {
    const dir = tmp(t, "perm");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "asker", permissionMode: "ask" });
    run.startTurn("TOOL:edit please");
    const end = Date.now() + 10_000;
    while (run.state !== "awaiting_permission" && Date.now() < end) await sleep(20);
    assert.equal(run.state, "awaiting_permission");
    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /awaiting_permission|permission/);
    assert.equal(reg.held(run.id), run);
  });

  test("never reaped: keep_alive, set at dispatch or later, and carried across a resume", async (t) => {
    const dir = tmp(t, "keep");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const a = await reg.spawn({ name: "pinned", keepAlive: true });
    const b = await reg.spawn({ name: "later" });
    await ask(a, "x");
    await ask(b, "y");
    assert.equal(reg.setKeepAlive(b.id, true), true);
    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.deepEqual(report.kept.map((k) => k.reason), ["keep_alive is set", "keep_alive is set"]);
    assert.equal(reg.store.find("pinned").keep_alive, true);

    // Cleared, it is reaped; brought back, the record no longer has it, so it can be reaped again.
    reg.setKeepAlive(b.id, false);
    assert.deepEqual((await reg.reapIdle(later())).reaped.map((e) => e.name), ["later"]);
    // keep_alive survives a hub restart and resume.
    await reg.shutdown();
    const reg2 = new AgentRegistry(hubConfig(dir));
    t.after(() => reg2.shutdown());
    const back = await reg2.resolve("pinned");
    await ask(back, "z");
    assert.equal(reg2.store.find("pinned").keep_alive, true);
    assert.deepEqual((await reg2.reapIdle(later())).reaped, []);
  });

  test("never reaped: keep_alive set by another process (the CLI) is seen at the next pass", async (t) => {
    const dir = tmp(t, "keepcli");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "clipinned" });
    await ask(run, "x");
    const out = execFileSync(process.execPath, [path.join(here, "..", "dist", "cleanup.js"), "--keep-alive", "clipinned"], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, AGENT_HUB_STATE_DIR: path.join(dir, "runs"), AGENT_HUB_CONFIG: path.join(dir, "none.json"), AGENT_HUB_HOME: path.join(dir, "home") },
    });
    assert.match(out, /keep_alive on/);
    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.equal(report.kept[0].reason, "keep_alive is set");
    assert.equal(reg.held(run.id), run);
  });

  test("never reaped: a pending wait_for_reply, or a daemon that cannot be asked", async (t) => {
    const dir = tmp(t, "reply");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    let answer = () => 1;
    reg.setSessionContext({ url: "http://127.0.0.1:1", authToken: "x", replyWaits: async () => answer(), notify: async () => ({}) }, null);
    const run = await reg.spawn({ name: "waited" });
    await ask(run, "x");
    let report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /wait_for_reply/);
    answer = () => {
      throw new Error("daemon down");
    };
    report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /could not be asked/);
    answer = () => 0;
    report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["waited"]);
  });

  test("never reaped: an agent with no record to resume it from (a throwaway session)", async (t) => {
    const dir = tmp(t, "eph");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ ephemeral: true });
    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /no resumable record/);
    assert.equal(reg.held(run.id), run);
  });

  test("off when idleReapMs is 0", async (t) => {
    const dir = tmp(t, "off");
    const reg = new AgentRegistry(hubConfig(dir, { idleReapMs: 0 }));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "x" });
    await ask(run, "x");
    assert.deepEqual((await reg.reapIdle(later())).reaped, []);
  });

  test("with comms on, one reaped notice goes to the daemon", async (t) => {
    const dir = tmp(t, "notice");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const notices = [];
    reg.setSessionContext({ url: "http://127.0.0.1:1", authToken: "x", replyWaits: async () => 0, notify: async (n) => notices.push(n) }, null);
    reg.setInbox({ endpoint: { url: "http://127.0.0.1:1/deliver", token: "t" } });
    const run = await reg.spawn({ name: "told" });
    await ask(run, "x");
    await reg.reapIdle(later());
    const reaped = notices.filter((n) => n.event === "reaped");
    assert.equal(reaped.length, 1);
    assert.equal(reaped[0].agent_id, run.id);
    assert.ok(!notices.some((n) => n.event === "failed"), "a reap is not reported as a failure");
  });
});

describe("daemon: reaped notice and reply waits", () => {
  test("a reaped event queues one notice to the owner; reply-waits counts wait_for_reply on the session", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-hk-daemon-"));
    const daemon = new SessionDaemon({ port: 0, dbPath: path.join(dir, "sessions.db"), token: "tok-housekeeping-0123456789", comms: true, stateDir: dir, channels: [] });
    await daemon.start();
    t.after(async () => {
      await daemon.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    const client = new SessionClient(daemon.address, "tok-housekeeping-0123456789");
    await client.registerSession({ session_id: "owner-1", cli_type: "mcp-client", status: "active", channel_type: "mcp_poll" });
    await client.registerSession({ session_id: "child-1", parent_session_id: "owner-1", cli_type: "acp-codex", status: "idle", channel_type: "mcp_poll" });

    const first = await client.notify({ event: "reaped", session_id: "child-1", agent_id: "child-1", error: "idle for 31 minute(s)", event_id: "e1" });
    assert.equal(first.notified, 1);
    assert.equal(first.status, "idle", "a reaped agent stays idle, so a message still reaches its hub");
    const again = await client.notify({ event: "reaped", session_id: "child-1", agent_id: "child-1", event_id: "e1" });
    assert.equal(again.notified, 0, "the same report is one notice");
    const inbox = (await client.getInbox("owner-1", false)).messages.filter((m) => m.metadata?.notice === "reaped");
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].body, /stopped its process to free memory/);

    assert.equal(await client.replyWaits("child-1"), 0);
    const sent = await client.sendMessage({ from_session_id: "owner-1", to_session_id: "child-1", kind: "question", body: "?" });
    const msgId = sent.message?.msg_id ?? sent.msg_id;
    const waiting = client.waitForReply(msgId, 5);
    await sleep(200);
    assert.equal(await client.replyWaits("child-1"), 1);
    assert.equal(await client.replyWaits("owner-1"), 1, "the sender's side counts too");
    await waiting;
    assert.equal(await client.replyWaits("child-1"), 0);
  });
});

describe("stale adapter sweep", () => {
  async function recorded(t, stateDir, agentId) {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => {
      try {
        child.kill();
      } catch {}
    });
    const owners = new AdapterOwners(stateDir);
    owners.record(agentId, child.pid, "node -e sleep");
    const file = path.join(stateDir, "adapters", `${agentId}.${child.pid}.json`);
    const end = Date.now() + 30_000;
    while (JSON.parse(fs.readFileSync(file, "utf8")).adapter_identity === null && Date.now() < end) await sleep(100);
    assert.notEqual(JSON.parse(fs.readFileSync(file, "utf8")).adapter_identity, null, "identity captured");
    return { owners, pid: child.pid, file };
  }

  test("an adapter this hub started whose agent it no longer holds is ended", async (t) => {
    const dir = tmp(t, "stale");
    const { owners, pid, file } = await recorded(t, dir, "gone-agent");
    // A process-table read that fails under load proves nothing, and the sweep then kills nothing: try again.
    let out;
    for (let i = 0; i < 3; i++) {
      out = await owners.sweepStale(() => undefined);
      if (!out.unproven.some((u) => /could not be read/.test(u.reason))) break;
    }
    assert.deepEqual(out.stopped.map((s) => s.pid), [pid], JSON.stringify(out));
    assert.ok(await gone(pid));
    assert.ok(!fs.existsSync(file));
  });

  test("never ended: the adapter the hub still holds for that agent", async (t) => {
    const dir = tmp(t, "held");
    const { owners, pid, file } = await recorded(t, dir, "live-agent");
    const out = await owners.sweepStale((id) => (id === "live-agent" ? pid : undefined));
    assert.deepEqual(out.stopped, []);
    assert.ok(alive(pid));
    assert.ok(fs.existsSync(file));
  });

  test("never ended: a record without a start identity (the pid may have been reused)", async (t) => {
    const dir = tmp(t, "unproven");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => child.kill());
    fs.mkdirSync(path.join(dir, "adapters"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "adapters", `x.${child.pid}.json`),
      JSON.stringify({ agent_id: "x", adapter_pid: child.pid, adapter_identity: null, adapter_command: null, hub_pid: process.pid, hub_identity: null, host: os.hostname(), recorded_at: new Date().toISOString() }),
    );
    const out = await new AdapterOwners(dir).sweepStale(() => undefined);
    assert.deepEqual(out.stopped, []);
    assert.equal(out.unproven.length, 1);
    assert.ok(alive(child.pid));
  });
});

// ---------------------------------------------------------------------------- files

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function makeRepo(dir) {
  const repo = path.join(dir, "repo");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.invalid");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

let seq = 0;
async function worktreeAgent(stateDir, repo, store, { stopped = true, reaped = false } = {}) {
  const id = `aaaaaaa${++seq}-0000-0000-0000-000000000000`;
  const { info } = await createWorktree(repo, stateDir, id, `wt${seq}`);
  const now = new Date().toISOString();
  store.upsert({
    agent_id: id,
    name: `wt${seq}`,
    provider: "fake",
    session_id: `s${seq}`,
    cwd: info.path,
    permission_mode: "auto",
    worktree: info,
    created_at: now,
    updated_at: now,
    ...(stopped ? { stopped_at: now } : {}),
    ...(reaped ? { reaped_at: now, reap_reason: "idle" } : {}),
  });
  return { id, info };
}

const branchExists = (repo, branch) => git(repo, "branch", "--list", branch) !== "";

describe("worktree cleanup", () => {
  test("removes a stopped agent's clean worktree with its empty branch; keeps every other case, each with why", async (t) => {
    const dir = tmp(t, "wt");
    const repo = makeRepo(dir);
    const stateDir = path.join(dir, "runs");
    const store = new AgentStore(path.join(stateDir, "agents.json"));

    const clean = await worktreeAgent(stateDir, repo, store);
    const dirty = await worktreeAgent(stateDir, repo, store);
    fs.writeFileSync(path.join(dirty.info.path, "new.txt"), "untracked\n");
    const committed = await worktreeAgent(stateDir, repo, store);
    fs.writeFileSync(path.join(committed.info.path, "a.txt"), "changed\n");
    git(committed.info.path, "commit", "-q", "-am", "work");
    const running = await worktreeAgent(stateDir, repo, store, { stopped: false });
    const reaped = await worktreeAgent(stateDir, repo, store, { stopped: false, reaped: true });
    // A folder under worktrees/ that no record names.
    const stray = path.join(stateDir, "worktrees", "stray");
    fs.mkdirSync(stray);

    const dry = await runCleanup({ stateDir, dryRun: true });
    assert.deepEqual(dry.removed.filter((i) => i.kind === "worktree").map((i) => i.agent_id), [clean.id]);
    assert.ok(fs.existsSync(clean.info.path), "a dry run changes nothing");

    const report = await runCleanup({ stateDir });
    const removed = report.removed.filter((i) => i.kind === "worktree").map((i) => i.agent_id);
    assert.deepEqual(removed, [clean.id]);
    assert.ok(!fs.existsSync(clean.info.path));
    assert.ok(!branchExists(repo, clean.info.branch), "the empty branch went with it");

    const why = (id) => report.kept.find((i) => i.agent_id === id)?.reason;
    assert.match(why(dirty.id), /uncommitted changes/);
    assert.match(why(committed.id), /not on any remote/);
    assert.match(why(running.id), /not stopped/);
    assert.match(why(reaped.id), /reaped/);
    assert.match(report.kept.find((i) => i.path === stray).reason, /no agent record/);
    for (const kept of [dirty, committed, running, reaped]) assert.ok(fs.existsSync(kept.info.path));
    assert.ok(fs.existsSync(stray));
    assert.ok(branchExists(repo, committed.info.branch));
  });

  test("a stopped agent's worktree whose commits are all pushed goes; its branch stays", async (t) => {
    const dir = tmp(t, "pushed");
    const repo = makeRepo(dir);
    const remote = path.join(dir, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", remote], { windowsHide: true });
    git(repo, "remote", "add", "origin", remote);
    const stateDir = path.join(dir, "runs");
    const store = new AgentStore(path.join(stateDir, "agents.json"));
    const a = await worktreeAgent(stateDir, repo, store);
    fs.writeFileSync(path.join(a.info.path, "a.txt"), "pushed\n");
    git(a.info.path, "commit", "-q", "-am", "work");
    git(a.info.path, "push", "-q", "origin", a.info.branch);
    const report = await runCleanup({ stateDir });
    assert.deepEqual(report.removed.filter((i) => i.kind === "worktree").map((i) => i.agent_id), [a.id]);
    assert.ok(!fs.existsSync(a.info.path));
    assert.ok(branchExists(repo, a.info.branch));
  });

  test("never removed: a recorded worktree path outside the hub's worktrees folder", async (t) => {
    const dir = tmp(t, "outside");
    const repo = makeRepo(dir);
    const stateDir = path.join(dir, "runs");
    const store = new AgentStore(path.join(stateDir, "agents.json"));
    const outside = path.join(dir, "elsewhere");
    git(repo, "worktree", "add", "-q", "-b", "elsewhere", outside);
    const now = new Date().toISOString();
    store.upsert({ agent_id: "bbbbbbbb-0000", provider: "fake", session_id: "s", cwd: outside, permission_mode: "auto", worktree: { path: outside, branch: "elsewhere", base: git(repo, "rev-parse", "HEAD"), repo }, created_at: now, updated_at: now, stopped_at: now });
    const report = await runCleanup({ stateDir });
    assert.match(report.kept.find((i) => i.path === outside).reason, /not under the hub's worktrees folder/);
    assert.ok(fs.existsSync(outside));
  });
});

/** A directory link that the cleanup must remove as a link, never following it. */
function link(target, at) {
  fs.symlinkSync(target, at, isWin ? "junction" : "dir");
}

describe("removal never follows links", () => {
  test("a junction inside the tree is unlinked; what it points at is untouched", (t) => {
    const dir = tmp(t, "nofollow");
    const precious = path.join(dir, "precious");
    fs.mkdirSync(precious);
    fs.writeFileSync(path.join(precious, "keep.txt"), "keep");
    const root = path.join(dir, "root");
    const target = path.join(root, "victim");
    fs.mkdirSync(path.join(target, "sub"), { recursive: true });
    link(precious, path.join(target, "sub", "link"));
    removeTreeNoFollow(target, root);
    assert.ok(!fs.existsSync(target));
    assert.equal(fs.readFileSync(path.join(precious, "keep.txt"), "utf8"), "keep");
  });

  test("refuses a target outside its root, and one reached through a junction out of the root", (t) => {
    const dir = tmp(t, "refuse");
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(outside, "child"), { recursive: true });
    assert.throws(() => removeTreeNoFollow(outside, root), /not inside/);
    assert.throws(() => removeTreeNoFollow(root, root), /not inside/);
    link(outside, path.join(root, "hop"));
    assert.throws(() => removeTreeNoFollow(path.join(root, "hop", "child"), root), /resolves outside/);
    assert.ok(fs.existsSync(path.join(outside, "child")));
  });
});

describe("mirror cleanup", () => {
  function mirror(stateDir, kind, id, { ageDays = 30, auth = false, manifestAuth = true } = {}) {
    const alt = path.join(stateDir, "profiles", kind, id);
    fs.mkdirSync(alt, { recursive: true });
    const real = path.join(path.dirname(stateDir), `real-${kind}-${id}`);
    fs.mkdirSync(path.join(real, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(real, "sessions", "history.jsonl"), "history");
    link(path.join(real, "sessions"), path.join(alt, "sessions"));
    if (kind === "codex") fs.writeFileSync(path.join(alt, ".agent-hub-home"), real);
    fs.writeFileSync(path.join(alt, ".agent-hub-mirror.json"), JSON.stringify({ linked: manifestAuth ? ["sessions", "auth.json"] : ["sessions"] }));
    if (auth) {
      // Not a real sign-in: a stand-in file, hard-linked the way the hub links it.
      fs.writeFileSync(path.join(real, "auth.json"), "stand-in");
      fs.linkSync(path.join(real, "auth.json"), path.join(alt, "auth.json"));
    }
    fs.writeFileSync(path.join(alt, ".agent-hub-used"), "x");
    const t = new Date(Date.now() - ageDays * DAY);
    fs.utimesSync(path.join(alt, ".agent-hub-used"), t, t);
    return { alt, real };
  }

  test("an unused mirror is removed as links; the real home it linked to is untouched", async (t) => {
    const dir = tmp(t, "mirror");
    const stateDir = path.join(dir, "runs");
    const codex = mirror(stateDir, "codex", "aaaaaaaaaaaa", { auth: true });
    const agy = mirror(stateDir, "agy", "bbbbbbbbbbbb");
    const report = await runCleanup({ stateDir, retentionDays: 14 });
    const removed = report.removed.filter((i) => i.kind === "mirror").map((i) => i.path).sort();
    assert.deepEqual(removed, [agy.alt, codex.alt].sort());
    assert.ok(!fs.existsSync(codex.alt) && !fs.existsSync(agy.alt));
    assert.equal(fs.readFileSync(path.join(codex.real, "sessions", "history.jsonl"), "utf8"), "history");
    assert.equal(fs.readFileSync(path.join(codex.real, "auth.json"), "utf8"), "stand-in", "the real sign-in file keeps its name");
  });

  test("never removed: used within the retention, a live lease, its lock held, its auth.json not the hub's link, or named by a running adapter", async (t) => {
    const dir = tmp(t, "mirrorkeep");
    const stateDir = path.join(dir, "runs");
    const recent = mirror(stateDir, "codex", "111111111111", { ageDays: 1 });
    const leased = mirror(stateDir, "codex", "222222222222");
    // A lease of a live hub: the parent of this test process stands in for one.
    fs.mkdirSync(path.join(leased.alt, ".agent-hub-leases"));
    fs.writeFileSync(path.join(leased.alt, ".agent-hub-leases", `${process.ppid}-1`), "");
    const locked = mirror(stateDir, "codex", "333333333333");
    fs.mkdirSync(`${locked.alt}.lock`);
    fs.writeFileSync(path.join(`${locked.alt}.lock`, "owner"), `${process.ppid} other ${Date.now()}`);
    const ownAuth = mirror(stateDir, "codex", "444444444444");
    fs.writeFileSync(path.join(ownAuth.alt, "auth.json"), "a sign-in codex wrote here");
    const agyInUse = mirror(stateDir, "agy", "555555555555");
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => holder.kill());
    fs.mkdirSync(path.join(stateDir, "adapters"), { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, "adapters", `agy.${holder.pid}.json`),
      JSON.stringify({ agent_id: "agy", adapter_pid: holder.pid, adapter_command: `agy.exe acp --gemini-dir ${agyInUse.alt}`, hub_pid: process.pid }),
    );

    const report = await runCleanup({ stateDir, retentionDays: 14 });
    const why = (p) => report.kept.find((i) => i.path === p)?.reason;
    assert.match(why(recent.alt), /within the retention/);
    assert.match(why(leased.alt), /lease/);
    assert.match(why(locked.alt), /lock/);
    assert.match(why(ownAuth.alt), /auth\.json is not a link to the real home/);
    assert.match(why(agyInUse.alt), /running adapter/);
    for (const m of [recent, leased, locked, ownAuth, agyInUse]) assert.ok(fs.existsSync(m.alt));
    assert.equal(report.removed.filter((i) => i.kind === "mirror").length, 0);
  });
});

describe("turn logs and temp files", () => {
  test("turn logs of agents stopped past the retention go; recent, live and foreign ones stay", async (t) => {
    const dir = tmp(t, "logs");
    const stateDir = path.join(dir, "runs");
    const store = new AgentStore(path.join(stateDir, "agents.json"));
    const mk = (id, stoppedDaysAgo, extra) => {
      const now = new Date().toISOString();
      store.upsert({ agent_id: id, provider: "fake", session_id: id, cwd: dir, permission_mode: "auto", created_at: now, updated_at: now, ...(stoppedDaysAgo !== null ? { stopped_at: new Date(Date.now() - stoppedDaysAgo * DAY).toISOString() } : {}) });
      fs.mkdirSync(path.join(stateDir, id), { recursive: true });
      fs.writeFileSync(path.join(stateDir, id, "turn-0.json"), "{}");
      fs.writeFileSync(path.join(stateDir, id, "latest.json"), "{}");
      if (extra) fs.writeFileSync(path.join(stateDir, id, extra), "mine");
    };
    mk("cccccccc-0001", 30);
    mk("cccccccc-0002", 2);
    mk("cccccccc-0003", null);
    mk("cccccccc-0004", 30, "notes.md");
    const report = await runCleanup({ stateDir, retentionDays: 14 });
    assert.deepEqual(report.removed.filter((i) => i.kind === "turn_log").map((i) => i.agent_id), ["cccccccc-0001"]);
    assert.ok(!fs.existsSync(path.join(stateDir, "cccccccc-0001")));
    for (const id of ["cccccccc-0002", "cccccccc-0003", "cccccccc-0004"]) assert.ok(fs.existsSync(path.join(stateDir, id)));
    assert.match(report.kept.find((i) => i.agent_id === "cccccccc-0004").reason, /did not write/);
  });

  test("temp markers of dead processes, old resume configs and spills go; live, young and other files stay", async (t) => {
    const dir = tmp(t, "temp");
    const stateDir = path.join(dir, "runs");
    const tmpDir = path.join(dir, "tmp");
    const hubHome = path.join(dir, "home");
    fs.mkdirSync(tmpDir);
    fs.mkdirSync(path.join(hubHome, "resume-mcp"), { recursive: true });
    fs.mkdirSync(path.join(hubHome, "messages"), { recursive: true });
    const old = new Date(Date.now() - 30 * DAY);
    const file = (p, age = old) => {
      fs.writeFileSync(p, "x");
      fs.utimesSync(p, age, age);
      return p;
    };
    const dead = file(path.join(tmpDir, "agent-hub-no-profile-hub-999999-1-abc123.json"));
    const live = file(path.join(tmpDir, `agent-hub-no-profile-hub-${process.ppid}-1-abc123.json`));
    const young = file(path.join(tmpDir, "agent-hub-no-profile-hub-999998-1-abc123.json"), new Date());
    const other = file(path.join(tmpDir, "someone-elses.json"));
    const resume = file(path.join(hubHome, "resume-mcp", "sid.json"));
    const spill = file(path.join(hubHome, "messages", `${"a".repeat(32)}.txt`));
    const report = await runCleanup({ stateDir, tmpDir, hubHome });
    for (const p of [dead, resume, spill]) assert.ok(!fs.existsSync(p), p);
    for (const p of [live, young, other]) assert.ok(fs.existsSync(p), p);
    assert.match(report.kept.find((i) => i.path === live).reason, /still running/);
  });

  test("the CLI dry run lists and changes nothing", async (t) => {
    const dir = tmp(t, "cli");
    const stateDir = path.join(dir, "runs");
    const store = new AgentStore(path.join(stateDir, "agents.json"));
    const now = new Date().toISOString();
    store.upsert({ agent_id: "dddddddd-0001", provider: "fake", session_id: "x", cwd: dir, permission_mode: "auto", created_at: now, updated_at: now, stopped_at: new Date(Date.now() - 30 * DAY).toISOString() });
    fs.mkdirSync(path.join(stateDir, "dddddddd-0001"));
    fs.writeFileSync(path.join(stateDir, "dddddddd-0001", "turn-0.json"), "{}");
    const out = execFileSync(process.execPath, [path.join(here, "..", "dist", "cleanup.js"), "--dry-run"], {
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, AGENT_HUB_STATE_DIR: stateDir, AGENT_HUB_CONFIG: path.join(dir, "none.json"), AGENT_HUB_HOME: path.join(dir, "home") },
    });
    assert.match(out, /^dry run: 1 would remove/m);
    assert.match(out, /would remove turn_log .*dddddddd-0001/);
    assert.ok(fs.existsSync(path.join(stateDir, "dddddddd-0001")));
  });
});
