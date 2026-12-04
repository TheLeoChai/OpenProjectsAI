import { codexEnvMissing } from "./config.js";
import { brief, runCli, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";

/**
 * Codex Cloud tasks (comms-contract.md 2.2, 4.2). `codex cloud exec --env <ENV_ID> [--branch <b>] -` with the query on stdin.
 * The subcommand is marked EXPERIMENTAL in the CLI. A running task cannot be messaged (no documented
 * way), so the push operation is declared unsupported with `start_cloud` as the fallback: a new task.
 * Reports come back through the GitHub relay; MCP inside Codex Cloud tasks is undocumented.
 */

/** The task id and URL out of `codex cloud exec`'s output. The format is not documented, so both patterns are loose and the raw text is always kept. */
export function parseCodexCloudOutput(stdout: string): { cloudSessionId: string | null; url: string | null } {
  const url = /https:\/\/chatgpt\.com\/codex\/tasks\/[A-Za-z0-9_-]+/.exec(stdout)?.[0] ?? null;
  const id = /\btask_[A-Za-z0-9_-]+\b/.exec(stdout)?.[0] ?? (url ? url.split("/").pop()! : null);
  return { cloudSessionId: id, url };
}

export function codexCloud(run: CliRunner = runCli): CloudProvider {
  return {
    key: "codex",
    accounts: () => ["main"],
    start_cloud: {
      supported: true,
      mechanism: "codex cloud exec --env <ENV_ID> [--branch <b>] -, the prompt on stdin",
      verified: "unverified",
      run: async (spec) => {
        if (!spec.environmentId) {
          return { ok: false, cloudSessionId: null, url: null, detail: codexEnvMissing(), unavailable: true };
        }
        const args = ["cloud", "exec", "--env", spec.environmentId];
        if (spec.branch) args.push("--branch", spec.branch);
        // The prompt goes on stdin, so a task over the command-line limit (32,767 characters on Windows) still starts.
        // codex-cli 0.165.0, codex-rs/cloud-tasks/src/lib.rs `resolve_query_input`: a QUERY of "-" reads the query from
        // stdin ("Pass one as an argument or pipe it via stdin"), and it is read before the environment is looked up.
        args.push("-");
        const r = await run("codex", args, { cwd: spec.cwd, timeoutMs: 90_000, input: spec.prompt });
        const out: CloudStarted = { ok: false, cloudSessionId: null, url: null, detail: brief(r), unavailable: r.notFound || r.spawnError !== undefined };
        if (r.code !== 0 || r.notFound) return out;
        const parsed = parseCodexCloudOutput(r.stdout);
        // A zero exit means the task was submitted even when the output has no id we recognise.
        return { ...out, ...parsed, ok: true, detail: parsed.cloudSessionId ? out.detail : `submitted; id not recognised in: ${brief(r)}` };
      },
    },
    cloud_deliver: {
      supported: false,
      fallback: "start_cloud",
      reason: "no documented way to message a running Codex Cloud task; start a new task instead",
    },
    callback: "webhook_relay",
    needs: [
      "a Codex Cloud environment id on the ChatGPT account",
      "a GitHub webhook on each repository (or one organization webhook) with the shared secret",
    ],
  };
}

/** The one bounded status check the contract allows (4.3), for a lane with neither MCP nor a PR. */
export async function codexCloudStatus(taskId: string, run: CliRunner = runCli): Promise<{ ok: boolean; detail: string }> {
  const r = await run("codex", ["cloud", "status", taskId], { timeoutMs: 20_000 });
  return { ok: r.code === 0 && !r.notFound, detail: brief(r, 500) };
}
