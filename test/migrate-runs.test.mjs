import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { firstLinkIn, migrateRuns, restoreWorktree } from "../scripts/migrate-runs.mjs";
import { spawn } from "node:child_process";

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
}

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

test("migrateRuns protects live adapters, never deletes a worktree (archives clean and dirty alike), and archives old runs", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const repo = path.join(tmp, "repo");
  const base = initRepo(repo);

  const stateDir = path.join(tmp, "runs");
  const archiveDir = path.join(tmp, "archive");
  const wtRoot = path.join(stateDir, "worktrees");
  fs.mkdirSync(wtRoot, { recursive: true });
  fs.mkdirSync(path.join(stateDir, "adapters"), { recursive: true });

  // 1. Clean old worktree (>30d, 0 commits, clean) -> archived, never deleted: deleting is the daemon cleanup's job
  const cleanWt = path.join(wtRoot, "aaaa1111");
  git(repo, ["worktree", "add", "-b", "agent-hub/clean-aaaa1111", cleanWt, base]);

  // 2. Dirty old worktree (>30d, untracked file) -> should be moved to archiveDir & agents.json updated
  const dirtyWt = path.join(wtRoot, "bbbb2222");
  git(repo, ["worktree", "add", "-b", "agent-hub/dirty-bbbb2222", dirtyWt, base]);
  fs.writeFileSync(path.join(dirtyWt, "notes.txt"), "keep me\n");

  // 3. Live worktree (referenced by live PID in adapters/) -> must be skipped
  const liveWt = path.join(wtRoot, "cccc3333");
  git(repo, ["worktree", "add", "-b", "agent-hub/live-cccc3333", liveWt, base]);

  const cleanId = "11111111-1111-4111-8111-111111111111";
  const dirtyId = "22222222-2222-4222-8222-222222222222";
  const liveId = "33333333-3333-4333-8333-333333333333";

  // Write live adapter ownership for liveId with our own live PID
  fs.writeFileSync(
    path.join(stateDir, "adapters", `${liveId}.${process.pid}.json`),
    JSON.stringify({ agent_id: liveId, hub_pid: process.pid, adapter_pid: process.pid }),
  );

  // Create UUID run dirs for all 3
  for (const id of [cleanId, dirtyId, liveId]) {
    const d = path.join(stateDir, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "latest.json"), JSON.stringify({ agent_id: id, text: "done" }));
  }

  // Create an old scratch dir
  const scratchDir = path.join(stateDir, "w115-e2e-test");
  fs.mkdirSync(scratchDir, { recursive: true });
  fs.writeFileSync(path.join(scratchDir, "dump.txt"), "scratch");

  const oldDate = new Date(Date.now() - 45 * 86_400_000);
  for (const p of [cleanWt, dirtyWt, liveWt, path.join(stateDir, cleanId), path.join(stateDir, dirtyId), scratchDir]) {
    fs.utimesSync(p, oldDate, oldDate);
  }

  fs.writeFileSync(
    path.join(stateDir, "agents.json"),
    JSON.stringify({
      agents: [
        {
          agent_id: cleanId,
          name: "clean",
          provider: "codex",
          session_id: "s1",
          cwd: cleanWt,
          permission_mode: "auto",
          worktree: { path: cleanWt, branch: "agent-hub/clean-aaaa1111", base, repo },
          created_at: oldDate.toISOString(),
          updated_at: oldDate.toISOString(),
        },
        {
          agent_id: dirtyId,
          name: "dirty",
          provider: "codex",
          session_id: "s2",
          cwd: dirtyWt,
          permission_mode: "auto",
          worktree: { path: dirtyWt, branch: "agent-hub/dirty-bbbb2222", base, repo },
          created_at: oldDate.toISOString(),
          updated_at: oldDate.toISOString(),
        },
        {
          agent_id: liveId,
          name: "live",
          provider: "codex",
          session_id: "s3",
          cwd: liveWt,
          permission_mode: "auto",
          worktree: { path: liveWt, branch: "agent-hub/live-cccc3333", base, repo },
          created_at: oldDate.toISOString(),
          updated_at: oldDate.toISOString(),
        },
      ],
    }),
  );

  // Dry run first: mutates nothing
  const dry = migrateRuns({ stateDir, archiveDir, apply: false, pruneCleanWorktrees: true });
  assert.equal(dry.worktrees.pruned.length, 0);
  assert.equal(dry.worktrees.moved.length, 2);
  assert.match(dry.note, /retired/);
  assert.equal(dry.worktrees.skipped.length, 1);
  assert.equal(dry.scratch.moved.length, 1);
  assert.equal(dry.runs.archived.length, 2);
  assert.ok(fs.existsSync(cleanWt), "dry-run must not delete clean worktree");
  assert.ok(fs.existsSync(dirtyWt), "dry-run must not move dirty worktree");

  // Apply
  const res = migrateRuns({ stateDir, archiveDir, apply: true, pruneCleanWorktrees: true });
  assert.equal(res.worktrees.errors.length, 0, JSON.stringify(res.worktrees.errors));
  assert.equal(res.worktrees.pruned.length, 0);
  assert.equal(res.worktrees.moved.length, 2);
  assert.equal(res.worktrees.skipped.length, 1);
  assert.equal(res.scratch.moved.length, 1);
  assert.equal(res.runs.archived.length, 2);
  assert.equal(res.agentsJsonUpdated, true);

  // Verify on disk
  assert.ok(!fs.existsSync(cleanWt), "clean old worktree moved to the archive");
  assert.ok(fs.existsSync(path.join(archiveDir, "worktrees", "aaaa1111", "README.md")) || fs.existsSync(path.join(archiveDir, "worktrees", "aaaa1111")), "and kept there");
  assert.ok(!fs.existsSync(dirtyWt), "dirty old worktree moved out of C:");
  const movedDirty = path.join(archiveDir, "worktrees", "bbbb2222");
  assert.ok(fs.existsSync(path.join(movedDirty, "notes.txt")), "dirty file preserved in archive");
  assert.ok(fs.existsSync(liveWt), "live worktree untouched");
  assert.ok(fs.existsSync(path.join(stateDir, liveId, "latest.json")), "live run untouched");
  assert.ok(fs.existsSync(path.join(archiveDir, "scratch", "w115-e2e-test", "dump.txt")));

  // Verify agents.json updated atomically
  const updatedAgents = JSON.parse(fs.readFileSync(path.join(stateDir, "agents.json"), "utf8")).agents;
  const dirtyRec = updatedAgents.find((a) => a.agent_id === dirtyId);
  assert.equal(dirtyRec.worktree.path, movedDirty);
  assert.equal(dirtyRec.cwd, movedDirty);
  assert.ok(dirtyRec.archived_dir && fs.existsSync(path.join(dirtyRec.archived_dir, "latest.json")));

  // Verify moved git worktree is still valid git
  assert.match(git(movedDirty, ["status", "--porcelain"]), /notes\.txt/);
  // An archived tree is locked, so its registration survives while the archive drive is away (review round 2, R2-1).
  const listing = git(repo, ["worktree", "list", "--porcelain"]);
  const block = listing.split(/\n\n/).find((b) => b.includes("bbbb2222"));
  assert.match(block, /locked archived by agent-hub migrate-runs/);

  // --restore unlocks it and brings it back where the hub expects it.
  const back = await restoreWorktree({ stateDir, agentId: dirtyId, apply: true });
  assert.equal(back.restored, true);
  const home = path.join(stateDir, "worktrees", "bbbb2222");
  assert.ok(fs.existsSync(path.join(home, "notes.txt")));
  assert.doesNotMatch(git(repo, ["worktree", "list", "--porcelain"]).split(/\n\n/).find((b) => b.includes("bbbb2222")), /locked/);
  const restored = JSON.parse(fs.readFileSync(path.join(stateDir, "agents.json"), "utf8")).agents.find((a) => a.agent_id === dirtyId);
  assert.equal(restored.worktree.path, home);
});

test("a reaped agent is resumable: migrateRuns leaves its worktree and turn files where they are", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-reaped-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(tmp, "repo");
  const base = initRepo(repo);
  const stateDir = path.join(tmp, "runs");
  const wt = path.join(stateDir, "worktrees", "dddd4444");
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, ["worktree", "add", "-b", "agent-hub/reaped-dddd4444", wt, base]);
  const id = "44444444-4444-4444-8444-444444444444";
  fs.mkdirSync(path.join(stateDir, id));
  fs.writeFileSync(path.join(stateDir, id, "latest.json"), "{}");
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  fs.writeFileSync(path.join(stateDir, "agents.json"), JSON.stringify({ agents: [{ agent_id: id, provider: "fake", session_id: "s", cwd: wt, permission_mode: "auto", worktree: { path: wt, branch: "agent-hub/reaped-dddd4444", base, repo }, created_at: old, updated_at: old, reaped_at: old, reap_reason: "idle" }] }));
  const t0 = new Date(Date.now() - 40 * 86_400_000);
  fs.utimesSync(wt, t0, t0);
  fs.utimesSync(path.join(stateDir, id), t0, t0);
  const res = migrateRuns({ stateDir, archiveDir: path.join(tmp, "archive"), apply: true, pruneCleanWorktrees: true });
  assert.ok(res.liveProtectedAgents.includes(id));
  assert.ok(fs.existsSync(wt), "worktree kept");
  assert.ok(fs.existsSync(path.join(stateDir, id, "latest.json")), "turn files kept");
  const rec = JSON.parse(fs.readFileSync(path.join(stateDir, "agents.json"), "utf8")).agents[0];
  assert.equal(rec.stopped_at, undefined, "never marked stopped");
  assert.equal(rec.worktree.path, wt);
});

test("a tree holding a junction or symlink is found before any cross-volume copy", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-link-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const outside = path.join(tmp, "outside");
  fs.mkdirSync(outside);
  const tree = path.join(tmp, "tree", "node_modules");
  fs.mkdirSync(path.dirname(tree), { recursive: true });
  fs.symlinkSync(outside, tree, process.platform === "win32" ? "junction" : "dir");
  assert.equal(firstLinkIn(path.join(tmp, "tree")), tree);
  try {
    fs.unlinkSync(tree);
  } catch {
    fs.rmdirSync(tree);
  }
  assert.equal(firstLinkIn(path.join(tmp, "tree")), null);
});

test("--restore refuses while anything may be using the archived tree, on every OS, and moves nothing (round 3, N3-2)", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-restore-"));
  const repo = path.join(tmp, "repo");
  const base = initRepo(repo);
  const stateDir = path.join(tmp, "runs");
  const archiveDir = path.join(tmp, "archive");
  const wt = path.join(stateDir, "worktrees", "eeee5555");
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, ["worktree", "add", "-b", "agent-hub/busy-eeee5555", wt, base]);
  fs.writeFileSync(path.join(wt, "work.txt"), "work\n");
  const id = "55555555-5555-4555-8555-555555555555";
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  fs.writeFileSync(path.join(stateDir, "agents.json"), JSON.stringify({ agents: [{ agent_id: id, name: "busy", provider: "fake", session_id: "s5", cwd: wt, permission_mode: "auto", worktree: { path: wt, branch: "agent-hub/busy-eeee5555", base, repo }, created_at: old, updated_at: old, stopped_at: old }] }));
  migrateRuns({ stateDir, archiveDir, apply: true, onlyAgent: id });
  const archived = path.join(archiveDir, "worktrees", "eeee5555");
  assert.ok(fs.existsSync(path.join(archived, "work.txt")), "archived");
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => {
    live.kill();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const sessionsDb = path.join(tmp, "sessions.db");
  const refused = async (sign) => {
    await assert.rejects(restoreWorktree({ stateDir, agentId: id, apply: true, sessionsDb }), (e) => {
      assert.match(e.message, /^not restored: agent busy may be using/);
      assert.match(e.message, sign);
      assert.match(e.message, /Nothing was moved\.$/);
      return true;
    });
    assert.ok(fs.existsSync(path.join(archived, "work.txt")), "still in the archive");
    assert.ok(!fs.existsSync(path.join(stateDir, "worktrees", "eeee5555")), "nothing at the destination");
    const rec = JSON.parse(fs.readFileSync(path.join(stateDir, "agents.json"), "utf8")).agents[0];
    assert.equal(rec.worktree.path, archived, "record unchanged");
  };

  // 1. A live adapter of the agent.
  fs.mkdirSync(path.join(stateDir, "adapters"), { recursive: true });
  const adapterRec = path.join(stateDir, "adapters", `${id}.${live.pid}.json`);
  fs.writeFileSync(adapterRec, JSON.stringify({ agent_id: id, adapter_pid: live.pid, hub_pid: 999999 }));
  await refused(/an adapter of it, or the hub that started one, is still running/);
  fs.rmSync(adapterRec);
  // 2. A hub holding the tree's lock.
  fs.writeFileSync(`${archived}.lock`, JSON.stringify({ pid: live.pid, kind: "hub" }));
  await refused(new RegExp(`process ${live.pid} holds the tree's lock \\(hub\\)`));
  fs.rmSync(`${archived}.lock`);
  // 3. A turn recorded as running.
  fs.mkdirSync(path.join(stateDir, "claims"), { recursive: true });
  const claim = path.join(stateDir, "claims", "abc.claim");
  fs.writeFileSync(claim, JSON.stringify({ claim_id: "c1", session_id: "s5", agent_id: id, turn_index: 3, status: "in_flight", pid: 999999 }));
  await refused(/turn 3 is recorded as running \(claim c1/);
  fs.rmSync(claim);
  // 4. The session daemon: running, then idle under a hub that still runs.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(sessionsDb);
  db.exec("CREATE TABLE sessions (session_id TEXT PRIMARY KEY, agent_id TEXT, status TEXT, hub_pid INTEGER)");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run(id, id, "running", null);
  await refused(/the session daemon has it running/);
  db.prepare("UPDATE sessions SET status = 'idle', hub_pid = ? WHERE session_id = ?").run(live.pid, id);
  await refused(new RegExp(`lists it idle under hub pid ${live.pid}, which is still running`));
  db.prepare("UPDATE sessions SET status = 'stopped' WHERE session_id = ?").run(id);
  db.close();

  // Nothing in use any more: restored.
  const back = await restoreWorktree({ stateDir, agentId: id, apply: true, sessionsDb });
  assert.equal(back.restored, true);
  assert.ok(fs.existsSync(path.join(stateDir, "worktrees", "eeee5555", "work.txt")));
});

test("--restore holds the tree's lock while it moves, so a hub resuming the agent waits (round 4, L1)", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-lock-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const repo = path.join(tmp, "repo");
  const base = initRepo(repo);
  const stateDir = path.join(tmp, "runs");
  const wt = path.join(stateDir, "worktrees", "ffff6666");
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, ["worktree", "add", "-b", "agent-hub/lock-ffff6666", wt, base]);
  fs.writeFileSync(path.join(wt, "work.txt"), "work\n");
  const id = "66666666-6666-4666-8666-666666666666";
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  fs.writeFileSync(path.join(stateDir, "agents.json"), JSON.stringify({ agents: [{ agent_id: id, name: "locky", provider: "fake", session_id: "s6", cwd: wt, permission_mode: "auto", worktree: { path: wt, branch: "agent-hub/lock-ffff6666", base, repo }, created_at: old, updated_at: old, stopped_at: old }] }));
  migrateRuns({ stateDir, archiveDir: path.join(tmp, "archive"), apply: true, onlyAgent: id });
  const archived = path.join(tmp, "archive", "worktrees", "ffff6666");
  const { holdWorktree, tryWorktreeLock } = await import("../dist/worktree.js");
  let seen = null;
  let hubWaited = null;
  const back = await restoreWorktree({
    stateDir,
    agentId: id,
    apply: true,
    sessionsDb: path.join(tmp, "none.db"),
    beforeMove: async () => {
      // What a hub resuming the agent right now would find.
      seen = await tryWorktreeLock({ path: archived }, "hub");
      hubWaited = await holdWorktree({ path: archived }, 1_000).then(
        (release) => (release(), "took it"),
        (e) => e.message,
      );
    },
  });
  assert.ok(seen && !("release" in seen), "the lock was held during the move");
  assert.equal(seen.heldBy.kind, "cleanup");
  assert.equal(seen.heldBy.pid, process.pid);
  assert.match(hubWaited, /being cleaned up by process \d+; try again/);
  assert.equal(back.restored, true);
  assert.ok(!fs.existsSync(`${archived}.lock`), "released after the move");
  assert.ok(fs.existsSync(path.join(stateDir, "worktrees", "ffff6666", "work.txt")));
});

test("migrateRuns archives under the user's own state folder unless told otherwise", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-default-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const stateDir = path.join(tmp, "runs");
  fs.mkdirSync(stateDir);
  const res = migrateRuns({ stateDir, apply: false });
  assert.equal(res.archiveDir, path.join(os.homedir(), ".agent-hub", "archive"));
  assert.equal(migrateRuns({ stateDir, apply: false, archiveDir: path.join(tmp, "a") }).archiveDir, path.join(tmp, "a"));
});
