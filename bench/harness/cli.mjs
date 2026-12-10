// Print-mode adapters for the two CLIs. Claude Code is the only active one; the Codex adapter is disabled and untested. Each call returns the same normalised result, whatever the harness:
// { text, session, model, models, usage:{input,output,cacheRead,cacheWrite}, costUsd, tools:[{name,command?,file?}],
//   wallMs, isError, error }. Subscription logins are used as they are; no API key is read or required.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class UsageLimitError extends Error { name = "UsageLimitError"; }
export class ModelMismatchError extends Error {
  name = "ModelMismatchError";
  constructor(pinned, reported) { super(`model mismatch: pinned ${pinned}, reported ${reported}`); this.pinned = pinned; this.reported = reported; }
}

const LIMIT_RE = /usage limit|rate[ _-]?limit|too many requests|\b429\b|quota (?:exceeded|exhausted)|limit reached|resets? (?:at|in)/i;
export const looksLikeLimit = (s) => LIMIT_RE.test(String(s ?? ""));

const lines = (stdout) => String(stdout).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });

export function parseClaudeStream(stdout) {
  const ev = lines(stdout);
  const init = ev.find((e) => e.type === "system" && e.subtype === "init");
  const result = [...ev].reverse().find((e) => e.type === "result");
  const tools = [];
  for (const e of ev) {
    if (e.type !== "assistant") continue;
    for (const c of e.message?.content ?? []) {
      if (c.type !== "tool_use") continue;
      tools.push({ name: c.name, command: c.input?.command, file: c.input?.file_path ?? c.input?.path });
    }
  }
  const u = result?.usage ?? {};
  const models = Object.keys(result?.modelUsage ?? {});
  return {
    text: result?.result ?? "",
    session: result?.session_id ?? init?.session_id ?? null,
    model: init?.model ?? models[0] ?? null,
    models: [...new Set([init?.model, ...models].filter(Boolean))],
    usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
    costUsd: typeof result?.total_cost_usd === "number" ? result.total_cost_usd : null,
    tools,
    isError: !result || result.is_error === true,
    error: result?.is_error ? String(result.result ?? "") : result ? null : "no result event",
  };
}

export function parseCodexEvents(stdout) {
  const ev = lines(stdout);
  const tools = [];
  let text = "", usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, error = null;
  const session = ev.find((e) => e.type === "thread.started")?.thread_id ?? null;
  for (const e of ev) {
    if (e.type === "item.completed") {
      if (e.item?.type === "agent_message") text = e.item.text ?? text;
      else if (e.item?.type === "command_execution") tools.push({ name: "Bash", command: e.item.command });
      else if (e.item?.type === "file_change") for (const c of e.item.changes ?? []) tools.push({ name: "Edit", file: c.path });
    } else if (e.type === "turn.completed") {
      const u = e.usage ?? {};
      // input_tokens includes the cached share; report the uncached part as `input` so roles add up.
      usage = {
        input: Math.max(0, (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0)),
        output: u.output_tokens ?? 0,
        cacheRead: u.cached_input_tokens ?? 0,
        cacheWrite: u.cache_write_input_tokens ?? 0,
        reasoning: u.reasoning_output_tokens ?? 0,
      };
    } else if (e.type === "turn.failed" || e.type === "error") error = e.error?.message ?? e.message ?? "error";
  }
  const done = ev.some((e) => e.type === "turn.completed");
  return { text, session, model: null, models: [], usage, costUsd: null, tools, isError: !done, error: done ? null : (error ?? "no turn.completed event") };
}

/** The model a Codex thread actually ran on, read from its session log (the event stream does not carry it). */
export function codexReportedModel(thread, home = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex")) {
  if (!thread) return null;
  const walk = (dir) => {
    let out = null;
    for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) out = walk(p) ?? out;
      else if (e.name.includes(thread)) return p;
      if (out) return out;
    }
    return out;
  };
  const file = walk(path.join(home, "sessions"));
  if (!file) return null;
  const m = fs.readFileSync(file, "utf8").match(/"model"\s*:\s*"([^"]+)"/);
  return m ? m[1] : null;
}

// Harnesses that must not be called in this release. Their code below is kept, untested and switched off.
export const DISABLED_HARNESSES = new Set(["codex"]);

const BENCH_TOOLS = "Bash,Edit,Write,Read,Glob,Grep";

/**
 * The clean profile for benchmark calls: no owner plugins, skills, MCP servers or global CLAUDE.md, in the owner's own
 * Claude Code login (no second login needed). Native auto-memory is the one thing the arms vary, so it stays available
 * (`--safe-mode` would drop it) and is pointed at a folder the harness owns, or switched off.
 */
export function profileSettings(memoryDir) {
  return {
    claudeMdExcludes: ["**/CLAUDE.md", "**/CLAUDE.local.md"],
    autoMemoryEnabled: !!memoryDir,
    ...(memoryDir ? { autoMemoryDirectory: memoryDir.replace(/\\/g, "/") } : {}),
  };
}

/** Write the settings file for one run into `dir` and return its path. */
export function writeProfileSettings(dir, memoryDir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, memoryDir ? "profile-memory.json" : "profile-nomemory.json");
  fs.writeFileSync(file, JSON.stringify(profileSettings(memoryDir), null, 2));
  return file;
}

const quoteForShell = (s) => (process.platform === "win32" && /\s/.test(s) ? `"${s}"` : s);

export function buildArgs({ harness, model, session, budgetUsd, addDirs = [], settingsFile = null, slash = false }) {
  if (harness === "claude") {
    const a = ["-p", "--output-format", "stream-json", "--verbose", "--model", model, "--permission-mode", "acceptEdits",
      "--tools", BENCH_TOOLS, "--allowedTools", BENCH_TOOLS, "--setting-sources", "project", "--strict-mcp-config"];
    if (!slash) a.push("--disable-slash-commands"); // the /compact step is a command, so it alone keeps commands on
    if (settingsFile) a.push("--settings", quoteForShell(settingsFile));
    if (session) a.push("--resume", session);
    if (budgetUsd) a.push("--max-budget-usd", String(budgetUsd));
    for (const d of addDirs) a.push("--add-dir", d);
    return a;
  }
  if (harness === "codex") {
    // DISABLED and untested in this release: invoke() refuses codex. Kept so the code path is not lost.
    // --ignore-user-config also drops the Windows sandbox setting, which leaves the workspace read-only; set it back.
    const common = ["--json", "--skip-git-repo-check", "-m", model, "--ignore-user-config", ...(process.platform === "win32" ? ["-c", "windows.sandbox=elevated"] : [])];
    return session
      ? ["exec", "resume", ...common, "-c", "sandbox_mode=workspace-write", session, "-"]
      : ["exec", ...common, "-s", "workspace-write", "-"];
  }
  throw new Error(`unknown harness: ${harness}`);
}

const BIN = { claude: "claude", codex: "codex" };
export const cliVersion = (harness, run = (bin) => spawnSyncSafe(bin, ["--version"])) => run(BIN[harness]).trim().split("\n")[0];
function spawnSyncSafe(bin, args) {
  const r = spawnSync(bin, args, { encoding: "utf8", shell: process.platform === "win32" });
  return r.stdout ?? "";
}

/**
 * Run one print-mode call. The prompt goes in on stdin so it never meets shell quoting.
 * `spawnFn` is injectable for tests. Rejects with UsageLimitError when the CLI reports a limit.
 */
export function invoke({ harness, prompt, cwd, model, session = null, budgetUsd, addDirs = [], timeoutMs = 20 * 60_000, spawnFn = spawn, env = process.env, memoryDir = null, profileDir = null, slash = false }) {
  if (DISABLED_HARNESSES.has(harness)) return Promise.reject(new Error(`the ${harness} harness is disabled and untested in this release`));
  const settingsFile = harness === "claude" && profileDir ? writeProfileSettings(profileDir, memoryDir) : null;
  const args = buildArgs({ harness, model, session, budgetUsd, addDirs, settingsFile, slash });
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawnFn(BIN[harness], args, { cwd, env, shell: process.platform === "win32", stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "", timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", () => {
      clearTimeout(timer);
      const r = harness === "claude" ? parseClaudeStream(out) : parseCodexEvents(out);
      if (harness === "codex") {
        r.model = codexReportedModel(r.session);
        r.models = r.model ? [r.model] : [];
      }
      r.wallMs = Date.now() - started;
      if (timedOut) { r.isError = true; r.error = "timeout"; }
      if (r.isError && (looksLikeLimit(r.error) || looksLikeLimit(err) || looksLikeLimit(r.text))) {
        return reject(new UsageLimitError(`${harness} reported a usage limit`));
      }
      resolve(r);
    });
    child.stdin.end(prompt);
  });
}

/** Throw when the CLI ran on anything but the pinned model. Unknown (null) counts as a mismatch: never assume. */
export function assertModel(pinned, result) {
  const seen = result.models?.length ? result.models : [result.model];
  const bad = seen.find((m) => m !== pinned);
  if (bad !== undefined || seen.length === 0) throw new ModelMismatchError(pinned, bad ?? "unknown");
}
