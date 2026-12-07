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

/**
 * Agent names are free text; branch names are git refs.
 *
 * Dropping everything outside `[A-Za-z0-9._-]` is not enough on its own: a ref may not
 * contain `..`, so an agent called `review..builder` produced a branch `git worktree add`
 * refused (example-215). Consecutive dots collapse to one, which keeps the name readable, and
 * the leading/trailing trim runs again after truncation, which can expose a new trailing
 * dot or dash. The unique `-<shortId>` suffix the caller appends is what keeps two agents
 * with the same name apart, so collapsing is safe.
 */
export function branchSlug(name: string | undefined): string {
  const slug = (name ?? "agent")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40)
    .replace(/[-.]+$/g, "");
  return slug || "agent";
}

/** The short, path-safe form of an agent id used for both the worktree and the branch. */
export function shortAgentId(agentId: string): string {
  return agentId.replace(/-/g, "").slice(0, 8);
}

/** The branch an isolated agent works on. Exported so tests can check the ref git will see. */
export function worktreeBranch(name: string | undefined, shortId: string): string {
  return `agent-hub/${branchSlug(name)}-${shortId}`;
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

  const shortId = shortAgentId(agentId);
  const wtPath = path.join(stateDir, "worktrees", shortId);
  const branch = worktreeBranch(name, shortId);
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
    await removeWorktreeDir(info);
    await git(info.repo, "branch", "-D", info.branch);
  } catch (e) {
    return { ...kept, commits, uncommitted_changes: dirty, note: `cleanup failed: ${stderrOf(e)}` };
  }
  return { path: info.path, branch: info.branch, removed: true };
}

/**
 * git's words for a folder or file another process still has open (Windows), as opposed to a refusal such as a locked
 * worktree. "Invalid argument" is what git 2.52.0.windows.1 says for a tracked file held open without delete sharing
 * (audit round 10 F3: "error: failed to delete '…/worktrees/…': Invalid argument").
 */
const HELD = /Permission denied|Device or resource busy|being used by another process|Directory not empty|Invalid argument/i;

/**
 * `git worktree remove --force`, allowing for a folder that Windows still holds for a moment: the agent's adapter was
 * killed just before (its cwd was in the worktree), or a scanner or the indexer has a new file open. git then fails
 * with "Permission denied" after it has already deleted what it could and unregistered the worktree, so running it
 * again only says "not a working tree". What is left is the same untouched checkout git was deleting, so it is removed
 * here with bounded retries (Node retries EBUSY, EPERM and ENOTEMPTY itself with a linear backoff, about 12 s in all,
 * without blocking the event loop), then pruned. Any other failure, or a folder still held after that, is thrown as before.
 * Why that long: stopping an agent waits only 500 ms for taskkill (killTree), and under CPU load the killed adapter was
 * seen holding its cwd for more than 5 s.
 */
export async function removeWorktreeDir(info: WorktreeInfo): Promise<void> {
  try {
    await git(info.repo, "worktree", "remove", "--force", info.path);
    return;
  } catch (e) {
    if (!HELD.test(stderrOf(e)) || !fs.existsSync(info.path)) throw e;
  }
  await fs.promises.rm(info.path, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  await git(info.repo, "worktree", "prune");
}

function stderrOf(e: unknown): string {
  const err = e as { stderr?: string; message?: string };
  return (err?.stderr || err?.message || String(e)).trim();
}
