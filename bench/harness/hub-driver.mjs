// Drives a real agent-hub (dist/index.js, the production build) over MCP stdio for arm T-rule. Each run gets its own
// hub: its own state dir, config, session database and token file (nothing under ~/.agent-hub is read for state or
// written), its own port pair out of 9600-9649, the memory layer switched on with rule capture, and Claude agents
// started in the same clean profile as the direct `claude -p` calls of arms N and M (see HUB_CLAUDE_OPTIONS).
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { UsageLimitError, looksLikeLimit } from "./cli.mjs";
import { removeTree, stopDaemon } from "./fs-safe.mjs";
import { deleteTranscripts, transcriptRoot } from "./transcripts.mjs";

export const PORT_FIRST = 9600;
export const PORT_LAST = 9649;
const BENCH_TOOLS = ["Bash", "Edit", "Write", "Read", "Glob", "Grep"];
const HUB_ENTRY = fileURLToPath(new URL("../../dist/index.js", import.meta.url));
const LOGS = new Set(["turns.jsonl", "metrics.jsonl"]);

/**
 * The Agent SDK options every hub-started Claude session gets (AGENT_HUB_CLAUDE_OPTIONS). They match the flags of the
 * direct calls (cli.mjs buildArgs and profileSettings with auto-memory off): project settings only, the six built-in
 * tools, no MCP servers, slash commands off, CLAUDE.md files excluded, native auto-memory off.
 */
export const HUB_CLAUDE_OPTIONS = {
  settingSources: ["project"],
  tools: BENCH_TOOLS,
  mcpServers: {},
  extraArgs: { "disable-slash-commands": null },
  settings: { claudeMdExcludes: ["**/CLAUDE.md", "**/CLAUDE.local.md"], autoMemoryEnabled: false },
};

/** The hub's Claude adapter names models by alias; `sonnet` is Sonnet 5.5, the model the pin names (`default` is Opus, so a model is always named). */
export const HUB_MODEL_ALIAS = { "claude-sonnet-5-5": "sonnet", "claude-haiku-5-5": "haiku" };

/** Every model the session's own transcript records for an assistant message: what actually ran, not what was asked for. */
export function transcriptModels(sessionId, root = transcriptRoot()) {
  let file = null;
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const f = path.join(root, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) { file = f; break; }
  }
  if (!file) return [];
  const seen = new Set();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.includes('"assistant"')) continue;
    try { const o = JSON.parse(line); const m = o.type === "assistant" ? o.message?.model : null; if (m && !m.startsWith("<")) seen.add(m); } catch { /* partial line */ }
  }
  return [...seen];
}

const inUse = new Set();

/** The shutdown function of every hub that is starting or open, so a signal can close them all. */
const openHubs = new Set();

/** Close every open hub: its agent, its session daemon, its ports and its transcripts. Used by the SIGINT and SIGTERM handlers. */
export async function closeAllHubs() {
  await Promise.allSettled([...openHubs].map((shutdown) => shutdown()));
}
export const openHubCount = () => openHubs.size;

/**
 * A hard kill (or a crash) leaves the session daemon of its hubs listening. Stop any on a port this process does not hold,
 * as long as its database is under `root` (the batch's own run folder): anything else is not ours and is left alone.
 */
export async function sweepStaleDaemons(root, stop = stopDaemon) {
  const stopped = [];
  for (let p = PORT_FIRST + 1; p <= PORT_LAST; p += 2) {
    if (inUse.has(p)) continue;
    try { if ((await stop({ port: p, hubDir: root })) === "stopped") stopped.push(p); } catch { /* still running: the port check in allocatePorts skips it */ }
  }
  return stopped;
}
const portFree = (port) => new Promise((resolve) => {
  const s = net.createServer();
  s.once("error", () => resolve(false));
  s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
});

/** Two free ports out of 9600-9649 (events bus, session daemon), held until released. */
export async function allocatePorts() {
  for (let p = PORT_FIRST; p + 1 <= PORT_LAST; p += 2) {
    if (inUse.has(p) || inUse.has(p + 1)) continue;
    if (!(await portFree(p)) || !(await portFree(p + 1))) continue;
    inUse.add(p); inUse.add(p + 1);
    return { events: p, daemon: p + 1, release: () => { inUse.delete(p); inUse.delete(p + 1); } };
  }
  throw new Error(`no free port pair in ${PORT_FIRST}-${PORT_LAST}`);
}

/** Hub environment for one run. Pure, so tests can check that nothing points at ~/.agent-hub. */
export function hubEnv({ hubDir, ports, base = process.env }) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (k.startsWith("AGENT_HUB_")) delete env[k];
  return {
    ...env,
    AGENT_HUB_CONFIG: path.join(hubDir, "config.json"),
    AGENT_HUB_STATE_DIR: path.join(hubDir, "runs"),
    AGENT_HUB_HOME: path.join(hubDir, "home"),
    AGENT_HUB_SESSIONS_DB: path.join(hubDir, "sessions.db"),
    AGENT_HUB_DAEMON_TOKEN_FILE: path.join(hubDir, "daemon.token"),
    AGENT_HUB_EVENTS_PORT: String(ports.events),
    AGENT_HUB_DAEMON_PORT: String(ports.daemon),
    AGENT_HUB_ADVANCED: "1", // registers agent_resume, the tool the forced restart calls
    AGENT_HUB_MEMORY: "1",
    AGENT_HUB_MEMORY_CAPTURE: "rule",
    AGENT_HUB_DEFAULT_PROVIDER: "claude",
    AGENT_HUB_UPDATE_CHECK: "0",
    AGENT_HUB_IDLE_REAP_MS: "0",
    AGENT_HUB_CLEANUP_INTERVAL_MS: "0",
    AGENT_HUB_CLAUDE_OPTIONS: JSON.stringify(HUB_CLAUDE_OPTIONS),
  };
}

const parse = (res) => {
  const text = (res.content ?? []).map((c) => c.text ?? "").join("");
  if (res.isError) throw new Error(text.slice(0, 300) || "hub tool error");
  try { return JSON.parse(text); } catch { return { text }; }
};

/** A tool call the hub reported, as the {name, command, file} rows the harness metrics read. Best effort: the hub keeps a title and a kind. */
export function toolFromCall(tc) {
  const title = String(tc.title ?? "");
  const kind = String(tc.kind ?? "");
  if (kind === "execute") return { name: "Bash", command: title.replace(/^`|`$/g, "") };
  if (kind === "read") return { name: "Read", file: title.replace(/^Read\s+/i, "").trim() };
  if (kind === "edit") return { name: /^write/i.test(title) ? "Write" : "Edit", file: title.replace(/^(Edit|Write)\s+/i, "").trim() };
  return { name: kind ? kind[0].toUpperCase() + kind.slice(1) : title.split(" ")[0] || "Tool" };
}

/**
 * A hub with one agent in a workspace. `turn(prompt)` is one step; `restart()` is the forced event (the agent is
 * stopped, and brought back with agent_resume, or as a new agent with `restartMode: "cold"`).
 * `projectId` and `memoryDir` come from the built hub, so the memory path is the one the hub itself uses.
 */
export async function startHub({ runDir, ws, model, restartMode = "cold", clientName = "bench" }) {
  const hubDir = path.join(runDir, "hub");
  removeTree(hubDir);
  fs.mkdirSync(path.join(hubDir, "home"), { recursive: true });
  fs.writeFileSync(path.join(hubDir, "config.json"), JSON.stringify({ updateCheck: false }));
  const { projectId } = await import(pathToFileURL(fileURLToPath(new URL("../../dist/project-id.js", import.meta.url))).href);
  const { memoryDir: hubMemoryDir } = await import(pathToFileURL(fileURLToPath(new URL("../../dist/memory/dir.js", import.meta.url))).href);
  const stateDir = path.join(hubDir, "runs");
  // A workspace inside a git repo would put the memory in that repo's .git and share it between runs.
  if (projectId(ws).gitCommonDir) throw new Error("the run workspace is inside a git repository; its memory would not be isolated. Use an --out folder outside any repository");
  const memDir = hubMemoryDir(ws, stateDir);
  if (path.relative(runDir, memDir).startsWith("..")) throw new Error("memory dir is outside the run dir");
  if (fs.existsSync(HUB_ENTRY) === false) throw new Error("dist/index.js is missing: run `npm run build` first");

  await sweepStaleDaemons(path.dirname(runDir));
  const ports = await allocatePorts();
  const log = fs.createWriteStream(path.join(hubDir, "hub.log"));
  const transport = new StdioClientTransport({ command: process.execPath, args: [HUB_ENTRY], env: hubEnv({ hubDir, ports }), cwd: ws, stderr: "pipe" });
  transport.stderr?.pipe(log);
  const client = new Client({ name: clientName, version: "1" });
  const sessionIds = new Set(); // every Claude session this hub's agents ran: their transcripts are removed on close
  let agent = null, closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    openHubs.delete(shutdown);
    try { if (agent) await client.callTool({ name: "agent_stop", arguments: { agent_id: agent } }); } catch { /* already gone */ }
    try { await client.close(); } catch { /* ignore */ }
    try { await transport.close(); } catch { /* ignore */ }
    log.end();
    // The detached session daemon outlives the hub and keeps the run folder locked on Windows: end it before the port goes back to the pool.
    try { await stopDaemon({ port: ports.daemon, hubDir }); } finally { ports.release(); }
    try { deleteTranscripts(sessionIds); } catch { /* best effort: a locked file stays */ }
  };
  openHubs.add(shutdown); // before connect, so a signal during start-up still stops this hub
  try {
    await client.connect(transport);
  } catch (e) {
    await shutdown().catch(() => {});
    throw e;
  }
  const call = async (name, args) => parse(await client.callTool({ name, arguments: args }, undefined, { timeout: 25 * 60_000 }));

  let sessionId = null, generation = 1, created = false, turns = 0, injectedNext = 0;
  const noteSession = (id) => { if (id) { sessionId = id; sessionIds.add(id); } };
  const readMemory = () => {
    const files = fs.existsSync(memDir) ? fs.readdirSync(memDir, { withFileTypes: true }).filter((e) => e.isFile()) : [];
    const sizes = Object.fromEntries(files.map((e) => [e.name, fs.statSync(path.join(memDir, e.name)).size]));
    const notes = files.filter((e) => e.name === "high.md" || e.name === "mid.md").map((e) => fs.readFileSync(path.join(memDir, e.name), "utf8")).join("\n");
    return { sizes, notes };
  };
  const turnLines = () => { try { return fs.readFileSync(path.join(memDir, "turns.jsonl"), "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
  const settle = async () => { // rule capture runs after the turn ends and is not awaited by the hub
    const until = Date.now() + 5000;
    while (turnLines() < turns && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 400));
  };

  const api = {
    impl: "hub",
    restartMode,
    settle,
    ports: { events: ports.events, daemon: ports.daemon },
    memoryDir: memDir,
    stateDir,
    /** Injected memory bytes of the last create or resume, then cleared. */
    takeInjected() { const n = injectedNext; injectedNext = 0; return n; },
    readMemory,
    async turn(prompt) {
      const started = Date.now();
      if (!created) {
        const r = await call("agent_dispatch", { prompt, provider: "claude", model: HUB_MODEL_ALIAS[model] ?? model, cwd: ws, name: `${clientName}-${generation}`, permission_mode: "auto" });
        agent = r.agent_id;
        created = true;
        noteSession(r.session_id);
        injectedNext += r.memory?.injected_bytes ?? 0;
      } else {
        await call("agent_send", { agent_id: agent, message: prompt, mode: "turn" });
      }
      const w = await call("agent_wait", { agent_id: agent, timeout_s: 1200 });
      const wallMs = Date.now() - started;
      if (w.timed_out) throw new Error("timeout");
      turns++;
      const u = w.usage ?? {};
      const error = w.error ?? null;
      if (w.state === "rate_limited" || (error && looksLikeLimit(JSON.stringify(error)))) throw new UsageLimitError("claude reported a usage limit");
      const models = sessionId ? transcriptModels(sessionId) : [];
      if (!models.length) throw new Error("could not read the model the session ran on from its transcript");
      return {
        text: w.reply ?? w.text ?? "", session: `hub:${agent}`, model: models[0], models,
        usage: { input: u.inputTokens ?? 0, output: u.outputTokens ?? 0, cacheRead: u.cachedReadTokens ?? 0, cacheWrite: u.cachedWriteTokens ?? 0 },
        costUsd: null, tools: (w.tool_calls ?? []).map(toolFromCall), wallMs, isError: Boolean(error), error: error ? String(typeof error === "string" ? error : JSON.stringify(error)) : null,
        raw: { state: w.state, stop_reason: w.stop_reason, usage: w.usage },
      };
    },
    /** The forced event: wait for rule capture, then kill the agent and bring it back (or start a new one when cold). */
    async restart() {
      await settle();
      await call("agent_stop", { agent_id: agent });
      if (restartMode === "cold") { generation++; created = false; agent = null; return; }
      const r = await call("agent_resume", { agent });
      noteSession(r.session_id);
      injectedNext += r.memory?.injected_bytes ?? 0;
    },
    close: shutdown,
  };
  return api;
}
