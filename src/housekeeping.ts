import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentStore, type AgentRecord } from "./store.js";
import { inspectWorktree, releaseWorktree, tryWorktreeLock } from "./worktree.js";
import { removeTreeNoFollow } from "./safe-remove.js";
import { listProfileMirrors, takeUnusedMirror } from "./profile-mcp.js";
import { SPILL_MAX_AGE_MS } from "./channels/claude-socket.js";

/**
 * File cleanup (example's example of 7 Dec: "a mechanism to reliably delete old WTs and files that are no longer used").
 *
 * Only what the hub made and can name is ever removed: worktrees recorded in agents.json under `<stateDir>/worktrees`,
 * the turn logs of recorded agents, the Codex and agy profile mirrors under `<stateDir>/profiles`, and temp and resume
 * files with the hub's own name patterns. Every removal walks with lstat and unlinks a symlink or junction as a link, so
 * nothing outside the hub's folders is reached through one. Anything that cannot be proven unused is listed and kept.
 */

export type CleanupKind = "worktree" | "turn_log" | "mirror" | "mirror_trash" | "temp" | "resume_config" | "spill";

export interface CleanupItem {
  kind: CleanupKind;
  path: string;
  agent_id?: string;
  reason: string;
}

export interface CleanupReport {
  dry_run: boolean;
  started_at: string;
  retention_days: number;
  /** Removed, or in a dry run, what would be. */
  removed: CleanupItem[];
  /** Looked at and kept, each with why. */
  kept: CleanupItem[];
  /** Removals that failed part way; tried again next time. */
  errors: CleanupItem[];
}

export interface CleanupOptions {
  stateDir: string;
  dryRun?: boolean;
  /** Days a file is kept after its last use. Default 14. */
  retentionDays?: number;
  now?: number;
  /** `~/.agent-hub` (AGENT_HUB_HOME): where spilled messages and resume configs live. Unset skips both; see hubHomeFor. */
  hubHome?: string;
  /** The spill folder, when AGENT_HUB_SPILL_DIR moves it. Default `<hubHome>/messages`. */
  spillDir?: string;
  /** Where the hub's temp files go. Default os.tmpdir(). */
  tmpDir?: string;
}

const DAY = 86_400_000;
/** A temp file or a half-removed mirror younger than this may still be in use by a process starting right now. */
const TEMP_MIN_AGE_MS = DAY;

export { removeTreeNoFollow };

function sameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function errText(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err?.stderr || err?.message || String(e)).trim().split("\n")[0];
}

async function cleanWorktrees(opts: CleanupOptions, report: CleanupReport): Promise<void> {
  const root = path.join(opts.stateDir, "worktrees");
  const storeFile = path.join(opts.stateDir, "agents.json");
  const records = new AgentStore(storeFile).list();
  const recorded = new Set(records.filter((r) => r.worktree).map((r) => path.resolve(r.worktree!.path).toLowerCase()));

  for (const r of records) {
    const info = r.worktree;
    if (!info) continue;
    const item = (reason: string): CleanupItem => ({ kind: "worktree", path: info.path, agent_id: r.agent_id, reason });
    if (!fs.existsSync(info.path)) continue;
    if (!sameOrInside(path.resolve(info.path), root) || path.resolve(info.path) === path.resolve(root)) {
      report.kept.push(item(`not under the hub's worktrees folder ${root}`));
      continue;
    }
    const st = fs.lstatSync(info.path, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) {
      report.kept.push(item("it is a link, not a folder the hub made"));
      continue;
    }
    if (!r.stopped_at) {
      report.kept.push(item(r.reaped_at ? "its agent was reaped for idleness and is still resumable" : "its agent is not stopped"));
      continue;
    }
    // Review F6: a hub that resumes or starts an agent in this tree holds its lock for as long as the agent runs, and
    // waits for this pass while it holds it. Everything below runs under the lock, and the record is read again here.
    const lock = await tryWorktreeLock(info, "cleanup");
    if (!("release" in lock)) {
      const h = lock.heldBy;
      report.kept.push(item(h ? `in use: ${h.kind === "hub" ? "a hub runs an agent in it" : "another cleanup pass is on it"} (pid ${h.pid})` : "its lock could not be taken"));
      continue;
    }
    try {
      const current = new AgentStore(storeFile).list().find((x) => x.agent_id === r.agent_id);
      if (!current?.stopped_at || current.worktree?.path !== info.path) {
        report.kept.push(item("its agent was resumed meanwhile"));
        continue;
      }
      if (opts.dryRun) {
        try {
          const st2 = await inspectWorktree(info);
          const why = keepReason(st2);
          if (why) report.kept.push(item(why));
          else report.removed.push(item(`would remove: ${st2.commits === 0 ? "agent stopped, no changes, no commits" : `agent stopped, clean, its ${st2.commits} commit(s) are on a remote`}`));
        } catch (e) {
          report.kept.push(item(`could not be inspected, so it was kept: ${errText(e)}`));
        }
        continue;
      }
      // The same check and removal agent_stop uses (src/worktree.ts): links unlinked first, never followed; a branch
      // deleted only when it holds no commit of its own.
      const out = await releaseWorktree(info, { allowPushed: true });
      if (out.removed) {
        report.removed.push(item(out.commits ? `agent stopped, clean, its ${out.commits} commit(s) are on a remote; branch kept` : "agent stopped, no changes, no commits"));
      } else if (out.note?.startsWith("cleanup failed")) {
        report.errors.push(item(out.note));
      } else {
        report.kept.push(item(out.note ?? keepReason({ dirty: Boolean(out.uncommitted_changes), unpushed: out.unpushed_commits ?? 0 }) ?? "kept by the release check"));
      }
    } finally {
      lock.release();
    }
  }

  // Folders under worktrees/ that no record names were not made by a recorded agent: listed, never removed.
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (/\.lock(\.stale-.*)?$/.test(name)) continue;
    const p = path.join(root, name);
    if (!recorded.has(path.resolve(p).toLowerCase())) {
      report.kept.push({ kind: "worktree", path: p, reason: "no agent record names this folder, so it is not proven to be the hub's; remove it by hand if it is not needed" });
    }
  }
}

function keepReason(st: { dirty: boolean; unpushed: number; locked?: boolean; nestedRepos?: string[] }): string | null {
  if (st.locked) return "the worktree is locked (git worktree lock)";
  if (st.nestedRepos?.length) return `it holds a git repository in an ignored folder (${st.nestedRepos.join(", ")})`;
  if (st.dirty) return "it has uncommitted changes";
  if (st.unpushed > 0) return `${st.unpushed} commit(s) on its branch, HEAD or a branch it checked out are not on any remote`;
  return null;
}

/** `<stateDir>/<agent_id>/` turn files of agents stopped longer than the retention. */
async function cleanTurnLogs(store: AgentStore, opts: CleanupOptions, retentionMs: number, now: number, report: CleanupReport): Promise<void> {
  for (const r of store.list()) {
    const dir = path.join(opts.stateDir, r.agent_id);
    if (!/^[0-9a-f-]{8,}$/i.test(r.agent_id) || !fs.existsSync(dir)) continue;
    const item = (reason: string): CleanupItem => ({ kind: "turn_log", path: dir, agent_id: r.agent_id, reason });
    if (!r.stopped_at) continue;
    const age = now - Date.parse(r.stopped_at);
    if (!(age > retentionMs)) continue;
    // Only a folder of the hub's own turn files: anything else in it was put there by someone else.
    let entries: string[];
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) {
        report.kept.push(item("it is a link"));
        continue;
      }
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    const foreign = entries.filter((e) => !/^(turn-\d+|latest)\.json$/.test(e));
    if (foreign.length) {
      report.kept.push(item(`holds files the hub did not write (${foreign.slice(0, 3).join(", ")})`));
      continue;
    }
    const why = `agent stopped ${Math.floor(age / DAY)} day(s) ago`;
    if (opts.dryRun) {
      report.removed.push(item(`would remove: ${why}`));
      continue;
    }
    try {
      await removeTreeNoFollow(dir, opts.stateDir);
      report.removed.push(item(why));
    } catch (e) {
      report.errors.push(item(`removal failed: ${errText(e)}`));
    }
  }
}

/** The command lines of adapters a hub recorded as running (`<stateDir>/adapters`), to keep the agy mirror they name. */
function runningAdapterCommands(stateDir: string): string[] {
  const dir = path.join(stateDir, "adapters");
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as { adapter_pid?: number; adapter_command?: string | null };
      if (typeof r.adapter_pid !== "number" || !r.adapter_command) continue;
      try {
        process.kill(r.adapter_pid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EPERM") continue;
      }
      out.push(r.adapter_command.toLowerCase());
    } catch {
      // Unreadable: skipped, as orphan recovery does.
    }
  }
  return out;
}

async function cleanMirrors(opts: CleanupOptions, retentionMs: number, now: number, report: CleanupReport): Promise<void> {
  const profileDir = path.join(opts.stateDir, "profiles");
  const commands = runningAdapterCommands(opts.stateDir);
  const inUse = (alt: string) => commands.some((c) => c.includes(path.resolve(alt).toLowerCase()));
  for (const { dir } of listProfileMirrors(profileDir)) {
    const out = takeUnusedMirror(dir, { olderThanMs: retentionMs, now, dryRun: opts.dryRun, inUse });
    if (!out.removed) {
      (out.reason.startsWith("would remove") ? report.removed : report.kept).push({ kind: "mirror", path: dir, reason: out.reason });
      continue;
    }
    try {
      await removeTreeNoFollow(out.trash!, profileDir);
      report.removed.push({ kind: "mirror", path: dir, reason: out.reason });
    } catch (e) {
      report.errors.push({ kind: "mirror", path: out.trash!, reason: `moved aside, then removal failed (retried next time): ${errText(e)}` });
    }
  }
  // Mirrors moved aside by an earlier run whose removal did not finish.
  for (const kind of ["codex", "agy"]) {
    const root = path.join(profileDir, kind);
    let names: string[] = [];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!/^[0-9a-f]{12}\.lock\.trash-/.test(name)) continue;
      const p = path.join(root, name);
      try {
        if (now - fs.lstatSync(p).mtimeMs < 60 * 60_000) continue;
      } catch {
        continue;
      }
      if (opts.dryRun) {
        report.removed.push({ kind: "mirror_trash", path: p, reason: "would remove: a mirror an earlier cleanup moved aside" });
        continue;
      }
      try {
        await removeTreeNoFollow(p, profileDir);
        report.removed.push({ kind: "mirror_trash", path: p, reason: "a mirror an earlier cleanup moved aside" });
      } catch (e) {
        report.errors.push({ kind: "mirror_trash", path: p, reason: `removal failed: ${errText(e)}` });
      }
    }
  }
}

/** Files directly in `dir` matching `pattern`, older than `maxAgeMs`, that `extra` (if given) also allows. */
async function cleanFiles(
  kind: CleanupKind,
  dir: string,
  pattern: RegExp,
  maxAgeMs: number,
  now: number,
  opts: CleanupOptions,
  report: CleanupReport,
  extra?: (name: string) => string | null,
): Promise<void> {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const p = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      continue;
    }
    const age = now - st.mtimeMs;
    if (age < maxAgeMs) continue;
    const keep = extra?.(name);
    if (keep) {
      report.kept.push({ kind, path: p, reason: keep });
      continue;
    }
    const why = `unused for ${Math.floor(age / DAY)} day(s)`;
    if (opts.dryRun) {
      report.removed.push({ kind, path: p, reason: `would remove: ${why}` });
      continue;
    }
    try {
      await removeTreeNoFollow(p, dir);
      report.removed.push({ kind, path: p, reason: why });
    } catch (e) {
      report.errors.push({ kind, path: p, reason: `removal failed: ${errText(e)}` });
    }
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The hub home (`~/.agent-hub`, or AGENT_HUB_HOME): where spilled messages and resume configs are written. */
export function defaultHubHome(): string {
  return process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
}

/**
 * The hub home a cleanup of `stateDir` may touch (review F9): AGENT_HUB_HOME when it is set, else `~/.agent-hub` only
 * when `stateDir` is that home's own `runs` folder. A hub or daemon on a state dir of its own (a sandbox, a test) leaves
 * the real home alone.
 */
export function hubHomeFor(stateDir: string): string | undefined {
  if (process.env.AGENT_HUB_HOME) return process.env.AGENT_HUB_HOME;
  const home = path.join(os.homedir(), ".agent-hub");
  return path.resolve(stateDir).toLowerCase() === path.resolve(home, "runs").toLowerCase() ? home : undefined;
}

/**
 * One cleanup pass. Safe to run from several processes at once: every removal re-checks what it depends on, mirrors are
 * taken under their lock, and a file that is already gone is simply skipped.
 */
export async function runCleanup(opts: CleanupOptions): Promise<CleanupReport> {
  const now = opts.now ?? Date.now();
  const retentionDays = opts.retentionDays ?? 14;
  const retentionMs = retentionDays * DAY;
  const report: CleanupReport = { dry_run: Boolean(opts.dryRun), started_at: new Date(now).toISOString(), retention_days: retentionDays, removed: [], kept: [], errors: [] };
  const store = new AgentStore(path.join(opts.stateDir, "agents.json"));

  await cleanWorktrees(opts, report);
  await cleanTurnLogs(store, opts, retentionMs, now, report);
  await cleanMirrors(opts, retentionMs, now, report);

  const tmp = opts.tmpDir ?? os.tmpdir();
  // The marker an agy resume writes for its own profile agent-hub (noProfileHubMarker): its resume removes it on exit.
  await cleanFiles("temp", tmp, /^agent-hub-no-profile-hub-\d+-\d+-[a-z0-9]+\.json$/, TEMP_MIN_AGE_MS, now, opts, report, (name) => {
    const pid = Number(/^agent-hub-no-profile-hub-(\d+)-/.exec(name)?.[1]);
    return pid > 0 && pidAlive(pid) && pid !== process.pid ? `process ${pid} that wrote it is still running` : null;
  });
  // The folder a pty run uses (src/cloud/exec.ts), named with the pid of the process that made it: removed only once
  // that process has exited (review F9: a run can outlast a day, and the folder's time does not move while it runs).
  // Folders of the older unnamed form are left alone: nothing proves they are not in use.
  await cleanFiles("temp", tmp, /^agent-hub-pty-\d+-[A-Za-z0-9]{6}$/, TEMP_MIN_AGE_MS, now, opts, report, (name) => {
    const pid = Number(/^agent-hub-pty-(\d+)-/.exec(name)?.[1]);
    return pid > 0 && pidAlive(pid) ? `process ${pid} that made it is still running` : null;
  });

  if (opts.hubHome) {
    // A Claude resume's MCP config (one per session, holding that session's credential), rewritten on every resume.
    await cleanFiles("resume_config", path.join(opts.hubHome, "resume-mcp"), /^[\w.-]+\.json$/, retentionMs, now, opts, report);
    // Messages too long for one envelope; the same age as their own prune (claude-socket.ts).
    await cleanFiles("spill", opts.spillDir ?? path.join(opts.hubHome, "messages"), /^[0-9a-f]{32}\.txt$/, SPILL_MAX_AGE_MS, now, opts, report);
  }
  return report;
}

/** One line per removal and per kept item, for a log or the CLI. */
export function describeCleanup(r: CleanupReport): string[] {
  const verb = r.dry_run ? "would remove" : "removed";
  return [
    `${r.dry_run ? "dry run: " : ""}${r.removed.length} ${verb}, ${r.kept.length} kept, ${r.errors.length} failed`,
    ...r.removed.map((i) => `${verb} ${i.kind} ${i.path}${i.agent_id ? ` (agent ${i.agent_id})` : ""}: ${i.reason.replace(/^would remove: /, "")}`),
    ...r.kept.map((i) => `kept ${i.kind} ${i.path}${i.agent_id ? ` (agent ${i.agent_id})` : ""}: ${i.reason}`),
    ...r.errors.map((i) => `failed ${i.kind} ${i.path}: ${i.reason}`),
  ];
}
