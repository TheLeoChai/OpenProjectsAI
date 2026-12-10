import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Name the package is published under on npm. */
export const PACKAGE_NAME = "mcp-agent-hub";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function packageVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  } catch {
    return "unknown";
  }
}

export const HUB_VERSION = packageVersion();

/** Numeric compare of x.y.z; a prerelease suffix is ignored. */
export function isNewer(latest: string, current: string): boolean {
  const n = (v: string) => v.split("-")[0].split(".").map((p) => Number(p) || 0);
  const [a, b] = [n(latest), n(current)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
}

/**
 * Which release this process is, and whether npm has a newer one. Never throws: an unreachable
 * registry (or the check turned off) is reported as unknown, not as up to date.
 */
export async function describeBuild({ check = true, timeoutMs = 5000 }: { check?: boolean; timeoutMs?: number } = {}) {
  const base = { version: HUB_VERSION, package: PACKAGE_NAME };
  if (!check) return { ...base, checked: false, note: "update check disabled (AGENT_HUB_UPDATE_CHECK=0)" };
  try {
    const url = process.env.AGENT_HUB_REGISTRY_URL ?? "https://registry.npmjs.org";
    const res = await fetch(`${url.replace(/\/$/, "")}/${PACKAGE_NAME}/latest`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`registry answered ${res.status}`);
    const latest = String(((await res.json()) as { version?: unknown }).version ?? "");
    if (!latest) throw new Error("registry reply has no version");
    const newer = isNewer(latest, HUB_VERSION);
    return {
      ...base,
      checked: true,
      latest,
      newer_available: newer,
      ...(newer ? { action: `A newer release exists. Run \`npx -y ${PACKAGE_NAME}@latest\` once, or pin ${PACKAGE_NAME}@${latest} in your MCP entry, then reconnect this server.` } : {}),
    };
  } catch (e) {
    return { ...base, checked: false, note: `could not reach the npm registry, so freshness is unknown (${e instanceof Error ? e.message : String(e)})` };
  }
}
