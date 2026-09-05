import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
}

/**
 * Install the newest adapters in place. Only runtime dependencies change, so nothing
 * needs recompiling and no restart is required: the resolved entry path is stable
 * across versions, so the next agent spawned picks up the new adapter.
 */
export async function applyUpdates(packages: readonly string[] = ADAPTER_PACKAGES): Promise<ApplyResult> {
  const before = Object.fromEntries(packages.map((n) => [n, installedVersion(n)]));
  const root = packageRoot();

  if (!fs.existsSync(path.join(root, "package.json"))) {
    return { ok: false, updated: [], output: `no package.json at ${root}` };
  }

  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["install", ...packages.map((p) => `${p}@latest`), "--no-audit", "--no-fund"];
  // npm ships as a .cmd shim on Windows, which Node cannot exec without a shell.
  const useShell = process.platform === "win32";

  const output = await new Promise<string>((resolve) => {
    const child = spawn(useShell ? [npm, ...args].join(" ") : npm, useShell ? [] : args, {
      cwd: root,
      shell: useShell,
      windowsHide: true,
    });
    let out = "";
    child.stdout?.on("data", (d) => (out += d.toString()));
    child.stderr?.on("data", (d) => (out += d.toString()));
    child.on("error", (e) => resolve(`${out}\nspawn failed: ${e.message}`));
    child.on("close", (code) => resolve(`${out}\n(npm exited ${code})`));
  });

  const updated = packages.map((name) => ({
    name,
    from: before[name] ?? null,
    to: installedVersion(name),
  }));

  return { ok: updated.some((u) => u.from !== u.to) || !output.includes("spawn failed"), updated, output: output.slice(-2000) };
}
