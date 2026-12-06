import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { migrateRuns } from "../scripts/migrate-runs.mjs";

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

test("migrateRuns protects live adapters, prunes old clean worktrees, moves dirty worktrees, and archives old runs", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hub-migrate-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const repo = path.join(tmp, "repo");
  const base = initRepo(repo);

  const stateDir = path.join(tmp, "runs");
  const archiveDir = path.join(tmp, "archive");
  const wtRoot = path.join(stateDir, "worktrees");
  fs.mkdirSync(wtRoot, { recursive: true });
  fs.mkdirSync(path.join(stateDir, "adapters"), { recursive: true });

  // 1. Clean old worktree (>30d, 0 commits, clean) -> should be pruned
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
  assert.equal(dry.worktrees.pruned.length, 1);
  assert.equal(dry.worktrees.moved.length, 1);
  assert.equal(dry.worktrees.skipped.length, 1);
  assert.equal(dry.scratch.moved.length, 1);
  assert.equal(dry.runs.archived.length, 2);
  assert.ok(fs.existsSync(cleanWt), "dry-run must not delete clean worktree");
  assert.ok(fs.existsSync(dirtyWt), "dry-run must not move dirty worktree");

  // Apply
  const res = migrateRuns({ stateDir, archiveDir, apply: true, pruneCleanWorktrees: true });
  assert.equal(res.worktrees.errors.length, 0, JSON.stringify(res.worktrees.errors));
  assert.equal(res.worktrees.pruned.length, 1);
  assert.equal(res.worktrees.moved.length, 1);
  assert.equal(res.worktrees.skipped.length, 1);
  assert.equal(res.scratch.moved.length, 1);
  assert.equal(res.runs.archived.length, 2);
  assert.equal(res.agentsJsonUpdated, true);

  // Verify on disk
  assert.ok(!fs.existsSync(cleanWt), "clean old worktree pruned");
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
});
