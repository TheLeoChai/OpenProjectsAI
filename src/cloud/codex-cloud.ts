import { ShapeError } from "./claude-sessions-api.js";
import { codexEnvMissing } from "./config.js";
import { brief, runCli, stripTerminal, type CliRunner } from "./exec.js";
import type { CloudProvider, CloudStarted } from "./types.js";

/**
 * Codex Cloud tasks (comms-contract.md 2.2, 4.2). `codex cloud exec --env <ENV_ID> [--branch <b>] -` with the query on stdin.
 * The subcommand is marked EXPERIMENTAL in the CLI. A running task cannot be messaged (no documented
 * way), so the push operation is declared unsupported with `start_cloud` as the fallback: a new task.
 * Replies come back through the daemon's cloud reply poller (poller.ts, `codex cloud list --json` and
 * `codex cloud status`) or the GitHub relay; MCP inside Codex Cloud tasks is undocumented.
 */

/**
 * Why a message to a Codex Cloud lane is declined. The CLI reference lists `codex cloud exec` ("submits a task directly"),
 * `list` and `apply` and no command that sends to an existing task (https://learn.chatgpt.com/docs/developer-commands, read
 * 4 Dec 2026); codex-cli 0.165.0 has exactly exec, status, list, apply and diff (codex-rs/cloud-tasks/src/cli.rs), and
 * exec takes no task id.
 */
export const CODEX_CLOUD_NO_FOLLOWUP =
  "Codex Cloud tasks do not accept follow-ups: `codex cloud` can only start a task (exec), read it (status, list, diff) or apply its diff, " +
  "and has no command that sends a message to an existing task (https://learn.chatgpt.com/docs/developer-commands). " +
  "Summon a new Codex Cloud lane with this message instead";

/** A Codex Cloud task's state, from `codex cloud list --json` or `codex cloud status`. */
export interface CodexTaskState {
  id: string | null;
  /** pending, ready, applied or error (codex-rs/cloud-tasks-client/src/api.rs `TaskStatus`, kebab-case). */
  status: "pending" | "ready" | "applied" | "error";
  title: string;
  url: string | null;
  /** The diff summary as text, e.g. "2 files changed, +3/-1" or "no diff"; null when not given. */
  diff: string | null;
}

const CODEX_STATUSES = new Set(["pending", "ready", "applied", "error"]);

function codexStatus(raw: unknown): CodexTaskState["status"] {
  const s = typeof raw === "string" ? raw.toLowerCase() : "";
  if (!CODEX_STATUSES.has(s)) throw new ShapeError(`unknown Codex Cloud task status ${JSON.stringify(raw)}`);
  return s as CodexTaskState["status"];
}

/**
 * The tasks in `codex cloud list --json` output: `{"tasks": [...], "cursor": ...}`, each with `id`, `url`, `title`, `status` and
 * a `summary` object of `files_changed`, `lines_added`, `lines_removed` (documented at
 * https://learn.chatgpt.com/docs/developer-commands: "The JSON payload contains a `tasks` array plus an optional `cursor`
 * value."). Throws ShapeError when the output is not that shape. A task whose status is not one the reader knows does not
 * spoil the rest (the list covers every task on the account): it goes in `unreadable` with the reason, by id.
 */
export function parseCodexCloudList(stdout: string): { tasks: CodexTaskState[]; unreadable: Map<string, string>; cursor: string | null } {
  let body: unknown;
  try {
    body = JSON.parse(stdout);
  } catch {
    throw new ShapeError("`codex cloud list --json` did not print JSON");
  }
  const tasks = (body as { tasks?: unknown })?.tasks;
  if (!Array.isArray(tasks)) throw new ShapeError("`codex cloud list --json` printed no `tasks` array");
  const cursor = (body as { cursor?: unknown }).cursor;
  const out: CodexTaskState[] = [];
  const unreadable = new Map<string, string>();
  for (const t of tasks as Record<string, unknown>[]) {
    if (!t || typeof t !== "object" || typeof t.id !== "string") throw new ShapeError("a task in `codex cloud list --json` has no string `id`");
    let status: CodexTaskState["status"];
    try {
      status = codexStatus(t.status);
    } catch (e) {
      unreadable.set(t.id, e instanceof Error ? e.message : String(e));
      continue;
    }
    const s = (t.summary ?? null) as Record<string, unknown> | null;
    const n = (k: string) => (s && typeof s[k] === "number" ? (s[k] as number) : null);
    const files = n("files_changed");
    const diff = files === null ? null : files === 0 ? "no diff" : `${files} file${files === 1 ? "" : "s"} changed, +${n("lines_added") ?? 0}/-${n("lines_removed") ?? 0}`;
    out.push({ id: t.id, status, title: typeof t.title === "string" ? t.title : "", url: typeof t.url === "string" ? t.url : null, diff });
  }
  return { cursor: typeof cursor === "string" && cursor ? cursor : null, tasks: out, unreadable };
}

/**
 * `codex cloud status <id>` output, which has no JSON form: `[READY] <title>`, then the environment and age, then the diff
 * summary (`+3/-1 • 2 files` or `no diff`) (codex-rs/cloud-tasks/src/lib.rs `format_task_status_lines`, codex-cli 0.165.0).
 * It exits 1 for any status but READY, so the exit code is not read. Throws ShapeError when there is no status line.
 */
export function parseCodexCloudStatus(stdout: string): CodexTaskState {
  const lines = stripTerminal(stdout).split("\n").map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => /^\[[A-Za-z]+\]/.test(l));
  const m = at >= 0 ? /^\[([A-Za-z]+)\]\s*(.*)$/.exec(lines[at]!) : null;
  if (!m) throw new ShapeError("`codex cloud status` printed no `[STATUS] title` line");
  const diff = lines.slice(at + 1).find((l) => /^no diff$|^\+\d+\/-\d+/.test(l)) ?? null;
  return { id: null, status: codexStatus(m[1]), title: m[2] ?? "", url: null, diff };
}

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
      reason: CODEX_CLOUD_NO_FOLLOWUP,
    },
    // The daemon's poller reads finished tasks too (poller.ts); the relay is what works without a running daemon poller.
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
