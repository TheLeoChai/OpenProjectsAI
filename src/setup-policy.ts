import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DEFAULT_POLICY, defaultPolicyPath, loadPolicy, writeDefaultPolicy, type PolicyFile } from "./policy/evaluate.js";

/**
 * The policy step's work besides its config key (docs/design/next-phase.md, section 1; design rule 3): write the default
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
  /** The hub config whose providers name second-account homes (codex-b, agy-b, claude-2). */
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

/**
 * The default rules that fail closed (the credential rules) and that an existing policy.json does not fail closed, or
 * lacks (review of PR #15, T6). Setup never rewrites the user's rules, so it says what to add instead.
 */
export function failClosedWarning(p: PolicyFile, file: string): string[] {
  const own = new Map(p.rules.map((r) => [r.id, r]));
  const open = DEFAULT_POLICY.rules.filter((r) => r.fail_closed && own.get(r.id) && own.get(r.id)!.fail_closed !== true).map((r) => r.id);
  const missing = DEFAULT_POLICY.rules.filter((r) => r.fail_closed && !own.has(r.id)).map((r) => r.id);
  const out: string[] = [];
  if (open.length) {
    out.push(
      `warning: in ${file} the credential rules ${open.join(", ")} do not fail closed, so with the hub down they do not apply. ` +
        'Add "fail_closed": true to each of them, or delete the file and run this step again to get the current defaults. Your rules were not changed.',
    );
  }
  if (missing.length) {
    out.push(
      `warning: ${file} has no rule ${missing.join(", ")} of the current defaults (they fail closed). ` +
        "Copy them from the defaults (docs/reference.md, Tool-call policy), or delete the file and run this step again. Your rules were not changed.",
    );
  }
  return out;
}

export async function setupPolicyHooks(on: boolean, opts: PolicySetupOptions = {}): Promise<PolicySetupResult> {
  const lines: string[] = [];
  const missing = policyPrerequisites();
  if (missing.length) return { ok: false, lines: missing, results: [] };
  const policyFile = opts.policyFile ?? defaultPolicyPath();
  let writePolicy = false;
  if (on) {
    if (!fs.existsSync(policyFile)) writePolicy = true;
    else {
      try {
        const p = loadPolicy(policyFile);
        lines.push(`kept the existing policy ${policyFile} (${p.rules.length} rules)`);
        lines.push(...failClosedWarning(p, policyFile));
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
  const run = (apply: boolean, uninstall: boolean) =>
    sync.syncCliConfigs({
      home: opts.home ?? os.homedir(),
      apply,
      policyHooks: true,
      policyFile,
      hubConfig: opts.hubConfig ?? null,
      mcpEntries: false,
      uninstall,
      claudeProfiles: opts.claudeProfiles ?? null,
      daemonUrl: opts.daemonUrl ?? null,
      tokenFile: opts.tokenFile ?? null,
    });
  const report = (results: PolicySetupResult["results"]) => {
    for (const r of results) lines.push(`${r.target}: ${r.status} ${r.file}${r.note ? ` (${r.note})` : ""}${r.error ? `: ${r.error}` : ""}`);
  };
  const broken = (results: PolicySetupResult["results"]) => results.filter((r) => r.status === "skipped_invalid_json");

  // All or nothing (review of PR #10, S5): every profile is read first, and one that cannot be read stops the step
  // before any file, policy.json included, is written. A write that fails half way is undone from the pristine copies.
  const planned = run(false, !on);
  if (on && broken(planned).length) {
    report(broken(planned));
    lines.push("Nothing was changed: fix the file(s) above (they are not valid JSON) and run the step again.");
    return { ok: false, lines, results: planned };
  }
  if (opts.dryRun) {
    if (writePolicy) lines.push(`would write the default policy to ${policyFile}`);
    report(planned);
    return { ok: !broken(planned).length, lines, results: planned };
  }
  if (!on) {
    const results = run(true, true);
    report(results);
    return { ok: !broken(results).length, lines, results };
  }
  if (writePolicy) {
    writeDefaultPolicy(policyFile);
    lines.push(`wrote the default policy to ${policyFile}`);
  }
  let results: PolicySetupResult["results"];
  try {
    results = run(true, false);
  } catch (e) {
    results = [{ target: "policy-hooks", file: "", status: "failed", error: e instanceof Error ? e.message : String(e) }];
  }
  if (broken(results).length || results.some((r) => r.status === "failed")) {
    report(results);
    const undone = run(true, true);
    if (writePolicy) fs.rmSync(policyFile, { force: true });
    lines.push(`The install failed part way, so it was undone (${undone.filter((r) => /restored|removed/.test(r.status)).length} file(s) put back). Fix the problem above and run the step again.`);
    return { ok: false, lines, results };
  }
  report(results);
  return { ok: true, lines, results };
}
