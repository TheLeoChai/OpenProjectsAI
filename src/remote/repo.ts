import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Repository identity for the remote allowlist (PR #34 review, finding 2). A project is never a directory
 * name: `C:\x\projA` and `C:\else\projA` share a basename and nothing else. An identity is either
 *
 *   `host/owner/repo`   from a remote URL, lowercased, without scheme, credentials or `.git`
 *                       (`https://github.com/Acme/App.git` and `git@github.com:acme/app` are the same repository), or
 *   `path:<absolute>`   from a checkout's full path, normalised (lowercased on Windows, forward slashes).
 *
 * Anything else, a bare name above all, is refused rather than guessed at.
 */

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

export function normalizeRepoId(input: string): string {
  const raw = input.trim();
  if (!raw) throw new Error("a project must be a repository URL or an absolute path, got an empty string");
  if (raw.startsWith("path:")) return normalizeRepoId(raw.slice(5));

  if (path.isAbsolute(raw) || WINDOWS_DRIVE.test(raw) || raw.startsWith("\\\\")) {
    let p = raw.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
    if (WINDOWS_DRIVE.test(raw) || raw.startsWith("\\\\") || process.platform === "win32") p = p.toLowerCase();
    return `path:${p}`;
  }

  // scp-like: git@github.com:owner/repo.git
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}):(?!\/)(.+)$/.exec(raw);
  let host: string | null = null;
  let repoPath: string | null = null;
  if (scp) {
    host = scp[1];
    repoPath = scp[2];
  } else {
    const url = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?\/(.+)$/i.exec(raw);
    if (url) {
      host = url[1];
      repoPath = url[2];
    }
  }
  if (!host || !repoPath) {
    throw new Error(`"${raw}" is not a repository identity: use the remote URL (https://github.com/owner/repo) or the checkout's absolute path, never a bare name`);
  }
  const clean = repoPath.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (clean.split("/").filter(Boolean).length < 2) {
    throw new Error(`"${raw}" does not name an owner and a repository`);
  }
  return `${host}/${clean}`.toLowerCase();
}

/** `Owner/Repo` from a GitHub payload's `repository.full_name`, as an identity. */
export function githubRepoId(fullName: string): string {
  return normalizeRepoId(`github.com/${fullName}`);
}

/** The identity if `value` is valid, else null. */
export function tryNormalizeRepoId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return normalizeRepoId(value);
  } catch {
    return null;
  }
}

/** True for a `github.com/owner/repo` identity: the only kind a GitHub event can be bound to. */
export function isGithubId(id: string | null): boolean {
  return id !== null && /^github\.com\/[^/]+\/[^/]+$/.test(id);
}

/**
 * The identity of the repository checked out at `cwd`: its `origin` URL when it has one, otherwise the full
 * path of its top level, otherwise the full path of `cwd`. Runs `git` with an argv array and a short timeout.
 */
export function repoIdentityOf(cwd: string): string {
  const git = (args: string[]): string | null => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5000, windowsHide: true });
    return r.status === 0 ? r.stdout.trim() || null : null;
  };
  const origin = git(["remote", "get-url", "origin"]);
  const fromRemote = origin ? tryNormalizeRepoId(origin) : null;
  if (fromRemote && !fromRemote.startsWith("path:")) return fromRemote;
  const top = git(["rev-parse", "--show-toplevel"]);
  return normalizeRepoId(path.resolve(top ?? cwd));
}
