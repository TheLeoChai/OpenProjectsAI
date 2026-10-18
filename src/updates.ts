import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cmdInvocation, cmdLine } from "./win-cmd.js";

const require_ = createRequire(import.meta.url);

/**
 * Adapter packages whose version decides which models a provider can even see.
 *
 * The model catalogue itself is always live — it comes from the adapter on every
 * session/new, so there is nothing to invalidate. What rots is the adapter: it embeds
 * a vendor SDK, and an old SDK simply doesn't know that a new model exists. Keeping
 * these current is the whole of "show me the newest models".
 */
export const ADAPTER_PACKAGES = [
  "@agentclientprotocol/codex-acp",
  "@agentclientprotocol/claude-agent-acp",
] as const;

/** Reported alongside, but not updated directly — it moves when its adapter moves. */
const TRANSITIVE_PACKAGES = ["@openai/codex", "@anthropic-ai/claude-agent-sdk"] as const;

export interface PackageStatus {
  name: string;
  installed: string | null;
  latest: string | null;
  outdated: boolean;
  /** Set when the registry could not be reached; treated as "unknown", never as stale. */
  error?: string;
}

export interface UpdateReport {
  checkedAt: string;
  packages: PackageStatus[];
  outdated: string[];
  /** Null when every check failed, so callers can distinguish "fresh" from "unknown". */
  anyKnown: boolean;
}

function packageRoot(): string {
  // dist/updates.js -> package root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Read the manifest off disk rather than through require(): require caches package.json,
 * so straight after an install the cached copy still reports the version we just replaced,
 * and the server would keep insisting an adapter it had just updated was out of date.
 */
function installedVersion(name: string): string | null {
  try {
    const entry = require_.resolve(`${name}/package.json`);
    return JSON.parse(fs.readFileSync(entry, "utf8")).version as string;
  } catch {
    // Fall back to walking node_modules: some packages don't export ./package.json.
    try {
      const manifest = path.join(packageRoot(), "node_modules", ...name.split("/"), "package.json");
      return JSON.parse(fs.readFileSync(manifest, "utf8")).version as string;
    } catch {
      return null;
    }
  }
}

async function latestVersion(name: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Plain JSON only: the abbreviated-metadata media type npm uses for full packument
    // requests is rejected with a 406 on the /latest endpoint.
    const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`registry returned ${res.status}`);
    const body = (await res.json()) as { version?: string };
    if (!body.version) throw new Error("registry response had no version");
    return body.version;
  } finally {
    clearTimeout(timer);
  }
}

/** Semver-ish compare, tolerant of prerelease suffixes we don't need to rank precisely. */
function isOlder(a: string, b: string): boolean {
  const parts = (v: string) => v.split("-")[0].split(".").map((n) => Number(n) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

export async function checkForUpdates(timeoutMs = 5000): Promise<UpdateReport> {
  const names = [...ADAPTER_PACKAGES, ...TRANSITIVE_PACKAGES];
  const packages = await Promise.all(
    names.map(async (name): Promise<PackageStatus> => {
      const installed = installedVersion(name);
      try {
        const latest = await latestVersion(name, timeoutMs);
        return {
          name,
          installed,
          latest,
          outdated: Boolean(installed && isOlder(installed, latest)),
        };
      } catch (e) {
        return {
          name,
          installed,
          latest: null,
          outdated: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }),
  );

  return {
    checkedAt: new Date().toISOString(),
    packages,
    // Only the directly-installable adapters are actionable.
    outdated: packages
      .filter((p) => p.outdated && (ADAPTER_PACKAGES as readonly string[]).includes(p.name))
      .map((p) => p.name),
    anyKnown: packages.some((p) => p.latest !== null),
  };
}

export interface ApplyResult {
  ok: boolean;
  updated: { name: string; from: string | null; to: string | null }[];
  output: string;
  /** How the install ended, so a caller never reads a timeout as a success. */
  outcome: "installed" | "unchanged" | "timeout" | "failed";
  /** Set when the deadline ran out: npm was left running, and may still finish. */
  stillRunning?: { pid: number | undefined; afterMs: number };
  exitCode?: number | null;
}

/**
 * How long `agent_update(action: "apply")` waits for npm before reporting back.
 *
 * It is a deadline on the *answer*, not on npm. The install is deliberately not killed
 * (example-217): `npm install` part-way through has `node_modules` half-written, and a tree
 * missing a dependency is worse than one that is merely out of date. So on the deadline the
 * hub stops waiting, says so, and leaves npm to finish — which it can, because Windows does
 * not end a child with its parent and the child is unref'd on POSIX.
 */
export const UPDATE_TIMEOUT_MS = Number(process.env.AGENT_HUB_UPDATE_TIMEOUT_MS ?? 10 * 60_000);

export interface ApplyOptions {
  /** Deadline for waiting on npm. See UPDATE_TIMEOUT_MS. */
  timeoutMs?: number;
  /** The checkout to install into. Defaults to this package's root. */
  root?: string;
  /** The npm to run. Overridden by the tests with a fake npm; never spliced into a shell. */
  npmCommand?: string;
}

/**
 * Install the newest adapters in place. Only runtime dependencies change, so nothing
 * needs recompiling and no restart is required: the resolved entry path is stable
 * across versions, so the next agent spawned picks up the new adapter.
 *
 * Success is decided by what is on disk afterwards — the installed versions — never by npm's
 * output alone, so a partially applied install cannot be reported as a completed one.
 */
export async function applyUpdates(
  packages: readonly string[] = ADAPTER_PACKAGES,
  opts: ApplyOptions = {},
): Promise<ApplyResult> {
  const before = Object.fromEntries(packages.map((n) => [n, installedVersion(n)]));
  const root = opts.root ?? packageRoot();
  const timeoutMs = opts.timeoutMs ?? UPDATE_TIMEOUT_MS;

  if (!fs.existsSync(path.join(root, "package.json"))) {
    return { ok: false, updated: [], output: `no package.json at ${root}`, outcome: "failed" };
  }

  const npm = opts.npmCommand ?? (process.platform === "win32" ? "npm.cmd" : "npm");
  const args = ["install", ...packages.map((p) => `${p}@latest`), "--no-audit", "--no-fund"];
  // npm ships as a .cmd shim on Windows, which Node cannot exec without cmd.exe. The package
  // names are fixed and `root` is passed as cwd, never spliced into the command line, so a
  // path containing spaces or a percent sign cannot reach the shell.
  const viaCmd = /\.(cmd|bat)$/i.test(npm);
  const invocation = viaCmd
    ? cmdInvocation(cmdLine(npm, args))
    : { command: npm, args, options: {} };

  const result = await new Promise<{ output: string; timedOut: boolean; pid?: number; code: number | null }>(
    (resolve) => {
      const child = spawn(invocation.command, invocation.args, {
        cwd: root,
        windowsHide: true,
        ...invocation.options,
      });
      let out = "";
      let settled = false;
      const finish = (r: { output: string; timedOut: boolean; pid?: number; code: number | null }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        // Not killed on purpose; see UPDATE_TIMEOUT_MS. Its pipes are unref'd along with it,
        // or they would keep the hub's event loop alive until npm finished anyway. They are
        // left open rather than destroyed: npm writing into a closed pipe would die of EPIPE,
        // which is the half-finished install this deadline exists to avoid.
        child.unref();
        for (const pipe of [child.stdout, child.stderr]) {
          (pipe as unknown as { unref?: () => void } | null)?.unref?.();
        }
        finish({
          output: `${out}\n(npm still running after ${timeoutMs} ms; left to finish)`,
          timedOut: true,
          pid: child.pid,
          code: null,
        });
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (d) => (out += d.toString()));
      child.stderr?.on("data", (d) => (out += d.toString()));
      child.on("error", (e) => finish({ output: `${out}\nspawn failed: ${e.message}`, timedOut: false, code: null }));
      child.on("close", (code) => finish({ output: `${out}\n(npm exited ${code})`, timedOut: false, code }));
    },
  );

  const updated = packages.map((name) => ({
    name,
    from: before[name] ?? null,
    to: installedVersion(name),
  }));
  const changed = updated.some((u) => u.from !== u.to);

  const outcome: ApplyResult["outcome"] = result.timedOut
    ? "timeout"
    : result.code === 0
      ? changed
        ? "installed"
        : "unchanged"
      : "failed";

  return {
    // A timeout is never ok, even if some versions already moved: the rest of the tree may
    // still be being written.
    ok: outcome === "installed" || outcome === "unchanged",
    updated,
    output: result.output.slice(-2000),
    outcome,
    ...(result.timedOut ? { stillRunning: { pid: result.pid, afterMs: timeoutMs } } : {}),
    ...(result.timedOut ? {} : { exitCode: result.code }),
  };
}
