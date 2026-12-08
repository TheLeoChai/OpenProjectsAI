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
import { createWorktree, ensureWorktree, holdWorktree, releaseWorktree, tryWorktreeLock } from "../dist/worktree.js";
import { processIdentity } from "../dist/process-table.js";
import { hubHomeFor, removeTreeNoFollow, runCleanup } from "../dist/housekeeping.js";
import { listProcesses } from "../dist/process-table.js";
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

/** The hub records each adapter's process tree right after spawn; the tests wait for it before a reap pass. */
async function reapNow(reg, opts) {
  // One process table for the baseline and the pass, read until it answers: under load a single read can fail, and
  // the reaper then rightly keeps every agent, which is not what these tests are about.
  let table = null;
  for (let i = 0; i < 10 && !table; i++) table = await listProcesses(3);
  assert.ok(table, "the process table could be read");
  for (const run of reg.list()) await run.recordProcessBaseline(table);
  return reg.reapIdle({ ...opts, table });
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

    const report = await reapNow(reg, later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["worker"]);
    // Review F7: while the adapter lives, its ownership record stays for the sweep; once it exits, the record goes.
    const recordFile = path.join(dir, "runs", "adapters", `${run.id}.${pid}.json`);
    if (alive(pid)) assert.ok(fs.existsSync(recordFile), "an adapter still alive after the stop keeps its record");
    assert.ok(await gone(pid, 60_000), "the adapter process is gone");
    const end = Date.now() + 10_000;
    while (fs.existsSync(recordFile) && Date.now() < end) await sleep(50);
    assert.ok(!fs.existsSync(recordFile), "its record goes once it has exited");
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
    await reapNow(reg, later());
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
    const report = await reapNow(reg, { ...later(), dryRun: true });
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
    const report = await reapNow(reg, );
    assert.deepEqual(report.reaped, []);
    assert.equal(reg.held(run.id), run);
  });

  test("never reaped: a turn running", async (t) => {
    const dir = tmp(t, "running");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "busy" });
    // Long enough to outlast the pass on a loaded machine (recording the process tree takes seconds there).
    run.startTurn("SLEEP:60000 working");
    const report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /it is running|a turn is running/);
    assert.equal(reg.held(run.id), run);
    await run.cancel();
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
    const report = await reapNow(reg, later());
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
    const report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.deepEqual(report.kept.map((k) => k.reason), ["keep_alive is set", "keep_alive is set"]);
    assert.equal(reg.store.find("pinned").keep_alive, true);

    // Cleared, it is reaped; brought back, the record no longer has it, so it can be reaped again.
    reg.setKeepAlive(b.id, false);
    assert.deepEqual((await reapNow(reg, later())).reaped.map((e) => e.name), ["later"]);
    // keep_alive survives a hub restart and resume.
    await reg.shutdown();
    const reg2 = new AgentRegistry(hubConfig(dir));
    t.after(() => reg2.shutdown());
    const back = await reg2.resolve("pinned");
    await ask(back, "z");
    assert.equal(reg2.store.find("pinned").keep_alive, true);
    assert.deepEqual((await reapNow(reg2, later())).reaped, []);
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
    const report = await reapNow(reg, later());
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
    let report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /wait_for_reply/);
    answer = () => {
      throw new Error("daemon down");
    };
    report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /could not be asked/);
    answer = () => 0;
    report = await reapNow(reg, later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["waited"]);
  });

  test("never reaped: an agent with no record to resume it from (a throwaway session)", async (t) => {
    const dir = tmp(t, "eph");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ ephemeral: true });
    const report = await reapNow(reg, later());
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
    assert.deepEqual((await reapNow(reg, later())).reaped, []);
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
    await reapNow(reg, later());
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
    // Up to 90 s, as the orphan recovery tests allow: the process table query queues behind a loaded machine.
    const end = Date.now() + 90_000;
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
  test("a junction inside the tree is unlinked; what it points at is untouched", async (t) => {
    const dir = tmp(t, "nofollow");
    const precious = path.join(dir, "precious");
    fs.mkdirSync(precious);
    fs.writeFileSync(path.join(precious, "keep.txt"), "keep");
    const root = path.join(dir, "root");
    const target = path.join(root, "victim");
    fs.mkdirSync(path.join(target, "sub"), { recursive: true });
    link(precious, path.join(target, "sub", "link"));
    await removeTreeNoFollow(target, root);
    assert.ok(!fs.existsSync(target));
    assert.equal(fs.readFileSync(path.join(precious, "keep.txt"), "utf8"), "keep");
  });

  test("refuses a target outside its root, and one reached through a junction out of the root", async (t) => {
    const dir = tmp(t, "refuse");
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(root);
    fs.mkdirSync(path.join(outside, "child"), { recursive: true });
    await assert.rejects(removeTreeNoFollow(outside, root), /not inside/);
    await assert.rejects(removeTreeNoFollow(root, root), /not inside/);
    link(outside, path.join(root, "hop"));
    await assert.rejects(removeTreeNoFollow(path.join(root, "hop", "child"), root), /resolves outside/);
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
    const ptyDead = path.join(tmpDir, "agent-hub-pty-999997-abc123");
    const ptyLive = path.join(tmpDir, `agent-hub-pty-${process.ppid}-abc123`);
    const ptyOld = path.join(tmpDir, "agent-hub-pty-abc123");
    for (const d of [ptyDead, ptyLive, ptyOld]) {
      fs.mkdirSync(d);
      fs.utimesSync(d, old, old);
    }
    const resume = file(path.join(hubHome, "resume-mcp", "sid.json"));
    const spill = file(path.join(hubHome, "messages", `${"a".repeat(32)}.txt`));
    const report = await runCleanup({ stateDir, tmpDir, hubHome });
    for (const p of [dead, resume, spill, ptyDead]) assert.ok(!fs.existsSync(p), p);
    // Review F9: a pty folder whose process still runs, and one of the old unnamed form, are never removed.
    for (const p of [live, young, other, ptyLive, ptyOld]) assert.ok(fs.existsSync(p), p);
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

// ---------------------------------------------------------------------------- review of PR #12

/** A worktree agent recorded as stopped, in a repo with `.gitignore` ignoring node_modules. */
async function stoppedTree(t, prefix, setup) {
  const dir = tmp(t, prefix);
  const repo = makeRepo(dir);
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "ignore");
  const stateDir = path.join(dir, "runs");
  const store = new AgentStore(path.join(stateDir, "agents.json"));
  const a = await worktreeAgent(stateDir, repo, store);
  await setup?.({ dir, repo, info: a.info });
  return { dir, repo, stateDir, store, ...a };
}

describe("review F1: a link in a worktree is never followed", () => {
  test("cleanup removes a tree whose ignored node_modules is a junction out of it; the target keeps its files", async (t) => {
    let outside;
    const s = await stoppedTree(t, "f1", ({ dir, info }) => {
      outside = path.join(dir, "OUTSIDE");
      fs.mkdirSync(path.join(outside, "pkg"), { recursive: true });
      fs.writeFileSync(path.join(outside, "SENTINEL.txt"), "keep");
      fs.writeFileSync(path.join(outside, "pkg", "index.js"), "keep");
      link(outside, path.join(info.path, "node_modules"));
    });
    assert.equal(git(s.info.path, "status", "--porcelain", "--untracked-files=all"), "", "the junction sits in an ignored folder, so git calls the tree clean");
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.deepEqual(report.removed.filter((i) => i.kind === "worktree").map((i) => i.agent_id), [s.id]);
    assert.ok(!fs.existsSync(s.info.path));
    assert.equal(fs.readFileSync(path.join(outside, "SENTINEL.txt"), "utf8"), "keep");
    assert.equal(fs.readFileSync(path.join(outside, "pkg", "index.js"), "utf8"), "keep");
  });

  test("agent_stop's release does the same", async (t) => {
    let outside;
    const s = await stoppedTree(t, "f1stop", ({ dir, info }) => {
      outside = path.join(dir, "OUT2");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "S.txt"), "keep");
      fs.mkdirSync(path.join(info.path, "node_modules", ".cache"), { recursive: true });
      link(outside, path.join(info.path, "node_modules", ".cache", "deep"));
    });
    const out = await releaseWorktree(s.info);
    assert.equal(out.removed, true, JSON.stringify(out));
    assert.equal(fs.readFileSync(path.join(outside, "S.txt"), "utf8"), "keep");
  });
});

describe("review F2: commits off the recorded branch keep the tree", () => {
  test("a commit on the branch, then HEAD detached at the base: kept, branch and commit intact", async (t) => {
    const s = await stoppedTree(t, "f2", ({ info }) => {
      fs.writeFileSync(path.join(info.path, "a.txt"), "work\n");
      git(info.path, "commit", "-q", "-am", "agent work");
      git(info.path, "checkout", "-q", "--detach", info.base);
    });
    const tip = git(s.repo, "rev-parse", s.info.branch);
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.match(report.kept.find((i) => i.agent_id === s.id).reason, /not on any remote/);
    assert.ok(fs.existsSync(s.info.path));
    assert.equal(git(s.repo, "rev-parse", s.info.branch), tip);
  });

  test("a commit made on a detached HEAD, then HEAD moved back to the empty branch: kept (the commit is only in the reflog)", async (t) => {
    const s = await stoppedTree(t, "f2b", ({ info }) => {
      git(info.path, "checkout", "-q", "--detach");
      fs.writeFileSync(path.join(info.path, "a.txt"), "detached work\n");
      git(info.path, "commit", "-q", "-am", "detached");
      git(info.path, "checkout", "-q", info.branch);
    });
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.match(report.kept.find((i) => i.agent_id === s.id).reason, /not on any remote/);
  });

  test("a branch the agent made and committed on: kept; agent_stop never force-deletes a branch with commits", async (t) => {
    const s = await stoppedTree(t, "f2c", ({ info }) => {
      git(info.path, "checkout", "-q", "-b", "feature/x");
      fs.writeFileSync(path.join(info.path, "a.txt"), "x\n");
      git(info.path, "commit", "-q", "-am", "x");
      git(info.path, "checkout", "-q", info.branch);
    });
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.match(report.kept.find((i) => i.agent_id === s.id).reason, /not on any remote/);
    const out = await releaseWorktree(s.info);
    assert.equal(out.removed, false);
    assert.ok(branchExists(s.repo, "feature/x"));
  });

  test("pushed commits on the branch with HEAD detached: the folder goes, the branch stays", async (t) => {
    const s = await stoppedTree(t, "f2d", ({ dir, repo, info }) => {
      const remote = path.join(dir, "remote.git");
      execFileSync("git", ["init", "-q", "--bare", remote], { windowsHide: true });
      git(repo, "remote", "add", "origin", remote);
      fs.writeFileSync(path.join(info.path, "a.txt"), "pushed\n");
      git(info.path, "commit", "-q", "-am", "pushed");
      git(info.path, "push", "-q", "origin", info.branch);
      git(info.path, "checkout", "-q", "--detach", info.base);
    });
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.deepEqual(report.removed.filter((i) => i.kind === "worktree").map((i) => i.agent_id), [s.id]);
    assert.ok(branchExists(s.repo, s.info.branch), "a branch with commits is never deleted");
  });
});

describe("review F5: hidden untracked files", () => {
  test("status.showUntrackedFiles=no does not hide an untracked file: kept", async (t) => {
    const s = await stoppedTree(t, "f5", ({ repo, info }) => {
      git(repo, "config", "status.showUntrackedFiles", "no");
      fs.mkdirSync(path.join(info.path, "docs"));
      fs.writeFileSync(path.join(info.path, "docs", "untracked-notes.md"), "notes\n");
    });
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.match(report.kept.find((i) => i.agent_id === s.id).reason, /uncommitted changes/);
    assert.ok(fs.existsSync(path.join(s.info.path, "docs", "untracked-notes.md")));
  });
});

describe("review F6: cleanup and a resume never act on the same tree at once", () => {
  test("a tree a hub holds is kept even when its record says stopped", async (t) => {
    const s = await stoppedTree(t, "f6");
    const release = await holdWorktree(s.info);
    t.after(release);
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.match(report.kept.find((i) => i.agent_id === s.id).reason, /a hub runs an agent in it/);
    assert.ok(fs.existsSync(s.info.path));
  });

  test("a hub that wants the tree waits while a cleanup pass holds it", async (t) => {
    const s = await stoppedTree(t, "f6b");
    const lock = await tryWorktreeLock(s.info, "cleanup");
    assert.ok("release" in lock);
    let got = false;
    const waiting = holdWorktree(s.info).then((r) => ((got = true), r));
    await sleep(500);
    assert.equal(got, false, "the hub waits");
    lock.release();
    const release = await waiting;
    assert.equal(got, true);
    release();
  });

  test("a resume through the registry holds the tree while its agent runs, and lets go at agent_stop", async (t) => {
    const dir = tmp(t, "f6reg");
    const repo = makeRepo(dir);
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "iso", cwd: repo, isolation: "worktree" });
    fs.writeFileSync(path.join(run.worktree.path, "wip.txt"), "wip\n");
    const held = await tryWorktreeLock(run.worktree, "cleanup");
    assert.ok(!("release" in held) && held.heldBy.kind === "hub");
    await reg.remove(run.id);
    const free = await tryWorktreeLock(run.worktree, "cleanup");
    assert.ok("release" in free, "released at agent_stop");
    free.release();
  });
});

describe("review F3 and F4: background work and a sub-orchestrator's children keep an agent", () => {
  test("a background task still running keeps the agent (task reports on)", async (t) => {
    const dir = tmp(t, "f3task");
    const was = process.env.AGENT_HUB_COMMS;
    process.env.AGENT_HUB_COMMS = "1";
    const reg = new AgentRegistry(hubConfig(dir));
    let run;
    try {
      run = await reg.spawn({ name: "bg" });
    } finally {
      if (was === undefined) delete process.env.AGENT_HUB_COMMS;
      else process.env.AGENT_HUB_COMMS = was;
    }
    t.after(() => reg.shutdown());
    await ask(run, "BGTASK:120000:long build");
    const report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /background task\(s\) it started are still running/);
  });

  test("background work started with task reports off keeps the agent: the hub cannot see its end", async (t) => {
    const dir = tmp(t, "f3off");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "bgoff" });
    await ask(run, "x");
    run["handleSessionUpdate"]({ sessionId: run.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "b1", title: "Bash", kind: "execute", rawInput: { command: "npm test", run_in_background: true } } });
    const report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /has not reported as a task/);
    // Once the adapter reports the task, its own tracking takes over: kept while it runs, reapable after it stops.
    run["onAsyncTask"]({ kind: "spawned", id: "task-1", description: "npm test" });
    let again = await reapNow(reg, later());
    assert.match(again.kept[0].reason, /1 background task\(s\) it started are still running/);
    run["onAsyncTask"]({ kind: "state", id: "task-1", state: "completed" });
    again = await reapNow(reg, later());
    assert.deepEqual(again.reaped.map((e) => e.name), ["bgoff"]);
  });

  test("a shell left running under the adapter keeps it; one from its start, or a non-shell, does not", async (t) => {
    const dir = tmp(t, "f3proc");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "proc" });
    await ask(run, "x");
    const table = await listProcesses();
    assert.ok(table);
    await run.recordProcessBaseline(table);
    assert.deepEqual(run.backgroundProcesses(table), []);
    const fake = new Map(table);
    fake.set(900001, { pid: 900001, ppid: run.adapterPid, identity: "x1", startedAt: null, command: "\"C:\\Program Files\\Git\\bin\\bash.exe\" -c \"npm run build\"" });
    fake.set(900002, { pid: 900002, ppid: 900001, identity: "x2", startedAt: null, command: "node build.js" });
    assert.deepEqual(run.backgroundProcesses(fake).map((x) => x.split(" ")[0]).sort(), ["900001", "900002"]);
    const quiet = new Map(table);
    quiet.set(900003, { pid: 900003, ppid: run.adapterPid, identity: "x3", startedAt: null, command: "node mcp-server.js" });
    assert.deepEqual(run.backgroundProcesses(quiet), []);
    await run.recordProcessBaseline(fake);
    assert.deepEqual(run.backgroundProcesses(fake), [], "a shell already there at start is not work");
  });

  test("an agent whose process tree was never recorded is kept: the hub cannot tell", async (t) => {
    const dir = tmp(t, "f3nobase");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "nobase" });
    await ask(run, "x");
    // The spawn records it in the background; wait for that, then take it away.
    for (const end = Date.now() + 60_000; !run["processBaseline"] && Date.now() < end; ) await sleep(50);
    run["processBaseline"] = null;
    const report = await reg.reapIdle(later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /not been recorded yet/);
  });

  test("a sub-orchestrator with a live agent in its child hub is kept; without one it is reaped", async (t) => {
    const dir = tmp(t, "f4");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "lead" });
    await ask(run, "x");
    run.orchestration = true;
    const adapters = path.join(dir, "runs", "nested", run.id, "adapters");
    fs.mkdirSync(adapters, { recursive: true });
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => child.kill());
    fs.writeFileSync(path.join(adapters, `worker.${child.pid}.json`), "{}");
    let report = await reapNow(reg, later());
    assert.deepEqual(report.reaped, []);
    assert.match(report.kept[0].reason, /sub-orchestrator with 1 live agent/);
    child.kill();
    await gone(child.pid);
    report = await reapNow(reg, later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["lead"]);
  });
});

describe("review F9 and F10", () => {
  test("a cleanup of a state dir of its own never touches the real hub home", () => {
    const was = process.env.AGENT_HUB_HOME;
    delete process.env.AGENT_HUB_HOME;
    try {
      assert.equal(hubHomeFor(path.join(os.tmpdir(), "sandbox", "runs")), undefined);
      assert.equal(hubHomeFor(path.join(os.homedir(), ".agent-hub", "runs")), path.join(os.homedir(), ".agent-hub"));
      process.env.AGENT_HUB_HOME = path.join(os.tmpdir(), "own-home");
      assert.equal(hubHomeFor(path.join(os.tmpdir(), "sandbox", "runs")), path.join(os.tmpdir(), "own-home"));
    } finally {
      if (was === undefined) delete process.env.AGENT_HUB_HOME;
      else process.env.AGENT_HUB_HOME = was;
    }
  });

  test("after a hub restart, the inbox still resumes an agent an earlier process reaped", async (t) => {
    const dir = tmp(t, "f10");
    const reg = new AgentRegistry(hubConfig(dir));
    const run = await reg.spawn({ name: "earlier" });
    await ask(run, "remember gamma");
    assert.deepEqual((await reapNow(reg, later())).reaped.map((e) => e.name), ["earlier"]);
    await reg.shutdown();
    const reg2 = new AgentRegistry(hubConfig(dir));
    t.after(() => reg2.shutdown());
    const back = await reg2.heldOrRevive(run.id);
    assert.equal(back?.id, run.id);
    const turn = await ask(back, "and delta");
    assert.match(turn.text, /remember gamma \| and delta/);
  });
});

// ---------------------------------------------------------------------------- review of PR #12, round 2

describe("review R2-1: a removal never touches another worktree's registration", () => {
  /** A second worktree of the same repo, made by hand, with a staged change and a commit on a detached HEAD. */
  function offlineSibling(dir, repo) {
    const other = path.join(dir, "elsewhere-wt");
    git(repo, "worktree", "add", "-q", "--detach", other);
    fs.writeFileSync(path.join(other, "a.txt"), "detached work\n");
    git(other, "commit", "-q", "-am", "detached work");
    const commit = git(other, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(other, "staged.txt"), "staged\n");
    git(other, "add", "staged.txt");
    // The drive it lives on is unplugged.
    const away = `${other}-unplugged`;
    fs.renameSync(other, away);
    return { other, away, commit };
  }

  function stillIntact(sib) {
    fs.renameSync(sib.away, sib.other);
    assert.equal(git(sib.other, "rev-parse", "HEAD"), sib.commit, "HEAD kept");
    assert.equal(git(sib.other, "diff", "--cached", "--name-only"), "staged.txt", "index kept");
    assert.match(git(sib.other, "reflog", "--format=%H"), new RegExp(sib.commit), "reflog kept");
  }

  test("a cleanup pass that removes a tree leaves an offline sibling's index, HEAD and reflog", async (t) => {
    const s = await stoppedTree(t, "r21");
    const sib = offlineSibling(s.dir, s.repo);
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.deepEqual(report.removed.filter((i) => i.kind === "worktree").map((i) => i.agent_id), [s.id]);
    assert.ok(!fs.existsSync(s.info.path));
    assert.doesNotMatch(git(s.repo, "worktree", "list", "--porcelain"), new RegExp(path.basename(s.info.path)), "its own registration is gone");
    stillIntact(sib);
  });

  test("agent_stop's release and a resume of a removed tree leave it too", async (t) => {
    const s = await stoppedTree(t, "r21b");
    const sib = offlineSibling(s.dir, s.repo);
    assert.equal((await releaseWorktree(s.info)).removed, true);
    await ensureWorktree(s.info);
    assert.ok(fs.existsSync(s.info.path));
    stillIntact(sib);
  });
});

describe("review R2-2 to R2-4", () => {
  test("R2-2: a stopped agent whose tree and empty branch were removed is resumable: both are made again from its base", async (t) => {
    const dir = tmp(t, "r22");
    const repo = makeRepo(dir);
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "comeback", cwd: repo, isolation: "worktree" });
    await ask(run, "remember epsilon");
    const info = run.worktree;
    // agent_stop removes a clean tree and its empty branch, by the same release the cleanup uses.
    assert.equal((await reg.remove(run.id)).worktree.removed, true);
    assert.ok(!fs.existsSync(info.path) && !branchExists(repo, info.branch));
    const back = await reg.resume(reg.store.find(run.id, { includeStopped: true }));
    assert.equal(back.worktree.path, info.path);
    assert.ok(fs.existsSync(info.path));
    assert.equal(git(info.path, "rev-parse", "HEAD"), info.base);
    assert.equal(git(info.path, "rev-parse", "--abbrev-ref", "HEAD"), info.branch);
    assert.match((await ask(back, "and zeta")).text, /remember epsilon \| and zeta/, "its history came back too");
  });

  test("R2-3: a git repository inside an ignored folder keeps the tree", async (t) => {
    const s = await stoppedTree(t, "r23", ({ info }) => {
      const lib = path.join(info.path, "node_modules", "lib");
      fs.mkdirSync(lib, { recursive: true });
      git(lib, "init", "-q");
      git(lib, "config", "user.email", "t@example.invalid");
      git(lib, "config", "user.name", "t");
      git(lib, "config", "commit.gpgsign", "false");
      fs.writeFileSync(path.join(lib, "x.txt"), "x");
      git(lib, "add", ".");
      git(lib, "commit", "-q", "-m", "nested");
    });
    const report = await runCleanup({ stateDir: s.stateDir });
    assert.match(report.kept.find((i) => i.agent_id === s.id).reason, /git repository in an ignored folder \(node_modules[\\/]lib\)/);
    assert.ok(fs.existsSync(path.join(s.info.path, "node_modules", "lib", ".git")));
    const out = await releaseWorktree(s.info);
    assert.equal(out.removed, false);
  });

  test("R2-4: a lock whose pid now belongs to another process does not stall a resume; a real holder still does", async (t) => {
    const s = await stoppedTree(t, "r24");
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => other.kill());
    await sleep(300);
    const lockPath = `${path.resolve(s.info.path)}.lock`;
    // The holder died and its pid went to an unrelated process: same pid, another start time.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: other.pid, identity: "1999-01-01T00:00:00.0000000Z", kind: "cleanup", at: new Date().toISOString(), nonce: "dead" }));
    const started = Date.now();
    const release = await holdWorktree(s.info, 20_000);
    assert.ok(Date.now() - started < 15_000, "taken over, not waited out");
    release();
    // The same pid with its true start time is a live holder: waited for.
    const real = await processIdentity(other.pid);
    assert.ok(real, "start time readable");
    fs.writeFileSync(lockPath, JSON.stringify({ pid: other.pid, identity: real, kind: "cleanup", at: new Date().toISOString(), nonce: "live" }));
    await assert.rejects(holdWorktree(s.info, 1_500), /being cleaned up/);
    fs.rmSync(lockPath, { force: true });
  });
});

describe("review round 2, live finding: a resume after a restore", () => {
  test("a resume reads the record as it is on disk, and never checks its branch out a second time", async (t) => {
    const dir = tmp(t, "restore");
    const repo = makeRepo(dir);
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "moved", cwd: repo, isolation: "worktree" });
    fs.writeFileSync(path.join(run.worktree.path, "wip.txt"), "wip\n");
    await reg.remove(run.id);
    // Another process moves the tree and records the new place (as migrate-runs --restore does).
    const moved = `${run.worktree.path}-moved`;
    git(repo, "worktree", "move", run.worktree.path, moved);
    const file = path.join(dir, "runs", "agents.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const rec = data.agents.find((a) => a.agent_id === run.id);
    rec.worktree.path = moved;
    rec.cwd = moved;
    fs.writeFileSync(file, JSON.stringify(data));
    const back = await reg.resume(reg.store.find(run.id, { includeStopped: true }));
    assert.equal(back.worktree.path, moved, "the moved tree, not the old path");
    assert.ok(!fs.existsSync(run.worktree.path), "no second checkout at the old path");
    await reg.remove(run.id);

    // A record still naming the old path, while the branch is checked out elsewhere: refused, nothing checked out.
    const stale = { ...rec.worktree, path: run.worktree.path };
    await assert.rejects(ensureWorktree(stale), /is checked out at/);
    assert.ok(!fs.existsSync(run.worktree.path));
    assert.ok(fs.existsSync(path.join(moved, "wip.txt")));
  });
});

describe("review round 3, N3-1: an ownership record never outlives its release", () => {
  test("a record released while its start identity was being read is not written back", async (t) => {
    const dir = tmp(t, "n31");
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
    t.after(() => child.kill());
    const owners = new AdapterOwners(dir);
    const file = path.join(dir, "adapters", `gone.${child.pid}.json`);
    owners.record("gone", child.pid, "node -e sleep");
    assert.ok(fs.existsSync(file), "written at once");
    // The adapter exits and is released while the process table is still being read.
    owners.release("gone", child.pid);
    await owners.settled();
    assert.ok(!fs.existsSync(file), "not brought back by the identity completion");
    // Control: a record that is not released gets its identity.
    const kept = path.join(dir, "adapters", `kept.${child.pid}.json`);
    owners.record("kept", child.pid, "node -e sleep");
    await owners.settled();
    assert.ok(fs.existsSync(kept));
    assert.notEqual(JSON.parse(fs.readFileSync(kept, "utf8")).adapter_identity, null);
  });
});

describe("after merging PR #11: its turn states keep an agent", () => {
  test("a tool call of the last turn that never reported finished keeps it; queued sends keep it", async (t) => {
    const dir = tmp(t, "pr11");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "agyish" });
    await ask(run, "x");
    run.turns.at(-1).toolCalls.push({ id: "call-9", title: "ping -n 40", kind: "execute", status: "in_progress" });
    let report = await reapNow(reg, later());
    assert.match(report.kept[0].reason, /never reported finished \(ping -n 40\)/);
    run.turns.at(-1).toolCalls.at(-1).status = "completed";
    run["sendQueue"].push({ id: "q1" });
    report = await reapNow(reg, later());
    assert.match(report.kept[0].reason, /1 send\(s\) are queued for it/);
    run["sendQueue"].length = 0;
    report = await reapNow(reg, later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["agyish"]);
  });
});

describe("review round 4: the keep rules never keep an idle agent forever", () => {
  for (const [vendor, closing] of [
    // codex-acp closes a background terminal's exec call with its output when the command ends.
    ["Codex", { sessionUpdate: "tool_call_update", toolCallId: "exec-7", status: "completed", rawOutput: { exit_code: 0, stdout: "done" } }],
    // agy reports the end of a command it left running as a failed or completed update with content.
    ["agy", { sessionUpdate: "tool_call_update", toolCallId: "exec-7", status: "failed", content: [{ type: "content", content: { type: "text", text: "exit 1" } }] }],
  ]) {
    test(`M1 (${vendor} shape): a tool call that finishes after its turn ended no longer keeps the agent`, async (t) => {
      const dir = tmp(t, `m1${vendor}`);
      const reg = new AgentRegistry(hubConfig(dir));
      t.after(() => reg.shutdown());
      const run = await reg.spawn({ name: `bg-${vendor}` });
      await ask(run, "x");
      run.turns.at(-1).toolCalls.push({ id: "exec-7", title: "npm run build", kind: "execute", status: "in_progress" });
      let report = await reapNow(reg, later());
      assert.match(report.kept[0].reason, /never reported finished \(npm run build\)/);
      // The update arrives with no turn in flight.
      run["handleSessionUpdate"]({ sessionId: run.sessionId, update: closing });
      assert.equal(run.turns.at(-1).toolCalls.at(-1).status, closing.status, "applied to the last turn");
      report = await reapNow(reg, later());
      assert.deepEqual(report.reaped.map((e) => e.name), [`bg-${vendor}`]);
    });
  }

  test("M2: a rate_limited agent is reaped after the idle period, and kept only while a retry is scheduled", async (t) => {
    const dir = tmp(t, "m2rl");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const run = await reg.spawn({ name: "limited" });
    await ask(run, "x");
    run.state = "rate_limited";
    run["cancelRateLimitRetry"] = () => undefined;
    let report = await reapNow(reg, later());
    assert.match(report.kept[0].reason, /a retry after its rate limit is scheduled/);
    run["cancelRateLimitRetry"] = null;
    report = await reapNow(reg, later());
    assert.deepEqual(report.reaped.map((e) => e.name), ["limited"]);
    assert.ok(reg.store.find("limited").reaped_at, "resumable from its record");
  });

  test("M2: a failed agent is reaped, with its adapter alive or already gone", async (t) => {
    const dir = tmp(t, "m2f");
    const reg = new AgentRegistry(hubConfig(dir));
    t.after(() => reg.shutdown());
    const alive = await reg.spawn({ name: "failedlive" });
    await ask(alive, "x");
    alive.state = "failed";
    const dead = await reg.spawn({ name: "faileddead" });
    await ask(dead, "y");
    process.kill(dead.adapterPid);
    for (const end = Date.now() + 20_000; !dead.exited && Date.now() < end; ) await sleep(50);
    assert.equal(dead.state, "failed", "its adapter died, so the run failed");
    const report = await reapNow(reg, later());
    assert.deepEqual(report.reaped.map((e) => e.name).sort(), ["faileddead", "failedlive"]);
    assert.deepEqual(report.kept, []);
    // Resumable from the record.
    const back = await reg.resolve("faileddead");
    assert.equal(back.state, "idle");
  });
});
