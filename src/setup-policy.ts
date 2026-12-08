import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultPolicyPath, loadPolicy, writeDefaultPolicy } from "./policy/evaluate.js";

/**
 * The policy step's work besides its config key (docs/design/next-phase.md, section 1; example 3): write the default
 * policy.json when there is none, and install (or remove) the PreToolUse policy hook in every Claude profile, Codex and
 * agy, through scripts/sync-cli-configs.mjs with every MCP entry left alone. Backups and the --undo journal are the
 * installer's own.
 */
export interface PolicySetupOptions {
  /** The home whose CLI profiles get the hook. Default the user's; a sandbox home for tests. */
  home?: string;
  claudeProfiles?: string[] | null;
  daemonUrl?: string | null;
  tokenFile?: string | null;
  policyFile?: string;
  /** The hub config whose providers name second-account homes (codex-b, agy-b, example). */
  hubConfig?: string;
  /** Show what would change, write nothing. */
  dryRun?: boolean;
}

export interface PolicySetupResult {
  ok: boolean;
  lines: string[];
  results: { target: string; file: string; status: string; note?: string; error?: string }[];
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Missing pieces of this checkout the policy step needs, or an empty list. */
export function policyPrerequisites(root = packageRoot): string[] {
  const need = [
    path.join(root, "scripts", "sync-cli-configs.mjs"),
    path.join(root, "hooks", "policy", "pre-tool-use.mjs"),
    ...["claude", "codex", "antigravity"].map((cli) => path.join(root, "hooks", cli, "pre-tool-use.mjs")),
    path.join(root, "dist", "policy", "evaluate.js"),
  ];
  return need.filter((f) => !fs.existsSync(f)).map((f) => `missing ${f} (run npm run build in ${root})`);
}

export async function setupPolicyHooks(on: boolean, opts: PolicySetupOptions = {}): Promise<PolicySetupResult> {
  const lines: string[] = [];
  const missing = policyPrerequisites();
  if (missing.length) return { ok: false, lines: missing, results: [] };
  const policyFile = opts.policyFile ?? defaultPolicyPath();
  if (on) {
    if (!fs.existsSync(policyFile)) {
      if (opts.dryRun) lines.push(`would write the default policy to ${policyFile}`);
      else {
        writeDefaultPolicy(policyFile);
        lines.push(`wrote the default policy to ${policyFile}`);
      }
    } else {
      try {
        const p = loadPolicy(policyFile);
        lines.push(`kept the existing policy ${policyFile} (${p.rules.length} rules)`);
      } catch (e) {
        return { ok: false, lines: [`${policyFile} is not a valid policy, so nothing was changed: ${e instanceof Error ? e.message : String(e)}`], results: [] };
      }
    }
  } else {
    lines.push(`left ${policyFile} in place; delete it by hand if you want it gone`);
  }
  const sync = (await import(pathToFileURL(path.join(packageRoot, "scripts", "sync-cli-configs.mjs")).href)) as {
    syncCliConfigs: (o: Record<string, unknown>) => PolicySetupResult["results"];
  };
  const results = sync.syncCliConfigs({
    home: opts.home ?? os.homedir(),
    apply: !opts.dryRun,
    policyHooks: true,
    policyFile,
    hubConfig: opts.hubConfig ?? null,
    mcpEntries: false,
    uninstall: !on,
    claudeProfiles: opts.claudeProfiles ?? null,
    daemonUrl: opts.daemonUrl ?? null,
    tokenFile: opts.tokenFile ?? null,
  });
  for (const r of results) lines.push(`${r.target}: ${r.status} ${r.file}${r.note ? ` (${r.note})` : ""}${r.error ? `: ${r.error}` : ""}`);
  return { ok: !results.some((r) => r.status === "skipped_invalid_json"), lines, results };
}
