import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

/** A git worktree an isolated agent works in, recorded so a resumed agent finds it again. */
export interface WorktreeInfo {
  /** The worktree root. */
  path: string;
  branch: string;
  /** Commit the branch was cut from — "no commits beyond the base" is measured against it. */
  base: string;
  /** The checkout the worktree belongs to. Branch deletion has to run there. */
  repo: string;
}

export interface WorktreeRelease {
  path: string;
  branch: string;
  /** Removed along with its branch because the agent left nothing behind. */
  removed: boolean;
  commits?: number;
  uncommitted_changes?: boolean;
  note?: string;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", ["-C", cwd, ...args], { windowsHide: true });
  return stdout.trim();
}

/** Agent names are free text; branch names are git refs. */
function branchSlug(name: string | undefined): string {
  const slug = (name ?? "agent").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return (slug || "agent").slice(0, 40);
}

/**
 * Cut a worktree for one agent from the current HEAD of the repo containing `cwd`.
 * The path uses a short id, not the full agent_id, to stay clear of Windows path limits.
 * Returns the cwd the agent should run in — the same subdirectory, inside the worktree.
 */
export async function createWorktree(
  cwd: string,
  stateDir: string,
  agentId: string,
  name: string | undefined,
): Promise<{ info: WorktreeInfo; cwd: string }> {
  let repo: string;
  try {
    repo = await git(cwd, "rev-parse", "--show-toplevel");
  } catch {
    throw new Error(`isolation "worktree" needs a cwd inside a git repository, and ${cwd} is not in one`);
  }
  let base: string;
  try {
    base = await git(repo, "rev-parse", "HEAD");
  } catch {
    throw new Error(`isolation "worktree": ${repo} has no commits yet, so there is nothing to branch from`);
  }

  const shortId = agentId.replace(/-/g, "").slice(0, 8);
  const wtPath = path.join(stateDir, "worktrees", shortId);
  const branch = `agent-hub/${branchSlug(name)}-${shortId}`;
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  try {
    await git(repo, "worktree", "add", "-b", branch, wtPath, base);
  } catch (e) {
    throw new Error(`isolation "worktree": git worktree add failed: ${stderrOf(e)}`);
  }
  return {
    info: { path: wtPath, branch, base, repo },
    cwd: path.join(wtPath, path.relative(realPath(repo), realPath(cwd))),
  };
}

/**
 * git reports the top level fully resolved, so `cwd` must be too before the two are
 * compared: through a symlink (macOS's /var -> /private/var temp dir) or an 8.3 short name
 * (C:\Users\RUNNER~1) the relative path would climb out of the worktree.
 */
function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * A resumed agent must land in the tree it was editing. If the directory went missing
 * (pruned, or deleted by hand) but the branch survives, check the branch out again.
 */
export async function ensureWorktree(info: WorktreeInfo): Promise<void> {
  if (fs.existsSync(info.path)) return;
  try {
    await git(info.repo, "worktree", "prune");
    await git(info.repo, "worktree", "add", info.path, info.branch);
  } catch (e) {
    throw new Error(`worktree ${info.path} is gone and branch ${info.branch} could not be checked out again: ${stderrOf(e)}`);
  }
}

/**
 * Remove an agent's worktree and branch if it left nothing behind; otherwise keep both and
 * say where they are, so the orchestrator can review or merge the work.
 */
export async function releaseWorktree(info: WorktreeInfo): Promise<WorktreeRelease> {
  const kept = { path: info.path, branch: info.branch, removed: false };
  if (!fs.existsSync(info.path)) {
    return { ...kept, note: "worktree directory no longer exists; branch left as it was" };
  }
  let commits: number;
  let dirty: boolean;
  try {
    commits = Number(await git(info.path, "rev-list", "--count", `${info.base}..HEAD`));
    dirty = (await git(info.path, "status", "--porcelain")).length > 0;
  } catch (e) {
    return { ...kept, note: `could not inspect the worktree, so it was kept: ${stderrOf(e)}` };
  }
  if (commits > 0 || dirty) return { ...kept, commits, uncommitted_changes: dirty };

  try {
    await git(info.repo, "worktree", "remove", "--force", info.path);
    await git(info.repo, "branch", "-D", info.branch);
  } catch (e) {
    return { ...kept, commits, uncommitted_changes: dirty, note: `cleanup failed: ${stderrOf(e)}` };
  }
  return { path: info.path, branch: info.branch, removed: true };
}

function stderrOf(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err?.stderr || err?.message || String(e)).trim();
}
