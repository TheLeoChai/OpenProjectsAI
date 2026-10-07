import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Written next to the compiled files by scripts/build-info.mjs. */
export interface BuildInfo {
  version: string;
  commit: string | null;
  branch: string | null;
  dirty: boolean | null;
  built_at: string;
  deps_hash?: string;
}

const UPSTREAM = "origin/main";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const dist = path.join(root, "dist");

function readBuildInfo(dir: string): BuildInfo | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "build-info.json"), "utf8")) as BuildInfo;
  } catch {
    return null;
  }
}

function packageVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  } catch {
    return "unknown";
  }
}

/** Read once at load: dist/ may be replaced underneath this process later, and that is the point. */
const loaded = readBuildInfo(here);
export const HUB_VERSION = loaded?.version ?? packageVersion();

function git(...args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    }).trim();
  } catch {
    return null;
  }
}

function fetchUpstream(): Promise<string | null> {
  return new Promise((resolve) =>
    execFile(
      "git",
      ["fetch", "--quiet", "origin", "main"],
      { cwd: root, timeout: 15_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" } },
      (err, _out, stderr) => resolve(err ? (stderr.trim() || err.message) : null),
    ),
  );
}

/**
 * Which build this process is running, and whether it is out of date — either because a newer
 * build has since been put in dist/ (by another hub's self-update, or by hand), or because the
 * commit it was built from is behind origin/main.
 */
export async function describeBuild({ fetch = false }: { fetch?: boolean } = {}) {
  const fetchError = fetch && fs.existsSync(path.join(root, ".git")) ? await fetchUpstream() : null;
  const onDisk = readBuildInfo(dist);
  const commit = loaded?.commit ?? null;
  const upstream = git("rev-parse", "--verify", "-q", UPSTREAM);
  const behindRaw = commit && upstream ? git("rev-list", "--count", `${commit}..${upstream}`) : null;
  const behind = behindRaw === null ? null : Number(behindRaw);

  const reasons: string[] = [];
  const replaced = onDisk && loaded && (onDisk.commit !== loaded.commit || onDisk.built_at !== loaded.built_at);
  if (replaced) {
    reasons.push(`dist/ now holds a newer build (${onDisk.commit?.slice(0, 7) ?? "unknown commit"}, built ${onDisk.built_at}) than this process loaded`);
  }
  if (behind) reasons.push(`this build is ${behind} commit(s) behind ${UPSTREAM}${fetch && !fetchError ? "" : " as of the last fetch"}`);

  return {
    version: HUB_VERSION,
    commit,
    branch: loaded?.branch ?? null,
    dirty: loaded?.dirty ?? null,
    built_at: loaded?.built_at ?? null,
    build_dir: here,
    ...(loaded ? {} : { note: "no build-info.json beside this build, so its commit is unknown — build with `npm run build`" }),
    upstream: { ref: UPSTREAM, commit: upstream, behind, ...(fetchError ? { fetch_error: fetchError } : {}) },
    startup_update: globalThis.__agentHubStartupUpdate ?? null,
    stale: commit === null ? null : reasons.length > 0,
    stale_reasons: reasons,
    ...(reasons.length
      ? {
          action: replaced
            ? "Reconnect this MCP server (in Claude Code: /mcp, then reconnect agent-hub) to load the build in dist/."
            : globalThis.__agentHubStartupUpdate?.status === "running"
              ? "This hub's startup update is still finishing in the background; reconnect once startup_update.status is updated."
              : "Reconnect this MCP server: a hub pulls and builds origin/main when it starts, unless self-update is " +
              "off — then `git pull --ff-only && npm install && npm run build` first. startup_update says why it did not.",
        }
      : {}),
  };
}
