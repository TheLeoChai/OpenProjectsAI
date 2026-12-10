// Print-mode CLI calls for the two harnesses, each wrapped in the metrics logger. The prompt goes in on
// stdin (no argv length limit). Returns { text, sessionId }. Tokens are normalised across harnesses:
// input_tokens is uncached input, cache_read and cache_write are separate.
import { spawn, execFileSync } from "node:child_process";


const shell = process.platform === "win32"; // npm shims are .cmd files

export const cliVersion = (harness) => {
  try {
    return execFileSync(harness === "claude" ? "claude" : "codex", ["--version"], { encoding: "utf8", shell }).trim();
  } catch {
    return "unknown";
  }
};

function run(cmd, args, input, cwd) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd, shell, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited ${code}: ${err.slice(0, 300)}`))));
    p.stdin.end(input);
  });
}

export function parseClaude(out) {
  const j = JSON.parse(out);
  if (j.is_error) throw new Error(`claude error: ${String(j.result).slice(0, 200)}`);
  const u = j.usage ?? {};
  return {
    text: j.result ?? "",
    sessionId: j.session_id ?? null,
    usage: {
      input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0,
      cache_read_tokens: u.cache_read_input_tokens ?? 0, cache_write_tokens: u.cache_creation_input_tokens ?? 0,
      cost_usd: j.total_cost_usd ?? null,
    },
  };
}

export function parseCodex(out) {
  let text = "", sessionId = null, failed = null;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null };
  for (const line of out.split("\n").filter(Boolean)) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "thread.started") sessionId = e.thread_id;
    else if (e.type === "item.completed" && e.item?.type === "agent_message") text = e.item.text;
    else if (e.type === "turn.failed") failed = e.error?.message ?? "turn failed";
    else if (e.type === "turn.completed") {
      const u = e.usage ?? {};
      usage.input_tokens += (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0);
      usage.cache_read_tokens += u.cached_input_tokens ?? 0;
      usage.cache_write_tokens += u.cache_write_input_tokens ?? 0;
      usage.output_tokens += u.output_tokens ?? 0;
    }
  }
  if (failed) throw new Error(`codex error: ${failed.slice(0, 200)}`);
  return { text, sessionId, usage };
}

/**
 * Build `call({ role, prompt, injectedBytes, step, resume })`. `agent` calls may edit files in `cwd` and
 * continue a session with `resume`; every other role runs tool-less and ephemeral. Every call writes one row,
 * including failed ones (ok:false, zero tokens), then rethrows.
 */
export function makeCaller({ harness, models, cwd, logger, effort = "low" }) {
  const version = cliVersion(harness);
  return async ({ role, prompt, injectedBytes = 0, step = null, resume = null }) => {
    const isAgent = role === "agent" || role === "restore";
    const model = isAgent ? models.agent : models.worker;
    const t0 = Date.now();
    const row = { step, role, harness, model, cli_version: version, injected_bytes: injectedBytes };
    let res;
    try {
      if (harness === "claude") {
        const args = ["-p", "--output-format", "json", "--model", model];
        if (isAgent) args.push("--permission-mode", "acceptEdits", ...(resume ? ["--resume", resume] : []));
        else args.push("--tools", '""', "--no-session-persistence");
        res = parseClaude(await run("claude", args, prompt, cwd));
      } else {
        const base = ["--json", "--skip-git-repo-check", "-m", model, "-c", `model_reasoning_effort=${effort}`];
        const args = isAgent
          ? resume ? ["exec", "resume", resume, ...base, "-"] : ["exec", ...base, "-s", "workspace-write", "-"]
          : ["exec", ...base, "--ephemeral", "-s", "read-only", "-"];
        res = parseCodex(await run("codex", args, prompt, cwd));
      }
    } catch (e) {
      logger.log({ ...row, ok: false, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: null, wall_ms: Date.now() - t0 });
      throw e;
    }
    logger.log({ ...row, ok: true, ...res.usage, wall_ms: Date.now() - t0 });
    return { text: res.text, sessionId: res.sessionId };
  };
}

