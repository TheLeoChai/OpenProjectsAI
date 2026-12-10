#!/usr/bin/env node
/**
 * Safe, idempotent migration & archival of completed openprojects runs and worktrees
 * from <home>/.agent-hub/runs to an archive folder (default <home>/.agent-hub/archive, beside the state dir;
 * pass --archive-dir to use another drive).
 *
 * Safety invariants:
 *   1. Never touches any agent_id currently listed in <stateDir>/adapters/*.json whose
 *      hub_pid or adapter_pid is alive, nor an agent the idle reaper stopped (reaped_at without
 *      stopped_at), which is resumable.
 *   2. Never deletes a worktree. Removing old worktrees is the session daemon's cleanup
 *      (src/housekeeping.ts); this script only moves them to the archive, and never copies a tree
 *      that holds a symlink or junction across volumes. An archived worktree is locked
 *      (`git worktree lock`), so its registration survives while the archive folder is away;
 *      `--restore <agent_id> --apply` unlocks it and moves it back.
 *   3. Cross-drive worktree moves use `git worktree move` (or robocopy /MOVE + `git worktree repair`)
 *      so git back-pointers remain valid, and atomically rewrite `agents.json`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hubDirIn } from "../hooks/hub-names.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCRATCH_RE = /^w\d+-/i;

function pidAlive(pid) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function replaceFileSync(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** The first symlink or junction under `dir`, found with lstat (never followed), or null. */
export function firstLinkIn(dir) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return p;
    if (st.isDirectory()) {
      const inner = firstLinkIn(p);
      if (inner) return inner;
    }
  }
  return null;
}

/**
 * Cross-volume directory move (falls back to robocopy on Windows or cp+rm on POSIX). A rename moves links as links; a
 * copy does not (robocopy /MOVE follows a junction and deletes what it points at), so a tree holding a symlink or
 * junction is refused rather than copied (review of PR #12, F1 and F8).
 */
function moveDirCrossVolume(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
    return;
  } catch (e) {
    if (e?.code !== "EXDEV" && e?.code !== "EPERM") throw e;
  }
  const link = firstLinkIn(src);
  if (link) throw new Error(`not moved: ${link} is a symlink or junction, and a copy across volumes would follow it`);
  if (process.platform === "win32") {
    fs.mkdirSync(dst, { recursive: true });
    try {
      execFileSync(
        "robocopy",
        [src, dst, "/E", "/MOVE", "/XJ", "/MT:16", "/R:2", "/W:1", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"],
        { windowsHide: true, stdio: "ignore" },
      );
    } catch (e) {
      // Robocopy exit codes 0..7 indicate success (1 = files copied, 2 = extra, 3 = both, etc.).
      if (typeof e?.status !== "number" || e.status >= 8) throw e;
    }
    if (fs.existsSync(src)) {
      fs.rmSync(src, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    return;
  }
  fs.cpSync(src, dst, { recursive: true, force: true });
  fs.rmSync(src, { recursive: true, force: true });
}

/** Read live agent_ids from <stateDir>/adapters/*.json whose hub or adapter process is alive. */
export function liveAdapterAgentIds(stateDir) {
  const live = new Set();
  const dir = path.join(stateDir, "adapters");
  if (!fs.existsSync(dir)) return live;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      if (rec?.agent_id && (pidAlive(rec.hub_pid) || pidAlive(rec.adapter_pid))) {
        live.add(rec.agent_id);
      }
    } catch {
      // Unreadable ownership record — ignore.
    }
  }
  return live;
}

function inspectWorktreeGit(wtPath, base) {
  try {
    const dirty = git(wtPath, ["status", "--porcelain"]).length > 0;
    let commits = 0;
    if (base) {
      commits = Number(git(wtPath, ["rev-list", "--count", `${base}..HEAD`]));
    } else {
      commits = 1; // Unknown base — treat conservatively as having commits.
    }
    return { ok: true, commits, dirty };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function readGitdirRepo(wtPath) {
  try {
    const dotGit = fs.readFileSync(path.join(wtPath, ".git"), "utf8").trim();
    const m = /^gitdir:\s*(.+)$/i.exec(dotGit);
    if (!m) return null;
    const gitdir = path.resolve(wtPath, m[1].trim());
    // <repo>/.git/worktrees/<name> -> <repo>
    const idx = gitdir.replace(/\\/g, "/").lastIndexOf("/.git/worktrees/");
    if (idx > 0) return gitdir.slice(0, idx);
    return null;
  } catch {
    return null;
  }
}

/** The archive folder used when none is given: `archive` beside the state dir, so it is always on this machine. */
export function defaultArchiveDir(stateDir = path.join(hubDirIn(os.homedir()), "runs")) {
  return path.join(path.dirname(path.resolve(stateDir)), "archive");
}

export function migrateRuns(opts = {}) {
  const stateDir = opts.stateDir ?? path.join(hubDirIn(os.homedir()), "runs");
  const archiveDir = opts.archiveDir ?? defaultArchiveDir(stateDir);
  // A relative path would be resolved against whatever directory the hub runs in. On Linux and macOS that is
  // also what a Windows path such as `example\archive` is, and it would create a folder with that literal name.
  if (!path.isAbsolute(archiveDir)) {
    throw new Error(`archive dir must be an absolute path on this system, got ${JSON.stringify(archiveDir)}`);
  }
  const apply = Boolean(opts.apply);
  const worktreeAgeHours = opts.worktreeAgeHours ?? 24;
  const runAgeDays = opts.runAgeDays ?? 7;
  const onlyAgent = opts.onlyAgent ?? null;
  const now = opts.now ?? Date.now();

  const report = {
    mode: apply ? "apply" : "dry-run",
    stateDir,
    archiveDir,
    liveProtectedAgents: [],
    // Deleting worktrees belongs to the daemon's cleanup (src/housekeeping.ts), which alone has the full rule set:
    // stopped agents only, untracked and unpushed work counted, links never followed. This script only archives.
    worktrees: { pruned: [], moved: [], skipped: [], errors: [] },
    ...(opts.pruneCleanWorktrees ? { note: "--prune-clean-worktrees is retired: the session daemon's cleanup removes old worktrees (node dist/cleanup.js --dry-run lists them)" } : {}),
    scratch: { moved: [], skipped: [], errors: [] },
    runs: { archived: [], skipped: [], errors: [] },
    agentsJsonUpdated: false,
  };

  if (!fs.existsSync(stateDir)) return report;

  const liveSet = liveAdapterAgentIds(stateDir);
  report.liveProtectedAgents = [...liveSet];

  const agentsFile = path.join(stateDir, "agents.json");
  let agentsData = { agents: [] };
  if (fs.existsSync(agentsFile)) {
    agentsData = JSON.parse(fs.readFileSync(agentsFile, "utf8"));
  }
  const agents = Array.isArray(agentsData.agents) ? agentsData.agents : [];
  const byWorktreeBase = new Map();
  const byAgentId = new Map();
  for (const a of agents) {
    if (a?.agent_id) byAgentId.set(a.agent_id, a);
    if (a?.worktree?.path) {
      byWorktreeBase.set(path.basename(a.worktree.path), a);
    }
  }

  // An agent the idle reaper stopped is resumable, not finished: its tree and turn files stay where the hub expects them.
  for (const a of agents) {
    if (a?.agent_id && a.reaped_at && !a.stopped_at) liveSet.add(a.agent_id);
  }
  report.liveProtectedAgents = [...liveSet];

  let agentsDirty = false;
  const liveWorktreeDirs = new Set();
  for (const id of liveSet) {
    const a = byAgentId.get(id);
    if (a?.worktree?.path) liveWorktreeDirs.add(path.basename(a.worktree.path));
  }

  // 1. Worktrees
  const wtRoot = path.join(stateDir, "worktrees");
  if (fs.existsSync(wtRoot)) {
    for (const entry of fs.readdirSync(wtRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const shortId = entry.name;
      const wtPath = path.join(wtRoot, shortId);
      const record = byWorktreeBase.get(shortId);

      if (onlyAgent && record?.agent_id !== onlyAgent) continue;
      if (liveWorktreeDirs.has(shortId) || (record && liveSet.has(record.agent_id))) {
        report.worktrees.skipped.push({ shortId, reason: "live_adapter" });
        continue;
      }

      const st = fs.statSync(wtPath);
      const refTime = record ? Math.max(Date.parse(record.updated_at || record.created_at || 0), st.mtimeMs) : st.mtimeMs;
      const ageHours = (now - refTime) / 3_600_000;
      const ageDays = ageHours / 24;

      if (!onlyAgent && ageHours < worktreeAgeHours) {
        report.worktrees.skipped.push({ shortId, reason: `recent (${ageHours.toFixed(1)}h)` });
        continue;
      }

      const repo = record?.worktree?.repo ?? readGitdirRepo(wtPath);
      const base = record?.worktree?.base ?? null;
      const branch = record?.worktree?.branch ?? null;
      const inspected = inspectWorktreeGit(wtPath, base);

      // Preserve by migrating to archiveDir/worktrees/<shortId>
      const dst = path.join(archiveDir, "worktrees", record ? shortId : path.join("orphaned", shortId));
      if (apply) {
        try {
          let movedViaGit = false;
          if (repo && fs.existsSync(repo)) {
            try {
              fs.mkdirSync(path.dirname(dst), { recursive: true });
              git(repo, ["worktree", "move", wtPath, dst]);
              movedViaGit = true;
            } catch {
              // Cross-volume or dirty submodules: fall back to robocopy + git worktree repair.
            }
          }
          if (!movedViaGit) {
            moveDirCrossVolume(wtPath, dst);
            if (repo && fs.existsSync(repo)) {
              try {
                git(repo, ["worktree", "repair", dst]);
              } catch {
                // Best-effort repair.
              }
            }
          }
          // The archive may be a drive that is not always mounted. Git's own advice for such a worktree is to lock it,
          // so that nothing (a `git worktree prune`, by a person or a tool) drops its index, HEAD and reflog while the
          // drive is away (git-worktree: "If a linked working tree is stored on a portable device or network share
          // which is not always mounted, you can prevent its administrative files from being pruned").
          if (repo && fs.existsSync(repo)) lockArchived(repo, dst);
          if (record?.worktree) {
            const oldWt = record.worktree.path;
            record.worktree.path = dst;
            if (record.cwd && oldWt && record.cwd.toLowerCase().startsWith(oldWt.toLowerCase())) {
              record.cwd = dst + record.cwd.slice(oldWt.length);
            }
            agentsDirty = true;
          }
          report.worktrees.moved.push({
            shortId,
            dst,
            commits: inspected.ok ? inspected.commits : null,
            dirty: inspected.ok ? inspected.dirty : null,
            agent_id: record?.agent_id ?? null,
          });
        } catch (e) {
          report.worktrees.errors.push({ shortId, action: "move", error: e instanceof Error ? e.message : String(e) });
        }
      } else {
        report.worktrees.moved.push({
          shortId,
          dst,
          commits: inspected.ok ? inspected.commits : null,
          dirty: inspected.ok ? inspected.dirty : null,
          agent_id: record?.agent_id ?? null,
        });
      }
    }
  }

  // 2. Ad-hoc scratch folders (w107-*, w108-*, w115-*, etc.)
  if (!onlyAgent) {
    for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SCRATCH_RE.test(entry.name)) continue;
      const src = path.join(stateDir, entry.name);
      const ageHours = (now - fs.statSync(src).mtimeMs) / 3_600_000;
      if (ageHours < worktreeAgeHours) {
        report.scratch.skipped.push({ name: entry.name, reason: `recent (${ageHours.toFixed(1)}h)` });
        continue;
      }
      const dst = path.join(archiveDir, "scratch", entry.name);
      if (apply) {
        try {
          moveDirCrossVolume(src, dst);
          report.scratch.moved.push({ name: entry.name, dst });
        } catch (e) {
          report.scratch.errors.push({ name: entry.name, error: e instanceof Error ? e.message : String(e) });
        }
      } else {
        report.scratch.moved.push({ name: entry.name, dst });
      }
    }
  }

  // 3. Completed UUID run folders (> runAgeDays old, or onlyAgent)
  for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !UUID_RE.test(entry.name)) continue;
    const agentId = entry.name;
    if (onlyAgent && agentId !== onlyAgent) continue;
    if (liveSet.has(agentId)) {
      report.runs.skipped.push({ agentId, reason: "live_adapter" });
      continue;
    }
    const src = path.join(stateDir, agentId);
    const st = fs.statSync(src);
    const record = byAgentId.get(agentId);
    const refTime = record ? Math.max(Date.parse(record.updated_at || record.created_at || 0), st.mtimeMs) : st.mtimeMs;
    const ageDays = (now - refTime) / 86_400_000;
    if (!onlyAgent && ageDays < runAgeDays) {
      report.runs.skipped.push({ agentId, reason: `recent (${ageDays.toFixed(1)}d)` });
      continue;
    }
    const ym = new Date(refTime || now).toISOString().slice(0, 7);
    const dst = path.join(archiveDir, "runs", ym, agentId);
    if (apply) {
      try {
        moveDirCrossVolume(src, dst);
        if (record) {
          record.archived_dir = dst;
          agentsDirty = true;
        }
        report.runs.archived.push({ agentId, dst });
      } catch (e) {
        report.runs.errors.push({ agentId, error: e instanceof Error ? e.message : String(e) });
      }
    } else {
      report.runs.archived.push({ agentId, dst });
    }
  }

  if (apply && agentsDirty && fs.existsSync(agentsFile)) {
    // Re-read latest agents.json and merge only our path/archived_dir/stopped_at mutations
    // so concurrent live hubs never lose newly created records.
    const latest = JSON.parse(fs.readFileSync(agentsFile, "utf8"));
    const latestList = Array.isArray(latest.agents) ? latest.agents : [];
    const mutatedById = new Map(agents.map((a) => [a.agent_id, a]));
    for (const r of latestList) {
      const m = mutatedById.get(r.agent_id);
      if (!m) continue;
      if (m.worktree?.path && r.worktree) r.worktree.path = m.worktree.path;
      if (m.cwd && r.cwd !== m.cwd) r.cwd = m.cwd;
      if (m.archived_dir) r.archived_dir = m.archived_dir;
      if (m.stopped_at && !r.stopped_at) r.stopped_at = m.stopped_at;
    }
    replaceFileSync(agentsFile, JSON.stringify({ agents: latestList }, null, 2));
    report.agentsJsonUpdated = true;
  }

  return report;
}

export const ARCHIVE_LOCK_REASON = "archived by agent-hub migrate-runs; restore with migrate-runs --restore <agent_id>";

function lockArchived(repo, dst) {
  try {
    git(repo, ["worktree", "lock", "--reason", ARCHIVE_LOCK_REASON, dst]);
  } catch (e) {
    // Already locked is fine; anything else is reported by the caller's next inspection.
    if (!/already locked/i.test(String(e?.stderr ?? e?.message ?? e))) throw e;
  }
}

/**
 * Bring an archived worktree back into `<stateDir>/worktrees`: unlock it, move it (a rename, or a copy of a tree with no
 * links), repair git's back-pointers, and point the agent's record at it again. On failure the archived tree is locked
 * again and left where it was.
 */
export async function restoreWorktree(opts) {
  const stateDir = opts.stateDir ?? path.join(hubDirIn(os.homedir()), "runs");
  const agentsFile = path.join(stateDir, "agents.json");
  const data = JSON.parse(fs.readFileSync(agentsFile, "utf8"));
  const record = (data.agents ?? []).find((a) => a.agent_id === opts.agentId);
  if (!record?.worktree?.path) throw new Error(`no recorded worktree for agent ${opts.agentId}`);
  const src = record.worktree.path;
  const repo = record.worktree.repo;
  const dst = path.join(stateDir, "worktrees", path.basename(src));
  if (path.resolve(src).toLowerCase() === path.resolve(dst).toLowerCase()) return { agent_id: opts.agentId, path: dst, restored: false, note: "already in place" };
  if (fs.existsSync(dst)) throw new Error(`${dst} already exists`);
  // Review of PR #12, round 3, N3-2: never move a tree an agent may be using. On Windows a running process's cwd makes
  // the move fail; on Linux and macOS a rename succeeds under it, so the checks below are the guard on every system.
  const refuse = (users) =>
    new Error(
      `not restored: agent ${record.name ?? opts.agentId} may be using ${src}: ${users.join("; ")}. ` +
        "Stop it first (agent_stop), or wait until it is idle and its hub has exited, then run --restore again. Nothing was moved.",
    );
  const users = await treeUsers({ stateDir, agentId: opts.agentId, tree: src, sessionsDb: opts.sessionsDb });
  if (users.length) throw refuse(users);
  if (!opts.apply) return { agent_id: opts.agentId, from: src, to: dst, restored: false, note: "dry run" };
  // Review round 4, L1: the tree's lock, the one a hub takes before it resumes an agent in the tree (src/worktree.ts), is
  // held from before the last check until the record names the new place. A hub resuming meanwhile waits for it instead
  // of starting in a tree that is being moved; on Linux and macOS nothing else would stop it.
  const lock = takeTreeLock(src);
  if (!lock) throw refuse([`another process holds the tree's lock (${src}.lock)`]);
  try {
    const again = await treeUsers({ stateDir, agentId: opts.agentId, tree: src, sessionsDb: opts.sessionsDb, ownLock: lock.nonce });
    if (again.length) throw refuse(again);
    await opts.beforeMove?.();
    return moveBack();
  } finally {
    lock.release();
  }

  function moveBack() {
  git(repo, ["worktree", "unlock", src]);
  try {
    let moved = false;
    try {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      git(repo, ["worktree", "move", src, dst]);
      moved = true;
    } catch {
      // Across volumes: the guarded copy below.
    }
    if (!moved) {
      moveDirCrossVolume(src, dst);
      git(repo, ["worktree", "repair", dst]);
    }
  } catch (e) {
    if (fs.existsSync(src)) lockArchived(repo, src);
    throw e;
  }
  const latest = JSON.parse(fs.readFileSync(agentsFile, "utf8"));
  for (const r of latest.agents ?? []) {
    if (r.agent_id !== opts.agentId || !r.worktree) continue;
    if (r.cwd && r.cwd.toLowerCase().startsWith(src.toLowerCase())) r.cwd = dst + r.cwd.slice(src.length);
    r.worktree.path = dst;
  }
  replaceFileSync(agentsFile, JSON.stringify(latest, null, 2));
  return { agent_id: opts.agentId, from: src, to: dst, restored: true };
  }
}

/**
 * Take `<tree>.lock` as a cleanup holder, the same file and format the hub uses (src/worktree.ts), created exclusively.
 * A lock whose holder process is gone is stale and taken over. Null when a live process holds it.
 */
function takeTreeLock(tree) {
  const file = `${path.resolve(tree)}.lock`;
  const nonce = `${process.pid}-${Date.now()}-restore`;
  const body = JSON.stringify({ pid: process.pid, kind: "cleanup", at: new Date().toISOString(), nonce });
  for (let tries = 0; tries < 3; tries++) {
    try {
      fs.writeFileSync(file, body, { flag: "wx" });
      return {
        nonce,
        release: () => {
          try {
            if (JSON.parse(fs.readFileSync(file, "utf8")).nonce === nonce) fs.rmSync(file, { force: true });
          } catch {
            // Gone already.
          }
        },
      };
    } catch (e) {
      if (e?.code !== "EEXIST") throw e;
    }
    let holder = null;
    try {
      holder = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return null;
    }
    if (pidAlive(holder?.pid)) return null;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Every sign that an agent may be working in `tree`, as readable lines; empty when there is none. Read only, and the
 * same on every OS:
 *  1. a live adapter ownership record of the agent, or of a hub still running that recorded it (`<stateDir>/adapters`);
 *  2. the hub's worktree lock beside the tree (`<tree>.lock`), held by a process that is still running;
 *  3. a turn recorded as running: an `in_flight` claim of the agent in `<stateDir>/claims`;
 *  4. the session daemon's row for the agent: running or waiting for input, or not stopped while its hub still runs.
 * A sessions database that exists but cannot be read counts as a sign: nothing proves the agent idle.
 */
export async function treeUsers({ stateDir, agentId, tree, sessionsDb, ownLock }) {
  const users = [];
  if (liveAdapterAgentIds(stateDir).has(agentId)) users.push("an adapter of it, or the hub that started one, is still running (adapters record)");
  const lockFile = `${path.resolve(tree)}.lock`;
  if (fs.existsSync(lockFile)) {
    try {
      const holder = JSON.parse(fs.readFileSync(lockFile, "utf8"));
      if (!(ownLock && holder?.nonce === ownLock) && pidAlive(holder?.pid)) users.push(`process ${holder.pid} holds the tree's lock (${holder.kind ?? "unknown"})`);
    } catch {
      users.push(`its lock file ${lockFile} cannot be read`);
    }
  }
  const claims = path.join(stateDir, "claims");
  if (fs.existsSync(claims)) {
    for (const name of fs.readdirSync(claims)) {
      if (!name.endsWith(".claim")) continue;
      try {
        const c = JSON.parse(fs.readFileSync(path.join(claims, name), "utf8"));
        if (c?.agent_id === agentId && c.status === "in_flight") users.push(`turn ${c.turn_index ?? "?"} is recorded as running (claim ${c.claim_id}, hub pid ${c.pid})`);
      } catch {
        // A claim being written: the next one is read.
      }
    }
  }
  const db = sessionsDb ?? process.env.AGENT_HUB_SESSIONS_DB ?? path.join(path.dirname(stateDir), "sessions.db");
  if (fs.existsSync(db)) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const conn = new DatabaseSync(db, { readOnly: true });
      try {
        const rows = conn.prepare("SELECT session_id, status, hub_pid FROM sessions WHERE agent_id = ? OR session_id = ?").all(agentId, agentId);
        for (const r of rows) {
          const ended = ["stopped", "archived", "crashed", "cloud_finished", "cloud_failed"].includes(r.status);
          if (r.status === "running" || r.status === "waiting_input" || r.status === "starting") {
            users.push(`the session daemon has it ${r.status} (session ${r.session_id})`);
          } else if (!ended && r.hub_pid && pidAlive(r.hub_pid)) {
            users.push(`the session daemon lists it ${r.status} under hub pid ${r.hub_pid}, which is still running`);
          }
        }
      } finally {
        conn.close();
      }
    } catch (e) {
      users.push(`the session daemon's database ${db} could not be read (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return users;
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const opt = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
  };

  const apply = flag("--apply") && !flag("--dry-run");
  const restore = opt("--restore", null);
  if (restore) {
    try {
      console.log(JSON.stringify(await restoreWorktree({ stateDir: opt("--state-dir", undefined), agentId: restore, apply, sessionsDb: opt("--sessions-db", undefined) }), null, 2));
      process.exit(0);
    } catch (e) {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    }
  }
  const result = migrateRuns({
    apply,
    pruneCleanWorktrees: flag("--prune-clean-worktrees"), // retired: reported, nothing pruned
    stateDir: opt("--state-dir", undefined),
    archiveDir: opt("--archive-dir", undefined),
    worktreeAgeHours: Number(opt("--worktree-age-hours", "24")),
    runAgeDays: Number(opt("--run-age-days", "7")),
    onlyAgent: opt("--only-agent", null),
  });

  const summary = {
    mode: result.mode,
    stateDir: result.stateDir,
    archiveDir: result.archiveDir,
    liveProtectedAgents: result.liveProtectedAgents.length,
    worktrees: {
      pruned: result.worktrees.pruned.length,
      moved: result.worktrees.moved.length,
      skipped: result.worktrees.skipped.length,
      errors: result.worktrees.errors.length,
    },
    scratch: {
      moved: result.scratch.moved.length,
      skipped: result.scratch.skipped.length,
      errors: result.scratch.errors.length,
    },
    runs: {
      archived: result.runs.archived.length,
      skipped: result.runs.skipped.length,
      errors: result.runs.errors.length,
    },
    agentsJsonUpdated: result.agentsJsonUpdated,
    errors: [
      ...result.worktrees.errors,
      ...result.scratch.errors,
      ...result.runs.errors,
    ].slice(0, 20),
  };

  console.log(JSON.stringify(summary, null, 2));
  if (apply && fs.existsSync(result.archiveDir)) {
    try {
      fs.appendFileSync(
        path.join(result.archiveDir, "migrate.log"),
        `${new Date().toISOString()} ${JSON.stringify(summary)}\n`,
      );
    } catch {
      // Non-fatal.
    }
  }
  process.exit(summary.errors.length > 0 ? 1 : 0);
}
