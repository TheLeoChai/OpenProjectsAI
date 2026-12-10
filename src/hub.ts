import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadConfig } from "./config.js";
import type { AgentRecord } from "./store.js";
import { AgentRegistry, CHAT_CONFIG_OPTIONS } from "./registry.js";
import { EventBus } from "./events.js";
import { SessionClient } from "./session-client.js";
import { ensureDaemon } from "./session-daemon.js";
import type { WakeTarget } from "./wake.js";
import { ADAPTER_PACKAGES, applyUpdates, checkForUpdates, type UpdateReport } from "./updates.js";
import type { RecoveryOutcome } from "./adapter-owners.js";
import { ORCHESTRATION_SERVER_NAME, nestedStateDir, orchestrationRefusal } from "./nesting.js";
import type { AgentRun, TurnEndPayload } from "./agent-run.js";
import { wallClockTimeout } from "./wall-clock.js";
import type { TranscriptEvent, Turn } from "./types.js";
import { structuredRequest } from "./structured.js";
import { CONTEXT_LIMITS, describeContext, loadContext, renderContext, type LoadedContext } from "./context.js";
import { parseToolKinds, TOOL_KINDS, type ToolKind } from "./tool-kinds.js";
import { definitionDirs, findDefinition, loadDefinitions, type AgentDefinition } from "./definitions.js";
import { describeBuild, HUB_VERSION } from "./build-info.js";
import { DEFAULT_MESSAGE_FILE_MAX_BYTES, readMessageFile, type PromptSource } from "./message-file.js";
import {
  AGENT_NOTIFY_TEXT,
  AGENT_SEND_COMMS_TEXT,
  COMMS_INSTRUCTIONS,
  HubInbox,
  SEND_NOTIFY,
  WATCH_EVENTS,
  commsRequested,
  requireComms,
  sendByName,
  watchAgent,
} from "./comms.js";
import { CLOUD_TOOLS, COMMS_TOOLS, EXTRAS_TOOLS, LABS_TOOLS, SETUP_STEPS, SIMPLE_TOOLS, describeSetup, processSetup, setupCommand, setupWarnings } from "./setup-state.js";
import { sweepAgyResumeHomes, sweepCodexMirrorAuth } from "./profile-mcp.js";
import { cloudProviders, startCloudLane } from "./cloud/index.js";
import { describeProjectContext, loadProjectContext } from "./project-context.js";
import { SIGNIN_CHECKS, signinOf, type Signin } from "./signin.js";
import { describeCleanup, hubHomeFor, runCleanup } from "./housekeeping.js";

const config = loadConfig();
// Audit round 16, R16-6: no Codex mirror keeps a link to the sign-in while no worker runs on it.
for (const dir of sweepCodexMirrorAuth(path.join(config.stateDir, "profiles"))) console.error(`[agent-hub] removed the auth.json link a stopped hub left in ${dir}`);
// The homes an earlier version built to resume agy with USERPROFILE moved; resumes keep the real home now.
for (const dir of sweepAgyResumeHomes(path.join(config.stateDir, "profiles"))) console.error(`[agent-hub] removed the unused agy resume home ${dir}`);
let bus: EventBus | null = null;
let sessionClient: SessionClient | null = null;
const hubSessionId = config.selfSessionId ?? randomUUID();
/** This hub session's own credential for the daemon (contract on); the daemon token stays with the hub process. */
const hubSecret = randomBytes(24).toString("hex");
/** Filled in by a background check at startup; surfaced through agent_status. */
let updateReport: UpdateReport | null = null;
/** What startup orphan recovery did, for agent_status. Null until it has run. */
let orphanRecovery: RecoveryOutcome | null = null;
const registry = new AgentRegistry(config);
/** The communication contract's tools (agent_send `to`, agent_notify) exist only once comms is set up. */
const commsOn = commsRequested(config.comms);
/**
 * The core tools are always there; the rest appear once their layer is enabled in the config file (src/setup-state.ts).
 * The env vars still override the file.
 */
const setup = processSetup();
/** Where the config file and the environment disagree, or the file asks for a layer that is off: said at start, never silently. */
const setupIgnored = setupWarnings();
for (const w of setupIgnored) process.stderr.write(`agent-hub: setup: ${w}\n`);
const advancedOn = setup.extras.on;
const labsOn = setup.labs.on;
let hubInbox: HubInbox | null = null;

const HUB_INSTRUCTIONS = [
  "agent-hub runs other AI agents (Codex, Claude, Antigravity, Cursor, Gemini) as background sessions you can talk to.",
  "Pick the tool by job:",
  "- Talk to a model or get a second opinion: agent_ask. One call is one exchange; reuse the same `agent` name to continue. Tools are off by default.",
  "- Hand off real work (build, review, research): agent_dispatch, then agent_wait for the reply. Dispatch returns at once (wait defaults to false), so you can start several and agent_wait with agent_ids.",
  "- Follow up on an agent: agent_send (mode 'turn' for a new turn once it is idle, 'steer' to redirect a running turn).",
  "- List agents and their state: agent_status. Read what was said: agent_transcript.",
  "- Finished with an agent: agent_stop. Each one holds a live process; do not leave them running.",
  "Providers: codex is the default. `claude` is Claude on the main account, `claude-2` is Claude on the second account (use it to spread load). agent_models lists models for a provider.",
  "Parallel builders that edit files: pass isolation: 'worktree' so each gets its own git worktree and branch; an untouched worktree is removed on agent_stop.",
  "A dispatched agent cannot see your conversation. Put what it needs in the prompt, prompt_file or context, and cap reply length.",
  "A busy agent refuses agent_ask and agent_send(mode 'turn'). agent_wait for it, or steer it.",
  "Advanced options (agent_type presets, output_schema, orchestration, tool allowlists, pinned sends, wake-ups, session_* messaging) are in the README, section 'Tool reference'.",
  ...(commsOn ? [COMMS_INSTRUCTIONS] : []),
  ...(SETUP_STEPS.some((step) => !setup[step].on)
    ? [
        `Not enabled yet: ${SETUP_STEPS.filter((step) => !setup[step].on).join(", ")}. Their tools appear after \`enable <layer>\` (${setupCommand("comms").replace(/ comms$/, " <layer>")}) and a restart of this CLI; agent_status says what each one gives.`,
      ]
    : []),
].join(String.fromCharCode(10));

const server = new McpServer({ name: "mcp-agent-hub", version: HUB_VERSION }, { instructions: HUB_INSTRUCTIONS });

{
  // Every tool belongs to one layer, and a layer that is not enabled is not registered. A tool in no layer is a bug: stop
  // at startup rather than expose it to everyone or hide it from everyone by accident.
  const tierOf = new Map<string, boolean>([
    ...SIMPLE_TOOLS.map((n) => [n, true] as const),
    ...COMMS_TOOLS.map((n) => [n, commsOn] as const),
    ...CLOUD_TOOLS.map((n) => [n, setup.cloud.on] as const),
    ...EXTRAS_TOOLS.map((n) => [n, advancedOn] as const),
    ...LABS_TOOLS.map((n) => [n, labsOn] as const),
  ]);
  const register = server.registerTool.bind(server) as (...a: unknown[]) => unknown;
  (server as unknown as { registerTool: (...a: unknown[]) => unknown }).registerTool = (name: unknown, ...rest: unknown[]) => {
    const on = tierOf.get(String(name));
    if (on === undefined) throw new Error(`tool ${String(name)} is in no layer (src/setup-state.ts)`);
    return on ? register(name, ...rest) : undefined;
  };
}

/** MCP tool results are text; hand the orchestrator parseable JSON. */
function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}
function fail(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/**
 * Snake-cased `AgentRun.health()`: present only when the agent is stalled or has failed. The
 * adapter's stderr (redacted) is offered by agent_status; agent_wait leaves it out unless asked.
 */
function healthFields(run: AgentRun, withStderr: boolean) {
  const h = run.health({ stderr: withStderr });
  return {
    ...(h.stalledSince ? { stalled_since: h.stalledSince, quiet_for_s: h.quietForS } : {}),
    ...(h.lastError ? { last_error: h.lastError } : {}),
    ...(h.rateLimit
      ? {
          rate_limited: {
            since: h.rateLimit.at,
            resets_at: h.rateLimit.resetsAt ?? null,
            ...(h.rateLimit.retryAt ? { retry_at: h.rateLimit.retryAt } : {}),
            automatic_retries: h.rateLimit.retries,
            source: h.rateLimit.source,
            how_to_continue:
              h.rateLimit.source !== "text"
                ? "The session is intact and holds no pending claim: agent_send (or agent_ask) to this agent after the reset continues it."
                : "The session is intact, but only the error text says this was a limit, so the turn's claim is kept (pending_claim): " +
                  "check what the provider did, release it with agent_release_claim, then agent_send to this agent.",
          },
        }
      : {}),
    ...(h.adapterStderr ? { adapter_stderr: h.adapterStderr } : {}),
    // Messages agent_send accepted into the queue: still waiting, and those it could not deliver (the sender was told).
    ...(run.queuedSends.length ? { queued_sends: run.queuedSends } : {}),
    ...(run.undeliveredSends.length ? { undelivered_sends: [...run.undeliveredSends] } : {}),
  };
}

type SpawnOptions = Parameters<typeof registry.spawn>[0];

/** A recorded agent the idle reaper stopped, described without resuming it. */
function describeReaped(r: AgentRecord) {
  return {
    agent_id: r.agent_id,
    name: r.name,
    provider: r.provider,
    state: "reaped",
    reaped_at: r.reaped_at,
    reap_reason: r.reap_reason,
    turns: r.turns ?? 0,
    ...(r.worktree ? { worktree: { path: r.worktree.path, branch: r.worktree.branch } } : {}),
    note: "Its process was stopped to free memory. agent_send or agent_resume brings it back with its history.",
  };
}

/**
 * registry.spawn with the check that belongs to the hub's setup: permission_mode "ask" needs agent_permission (the
 * extras layer).
 */
async function spawnAgent(opts: SpawnOptions): Promise<AgentRun> {
  const mode = opts.permissionMode ?? config.permissionMode;
  if (mode === "ask" && !opts.ephemeral && !advancedOn) {
    throw new Error(
      `permission_mode "ask" parks tool requests for agent_permission, which is a tool of the extras layer. ` +
        `Enable it with: ${setupCommand("extras")} (then restart this CLI), or dispatch with permission_mode "auto" or "deny".`,
    );
  }
  return registry.spawn(opts);
}

function summary(run: AgentRun) {
  const last = run.turns[run.turns.length - 1];
  // Only worth showing when it blocks new turns: one that is merely this agent's running turn is not news.
  const pending = run.sessionId ? run.gate?.pending(run.sessionId) : null;
  const claim = pending && !(pending.status === "in_flight" && !run.settled) ? pending : null;
  return {
    agent_id: run.id,
    name: run.name,
    ...(run.runId ? { run_id: run.runId } : {}),
    provider: run.provider,
    model: run.model,
    session_id: run.sessionId,
    state: run.state,
    cwd: run.cwd,
    permission_mode: run.permissionMode,
    orchestration: run.orchestration,
    ...(run.worktree ? { worktree: { path: run.worktree.path, branch: run.worktree.branch } } : {}),
    ...(run.tools ? { tools: run.tools, tools_enforcement: run.toolsEnforcement } : {}),
    ...(run.projectContext ? { project_context: run.projectContext } : {}),
    turns: run.totalTurns,
    ...(registry.store.find(run.id, { includeStopped: true })?.keep_alive ? { keep_alive: true } : {}),
    ...(claim ? { pending_claim: claim } : {}),
    created_at: run.createdAt,
    last_activity_at: run.lastActivityAt,
    error: run.error,
    ...healthFields(run, true),
    pending_permissions: [...run.pendingPermissions.values()].map((p) => ({
      request_id: p.requestId,
      tool_call: p.toolCall,
      options: p.options,
    })),
    last_turn: last
      ? {
          index: last.index,
          stop_reason: last.stopReason,
          ended: Boolean(last.endedAt),
          chars: last.text.length,
          tool_calls: last.toolCalls.length,
          usage: last.usage,
          ...turnNotes(run, last),
        }
      : null,
  };
}

/**
 * Keep long blocking calls alive: MCP clients reset their request timeout when
 * they receive a progress notification for the call.
 */
function heartbeat(
  extra: {
    sendNotification?: (n: unknown) => Promise<void>;
    _meta?: { progressToken?: string | number };
  },
  message: () => string,
) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || !extra.sendNotification) return () => undefined;
  let progress = 0;
  const timer = setInterval(() => {
    progress += 1;
    void extra
      .sendNotification!({
        method: "notifications/progress",
        params: { progressToken: token, progress, message: message() },
      })
      .catch(() => undefined);
  }, 10_000);
  return () => clearInterval(timer);
}

/** A progress line for a long wait; says so when the agent has gone quiet. */
function runProgress(run: AgentRun): string {
  const h = run.health();
  return (
    `agent ${run.name ?? run.id.slice(0, 8)} is ${run.state}` +
    (h.quietForS !== undefined ? `, quiet for ${h.quietForS}s` : "")
  );
}

/**
 * Adapter freshness, in the shape an orchestrator should act on. Absent versions mean
 * the registry was unreachable, which is reported as unknown rather than up to date.
 */
function describeUpdates() {
  if (!updateReport) return { checked: false, note: "update check disabled or still running" };
  if (!updateReport.anyKnown) {
    return { checked: false, note: "npm registry unreachable — adapter freshness unknown" };
  }
  return {
    checked: true,
    checked_at: updateReport.checkedAt,
    outdated: updateReport.outdated,
    packages: updateReport.packages.map((p) => ({
      name: p.name,
      installed: p.installed,
      latest: p.latest,
      outdated: p.outdated,
    })),
    ...(updateReport.outdated.length
      ? {
          action:
            "A newer adapter is available, which usually means newer models exist that this " +
            "server cannot see. Run agent_update(action: \"apply\").",
        }
      : {}),
  };
}

/** Per-provider session settings — reasoning level, permission mode, and the like. */
function describeConfigOptions(run: AgentRun) {
  return run.configOptions.map((o) => ({
    id: o.id,
    name: o.name,
    category: o.category,
    current: o.currentValue,
    values: o.options?.flatMap((v: any) => (Array.isArray(v?.options) ? v.options.map((m: any) => m.value) : [v.value])),
  }));
}

function renderTranscript(events: TranscriptEvent[], includeRaw: boolean) {
  return events.map((e) => ({
    seq: e.seq,
    ts: e.ts,
    turn: e.turn,
    kind: e.kind,
    text: e.text,
    ...(includeRaw ? { raw: e.raw } : {}),
  }));
}

const ISOLATION_DESCRIPTION =
  'Creation-time only. "worktree" runs the agent in a git worktree of its own, on a new branch ' +
  "cut from the current HEAD of the repo `cwd` is in, so parallel builders cannot overwrite each " +
  "other. agent_stop removes the worktree and branch if the agent changed nothing, and otherwise " +
  "keeps both and reports where they are. Fails if cwd is not inside a git repository.";

const TOOLS_SCHEMA = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .describe(
    `Creation-time only. Tool-call kinds the agent may use: ${TOOL_KINDS.join(", ")}, or the ` +
      'shorthands "read-only" (read, search, think, fetch) and "all". Permission requests for any ' +
      "other kind are denied and logged. Adapters run some tools without asking, so the result " +
      "reports tools_enforcement: full or partial, with the reasons.",
  );

/** Validate a `tools` argument; undefined when absent, so callers that omit it are unaffected. */
function toolKinds(tools: string | string[] | undefined): ToolKind[] | undefined {
  return tools === undefined ? undefined : parseToolKinds(tools);
}

const AGENT_TYPE_SCHEMA = z
  .string()
  .optional()
  .describe(
    "Creation-time only. Name of an agent definition (a preset: persona, provider, model, effort, " +
      "tools, ...) from <cwd>/.agent-hub/agents, ~/.agent-hub/agents or <cwd>/.claude/agents. " +
      "Parameters passed explicitly on this call override the definition. agent_types lists them.",
  );

/** Look a definition up relative to the agent's cwd, so project presets win over user ones. */
function definitionFor(agentType: string | undefined, cwd: string | undefined): AgentDefinition | undefined {
  return agentType ? findDefinition(agentType, cwd ?? process.cwd()) : undefined;
}

/** What the caller should know about the preset that was applied. */
function describeDefinition(def: AgentDefinition | undefined) {
  if (!def) return {};
  return {
    agent_type: {
      name: def.name,
      source: def.source,
      ...(def.ignored ? { ignored_fields: def.ignored } : {}),
    },
  };
}

const OUTPUT_SCHEMA = z
  .record(z.any())
  .optional()
  .describe(
    "This turn only. A JSON Schema the reply must end with a matching object for (in a fenced " +
      "```json block). The object is parsed and validated and returned as `structured`; if it does " +
      "not match, the agent is sent one correction turn with the errors (structuredRetries in the " +
      "config), and `structured_error` lists them if it still fails. `reply` keeps the full text.",
  );

/** Compile an output_schema with the configured correction budget. */
function outputRequest(schema: Record<string, unknown> | undefined) {
  return structuredRequest(schema, config.structuredRetries ?? 1);
}

/**
 * The reply fields for a finished exchange. A turn with an output_schema may have been
 * followed by a hub-sent correction turn; `reply` stays the agent's answer to what was
 * actually asked, and the correction's text is reported beside it.
 */
/**
 * What an orchestrator must know before taking a turn's reply as the agent's result: the background work it left
 * running (`background_jobs_running`), the earlier turn a hub follow-up continued, and a usage limit that stopped it.
 */
function turnNotes(run: AgentRun, last: Turn | undefined) {
  if (!last) return {};
  const earlier = last.followUpOf !== undefined ? run.turns.find((t) => t.index === last.followUpOf) : undefined;
  return {
    ...(last.backgroundJobs?.length
      ? {
          warning: "background_jobs_running",
          background_jobs: last.backgroundJobs,
          warning_detail:
            "The turn ended while background work the agent started was still running, so this reply may not be the " +
            "real result. Send the agent back (agent_send) to wait for that work in the foreground and report.",
        }
      : {}),
    ...(earlier ? { follow_up_of: earlier.index, earlier_reply: earlier.text } : {}),
    ...(last.rateLimit ? { rate_limit: last.rateLimit } : {}),
  };
}

function replyFields(run: AgentRun, last: Turn | undefined) {
  if (!last?.structuredRequested) return { reply: last?.text ?? "" };
  const original =
    last.correctionOf !== undefined ? run.turns.find((t) => t.index === last.correctionOf) : undefined;
  return {
    reply: original?.text ?? last.text,
    ...(original ? { correction_reply: last.text, corrections: last.index - original.index } : {}),
    structured: last.structured ?? null,
    structured_error: last.structuredError ?? null,
  };
}

const CONTEXT_SCHEMA = z
  .object({
    text: z.string().optional().describe("A brief, placed before the first prompt."),
    files: z
      .array(z.string())
      .optional()
      .describe(
        "Text files (relative to cwd) whose contents are attached to the first prompt — as ACP " +
          "embedded resources where the adapter takes them, inline otherwise.",
      ),
    from_agent: z
      .string()
      .optional()
      .describe("Id or name of a live agent whose turn history (prompt and reply per turn) is passed on."),
  })
  .optional()
  .describe(
    "Creation-time only. Seed the new agent instead of restating context by hand. Capped at " +
      `${CONTEXT_LIMITS.text / 1024} KiB of text, ${CONTEXT_LIMITS.file / 1024} KiB per file and ` +
      `${CONTEXT_LIMITS.files / 1024} KiB of files in all, and ${CONTEXT_LIMITS.transcript / 1024} KiB ` +
      "of transcript (most recent turns kept); the result reports what was cut as context_truncated.",
  );

const MAX_FILE_KIB = (config.messageFileMaxBytes ?? DEFAULT_MESSAGE_FILE_MAX_BYTES) / 1024;

function fileSchema(inline: string) {
  return z
    .string()
    .min(1)
    .optional()
    .describe(
      `Absolute path of a UTF-8 file whose contents are sent as the ${inline}, byte for byte — no ` +
        `trimming or normalisation. Instead of \`${inline}\`, for large prepared text you should not ` +
        `have to re-type. Capped at ${MAX_FILE_KIB} KiB (messageFileMaxBytes). The turn records ` +
        "prompt_source {path, sha256, bytes} so delivery can be checked against the file. persona, " +
        "context and output_schema still add their own text around it, as they do for an inline message.",
    );
}

const STRIP_TRAILING_NEWLINE_SCHEMA = z
  .boolean()
  .optional()
  .describe("With a file: drop one trailing newline (\\n or \\r\\n) from it. Default false.");

/** The message body from exactly one of an inline string and a file, read before anything is spawned or sent. */
function messageBody(
  names: [inline: string, file: string],
  inline: string | undefined,
  file: string | undefined,
  strip: boolean | undefined,
): { text: string; source?: PromptSource } {
  if (inline !== undefined && file !== undefined) throw new Error(`give either ${names[0]} or ${names[1]}, not both`);
  if (file !== undefined) {
    return readMessageFile(file, config.messageFileMaxBytes ?? DEFAULT_MESSAGE_FILE_MAX_BYTES, strip);
  }
  if (inline === undefined) throw new Error(`${names[0]} or ${names[1]} is required`);
  return { text: inline };
}

const RUN_ID_SCHEMA = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Creation-time only. Any id you choose for one run of your plan. agent_status(run_id) later " +
      "lists every agent tagged with it — live, resumable or stopped, including after a hub " +
      "restart — with each one's last finished reply.",
  );

/**
 * The last finished turn as the turn-end marker recorded it, so a run can be reported on
 * without resuming its agents. Shaped like replyFields for a live agent.
 */
function lastTurnOnDisk(agentId: string) {
  let t: Record<string, any>;
  const primary = path.join(config.stateDir, agentId, "latest.json");
  try {
    t = JSON.parse(fs.readFileSync(primary, "utf8"));
  } catch {
    const archivedDir = registry.store.find(agentId, { includeStopped: true })?.archived_dir;
    if (!archivedDir) return null;
    try {
      t = JSON.parse(fs.readFileSync(path.join(archivedDir, "latest.json"), "utf8"));
    } catch {
      return null;
    }
  }
  const corrected = typeof t.original_text === "string";
  return {
    turn_index: t.turn_index,
    stop_reason: t.stop_reason,
    ended_at: t.ended_at,
    reply: corrected ? t.original_text : (t.text ?? ""),
    ...(corrected ? { correction_reply: t.text, corrections: t.turn_index - t.correction_of } : {}),
    ...("structured" in t ? { structured: t.structured, structured_error: t.structured_error } : {}),
    error: t.error ?? null,
  };
}

/** Every agent tagged with `runId`, read from the store and the turn files; nothing is resumed. */
function describeRun(runId: string) {
  const agents = registry.store.byRun(runId).map((r) => {
    const live = registry.list().find((a) => a.id === r.agent_id);
    return {
      agent_id: r.agent_id,
      name: r.name,
      provider: r.provider,
      model: live?.model ?? r.model,
      state: live?.state ?? (r.stopped_at ? "stopped" : "resumable"),
      live: Boolean(live),
      ...(!live && !r.stopped_at && r.rate_limited ? { rate_limited: r.rate_limited } : {}),
      ...(r.worktree ? { worktree: { path: r.worktree.path, branch: r.worktree.branch } } : {}),
      turns: live?.totalTurns ?? r.turns ?? 0,
      created_at: r.created_at,
      updated_at: r.updated_at,
      ...(r.stopped_at ? { stopped_at: r.stopped_at } : {}),
      last_turn: lastTurnOnDisk(r.agent_id),
    };
  });
  return {
    run_id: runId,
    agents,
    ...(agents.length ? {} : { note: `no agents are tagged with run_id "${runId}" in ${config.stateDir}` }),
  };
}

/** Read the context before spawning, so a missing file costs no adapter process. */
function readContext(spec: z.infer<typeof CONTEXT_SCHEMA>, cwd: string | undefined): LoadedContext | undefined {
  return spec ? loadContext(spec, cwd ?? process.cwd(), (ref) => registry.find(ref)) : undefined;
}

const PROJECT_CONTEXT_SCHEMA = z
  .boolean()
  .optional()
  .describe(
    "Project context (docs/project-context.md): on by default, a new agent whose cwd is inside a project (a folder with " +
      "AGENTS.md or .agent-hub/project.md) starts with those instructions and the knowledge folder's index. false skips it.",
  );

/** The project instructions and knowledge index for a new agent, noted on the run so agent_status can show what was applied. */
function applyProjectContext(run: AgentRun, cwd: string | undefined, enabled: boolean | undefined): string {
  if (enabled === false) return "";
  try {
    const p = loadProjectContext(cwd ?? process.cwd());
    if (!p) return "";
    run.projectContext = describeProjectContext(p);
    return p.prefix;
  } catch (e) {
    run.projectContext = { error: e instanceof Error ? e.message : String(e) };
    return "";
  }
}

/** A plain fix line when the provider's CLI is missing or signed out; never blocks the start. */
async function signinWarning(provider: string | undefined): Promise<{ signin_warning?: Signin }> {
  const s = await signinOf(provider ?? config.defaultProvider).catch(() => null);
  return s && !s.ok ? { signin_warning: s } : {};
}

const EFFORT_DESCRIPTION =
  'Reasoning/thinking level, where the provider exposes it as a separate setting (Claude: default|low|medium|high|xhigh|max; Antigravity: low|medium|high). Codex instead carries it inside the model id, e.g. "gpt-6-astra[high]" — passing effort there is ignored. agent_models lists what a provider offers.';

/**
 * Merge the discussion-mode preset with an explicit reasoning level. Options the
 * provider does not offer are dropped when the session starts, not here, since only
 * the live adapter knows what it supports.
 */
function buildConfigOptions(
  chat: boolean | undefined,
  effort: string | undefined,
): Record<string, string | boolean> | undefined {
  const options: Record<string, string | boolean> = {
    ...(chat ? CHAT_CONFIG_OPTIONS : {}),
    ...(effort ? { effort } : {}),
  };
  return Object.keys(options).length ? options : undefined;
}

/**
 * Whether agents dispatched from this hub can orchestrate agents of their own, and why
 * not when they cannot — a parent that has to fall back to dispatching everything itself
 * should be able to read the reason rather than infer it from missing tools.
 */
function describeOrchestrationPolicy() {
  const refusal = orchestrationRefusal(config, "auto");
  return {
    hub_depth: config.hubDepth,
    max_nesting_depth: config.maxNestingDepth,
    available: !refusal,
    how: refusal ?? "agent_dispatch(..., orchestration: true) — off by default, needs permission_mode auto or ask.",
  };
}

/** What the parent needs to know about a child that was handed the hub's own tools. */
function describeOrchestration(run: AgentRun) {
  if (!run.orchestration) return {};
  return {
    orchestration_tools: {
      server: ORCHESTRATION_SERVER_NAME,
      depth: config.hubDepth + 1,
      state_dir: nestedStateDir(config, run.id),
      note:
        "This agent can call agent_dispatch/agent_ask itself. The agents it starts are private " +
        "to it, are not listed here, and stop when it stops. It cannot nest another level.",
    },
  };
}

/** ACP carries no system-prompt field, so a persona rides in front of turn 1. */
function withPersona(prompt: string, persona?: string) {
  if (!persona) return prompt;
  return `Your role in this conversation: ${persona}\n\nStay in that role for the rest of the conversation.\n\n---\n\n${prompt}`;
}

// ---------------------------------------------------------------------------
// 1. dispatch
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_dispatch",
  {
    title: "Dispatch an AI agent",
    description:
      "Start a new external AI agent session with an initial prompt and return its agent_id. " +
      "Use this for work you hand off (build, review, research) and collect with agent_wait; use agent_ask " +
      "to converse. Optionally pick provider (codex | claude | claude-2 | antigravity | cursor | gemini | any " +
      "configured), model, and reasoning variant (e.g. 'gpt-5.6-sol[high]'). Give it a `name` to address it by " +
      "that name afterwards. Other options: agent_type (named preset), context (seed files/text/another agent's " +
      "history), tools (limit tool kinds), run_id (group agents into one run), output_schema (JSON result). " +
      "Set chat_mode=true for discussion/debate (no tool use, plan posture). By default the call " +
      "returns immediately and the agent runs in the background — block on agent_wait, poll " +
      "agent_status, or subscribe to the event bus (see agent_events). Set wait=true to block for " +
      "the first reply. For a conversation, prefer agent_ask. Set orchestration=true to let the " +
      "agent dispatch agents of its own, and isolation=\"worktree\" to give it a git worktree of " +
      "its own so parallel builders do not edit the same tree.",
    inputSchema: {
      prompt: z.string().min(1).optional().describe("Initial instruction for the agent. Or prompt_file."),
      prompt_file: fileSchema("prompt"),
      strip_trailing_newline: STRIP_TRAILING_NEWLINE_SCHEMA,
      provider: z
        .string()
        .optional()
        .describe("Provider key. Defaults to the configured default (codex)."),
      model: z
        .string()
        .optional()
        .describe("Model id including variant, e.g. 'gpt-5.6-sol[high]'. Use agent_models to list."),
      cwd: z
        .string()
        .optional()
        .describe("Working directory the agent operates in. Defaults to the server cwd."),
      name: z
        .string()
        .optional()
        .describe("Friendly handle. Every other tool accepts it in place of agent_id."),
      run_id: RUN_ID_SCHEMA,
      persona: z
        .string()
        .optional()
        .describe("Role to hold for the whole conversation, e.g. 'a skeptical staff engineer who argues against the proposal'."),
      effort: z.string().optional().describe(EFFORT_DESCRIPTION),
      chat_mode: z
        .boolean()
        .optional()
        .describe("Discussion mode: refuse tool calls and use the provider's plan posture. Use for debates."),
      permission_mode: z
        .enum(["auto", "deny", "ask"])
        .optional()
        .describe("auto = approve tool calls, deny = refuse them, ask = park them for agent_permission."),
      mcp_servers: z
        .array(z.record(z.any()))
        .optional()
        .describe("ACP McpServer entries to expose to the spawned agent."),
      orchestration: z
        .boolean()
        .optional()
        .describe(
          "Make this agent a sub-orchestrator: agent-hub's own tools (agent_dispatch, agent_ask, " +
            "agent_wait, ...) are exposed inside its session, so it can run builders and reviewers " +
            "of its own. Off by default. Needs permission_mode auto or ask. Its agents are private " +
            "to it and die with it, and it cannot nest a further level.",
        ),
      isolation: z.enum(["worktree"]).optional().describe(ISOLATION_DESCRIPTION),
      tools: TOOLS_SCHEMA,
      agent_type: AGENT_TYPE_SCHEMA,
      output_schema: OUTPUT_SCHEMA,
      context: CONTEXT_SCHEMA,
      project_context: PROJECT_CONTEXT_SCHEMA,
      wait: z.boolean().optional().describe("Block until the first turn completes."),
      timeout_s: z.number().min(1).max(3600).optional().describe("Timeout when wait=true. Default 300."),
    },
  },
  async (args, extra) => {
    let run: AgentRun;
    let def: AgentDefinition | undefined;
    let structured: ReturnType<typeof outputRequest>;
    let seed: LoadedContext | undefined;
    let body: ReturnType<typeof messageBody>;
    try {
      body = messageBody(["prompt", "prompt_file"], args.prompt, args.prompt_file, args.strip_trailing_newline);
      structured = outputRequest(args.output_schema);
      seed = readContext(args.context, args.cwd);
      def = definitionFor(args.agent_type, args.cwd);
      const chat = args.chat_mode ?? def?.chat_mode;
      run = await spawnAgent({
        provider: args.provider ?? def?.provider,
        model: args.model ?? def?.model,
        cwd: args.cwd,
        name: args.name,
        runId: args.run_id,
        permissionMode:
          args.permission_mode ??
          def?.permission_mode ??
          (chat || def?.allow_tools === false ? "deny" : undefined),
        mcpServers: args.mcp_servers,
        orchestration: args.orchestration ?? def?.orchestration,
        isolation: args.isolation ?? def?.isolation,
        tools: args.tools !== undefined ? toolKinds(args.tools) : def?.tools,
        configOptions: buildConfigOptions(chat, args.effort ?? def?.effort),
      });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    const seeded = seed ? renderContext(seed, run.acceptsEmbeddedContext) : undefined;
    const projectPrefix = applyProjectContext(run, args.cwd, args.project_context);
    try {
      const turn = run.startTurn(
        withPersona(projectPrefix + (seeded?.prefix ?? "") + body.text, args.persona ?? def?.persona),
        structured,
        seeded?.resources,
      );
      if (body.source) turn.promptSource = body.source;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const seedReport = {
      ...(await signinWarning(args.provider ?? def?.provider)),
      ...(seed ? describeContext(seed, run.acceptsEmbeddedContext) : {}),
      ...(body.source ? { prompt_source: body.source } : {}),
    };

    if (!args.wait) {
      return json({
        ...summary(run),
        ...describeDefinition(def),
        ...seedReport,
        ...describeOrchestration(run),
        available_models: run.availableModels.map((m) => m.modelId),
        note: "Agent is running. Use agent_wait to block for the reply, or agent_status to poll.",
      });
    }

    const stop = heartbeat(extra as never, () => `agent ${run.name ?? run.id.slice(0, 8)} is ${run.state}`);
    try {
      const result = await run.wait((args.timeout_s ?? 300) * 1000);
      return json({
        ...summary(run),
        ...describeDefinition(def),
        ...seedReport,
        ...describeOrchestration(run),
        timed_out: result === null,
        ...turnNotes(run, result?.turn ?? run.turns[run.turns.length - 1]),
        ...replyFields(run, result?.turn ?? run.turns[run.turns.length - 1]),
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// 2. ask — the conversation primitive
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_ask",
  {
    title: "Ask an agent and wait for the reply",
    description:
      "One call = one exchange. Sends a message to a named agent, blocks until it answers, and " +
      "returns just the reply text. If no agent with that name exists yet it is created first, so " +
      "a whole debate is a sequence of agent_ask calls with the same `agent` name — no ids to " +
      "thread, no separate dispatch/wait pair. This is the tool to use when you want to think " +
      "something through with another model: state your position, read the reply, form your own " +
      "response, ask again. Defaults to discussion mode (the agent argues instead of editing " +
      "files); pass allow_tools=true if you want it to actually inspect the repo.",
    inputSchema: {
      agent: z
        .string()
        .describe("Handle for this conversation partner, e.g. 'gpt' or 'critic'. Reused across calls."),
      run_id: RUN_ID_SCHEMA.describe(
        `${RUN_ID_SCHEMA.description} With run_id, \`agent\` is only matched against that run's ` +
          "agents, so a name reused from an earlier run starts a fresh agent instead of continuing it.",
      ),
      message: z.string().min(1).optional().describe("What to say to the agent this round. Or message_file."),
      message_file: fileSchema("message"),
      strip_trailing_newline: STRIP_TRAILING_NEWLINE_SCHEMA,
      persona: z
        .string()
        .optional()
        .describe("Only used when the agent is first created. e.g. 'a skeptical staff engineer'."),
      provider: z.string().optional().describe("Only used on creation. Defaults to codex."),
      model: z
        .string()
        .optional()
        .describe("Only used on creation, e.g. 'gpt-5.6-sol[high]' for a harder-thinking opponent."),
      cwd: z.string().optional().describe("Only used on creation."),
      effort: z.string().optional().describe(`Creation-time only. ${EFFORT_DESCRIPTION}`),
      allow_tools: z
        .boolean()
        .optional()
        .describe("Let the agent read/edit files instead of only discussing. Creation-time only."),
      orchestration: z
        .boolean()
        .optional()
        .describe(
          "Creation-time only. Expose agent-hub's own tools inside this agent's session so it can " +
            "dispatch agents of its own. Implies allow_tools, since a tool-denied agent could not " +
            "call them.",
        ),
      isolation: z.enum(["worktree"]).optional().describe(ISOLATION_DESCRIPTION),
      tools: TOOLS_SCHEMA.describe(
        "Creation-time only. Like agent_dispatch's `tools`; a non-empty list implies allow_tools.",
      ),
      agent_type: AGENT_TYPE_SCHEMA,
      output_schema: OUTPUT_SCHEMA,
      context: CONTEXT_SCHEMA,
      project_context: PROJECT_CONTEXT_SCHEMA,
      timeout_s: z.number().min(1).max(3600).optional().describe("Default 300."),
      include_reasoning: z.boolean().optional(),
    },
  },
  async (args, extra) => {
    let structured: ReturnType<typeof outputRequest>;
    let body: ReturnType<typeof messageBody>;
    try {
      body = messageBody(["message", "message_file"], args.message, args.message_file, args.strip_trailing_newline);
      structured = outputRequest(args.output_schema);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    let run: AgentRun | null = null;
    let created = false;
    let def: AgentDefinition | undefined;
    let seed: LoadedContext | undefined;
    let resumeError: string | undefined;
    try {
      run = await registry.findOrResume(args.agent, args.run_id);
    } catch (e) {
      // The provider no longer has the session. Starting over beats failing the call,
      // but the caller must be told the partner has lost its context.
      resumeError = e instanceof Error ? e.message : String(e);
    }

    if (!run) {
      try {
        seed = readContext(args.context, args.cwd);
        def = definitionFor(args.agent_type, args.cwd);
        const kinds = args.tools !== undefined ? toolKinds(args.tools) : def?.tools;
        const orchestration = args.orchestration ?? def?.orchestration;
        // A definition that names a tool-using permission mode is asking for tools.
        const allowTools =
          args.allow_tools ?? def?.allow_tools ?? (def?.permission_mode ? def.permission_mode !== "deny" : undefined);
        const tools = Boolean(allowTools || orchestration || kinds?.length);
        run = await spawnAgent({
          provider: args.provider ?? def?.provider,
          model: args.model ?? def?.model,
          cwd: args.cwd,
          name: args.agent,
          runId: args.run_id,
          permissionMode: tools ? (def?.permission_mode === "ask" ? "ask" : "auto") : "deny",
          orchestration,
          isolation: args.isolation ?? def?.isolation,
          tools: kinds,
          configOptions: buildConfigOptions(def?.chat_mode ?? !tools, args.effort ?? def?.effort),
        });
        created = true;
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }

    const seeded = seed ? renderContext(seed, run.acceptsEmbeddedContext) : undefined;
    const projectPrefix = created ? applyProjectContext(run, args.cwd, args.project_context) : "";
    const text = created
      ? withPersona(projectPrefix + (seeded?.prefix ?? "") + body.text, args.persona ?? def?.persona)
      : body.text;
    const warn = created ? await signinWarning(args.provider ?? def?.provider) : {};

    // agent_ask is one exchange = one turn; routing a busy target through steer would
    // splice this message into whatever turn is already in flight. Make the caller choose
    // deliberately instead (agent_send steer/interrupt, or agent_wait to just wait it out).
    if (run.state === "running") {
      return fail(
        `agent "${args.agent}" is mid-turn (busy). agent_ask will not inject into a running turn. ` +
          `Use agent_send(agent_id: "${run.id}", mode: "steer") or mode: "interrupt" to send a message ` +
          `into the in-flight turn deliberately, or agent_wait(agent_id: "${run.id}") to block until it's free.`,
      );
    }

    try {
      const turn = run.startTurn(text, structured, seeded?.resources);
      if (body.source) turn.promptSource = body.source;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    const stop = heartbeat(extra as never, () => `${args.agent} is ${run!.state}`);
    try {
      const result = await run.wait((args.timeout_s ?? 300) * 1000);
      const last = result?.turn ?? run.turns[run.turns.length - 1];
      return json({
        agent: args.agent,
        agent_id: run.id,
        created,
        ...warn,
        ...(created && run.projectContext ? { project_context: run.projectContext } : {}),
        ...describeDefinition(def),
        ...(seed ? describeContext(seed, run.acceptsEmbeddedContext) : {}),
        ...(body.source ? { prompt_source: body.source } : {}),
        ...(resumeError ? { resume_failed: resumeError } : {}),
        model: run.model,
        ...(run.worktree ? { worktree: { path: run.worktree.path, branch: run.worktree.branch } } : {}),
        ...(created && run.tools ? { tools: run.tools, tools_enforcement: run.toolsEnforcement } : {}),
        round: (last?.index ?? 0) + 1,
        timed_out: result === null,
        ...(run.state === "rate_limited" ? { state: run.state } : {}),
        ...turnNotes(run, last),
        ...replyFields(run, last),
        ...(args.include_reasoning ? { reasoning: last?.thought ?? "" } : {}),
        error: last?.error ?? run.error,
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// 3. transcript
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_transcript",
  {
    title: "Read an agent transcript",
    description:
      "Return the conversation of a dispatched agent: the whole transcript, just the latest reply, " +
      "just the turn list, or everything since a sequence number. mode='turns' is the debate record.",
    inputSchema: {
      agent_id: z.string().describe("Agent id, id prefix, or the name given at dispatch."),
      mode: z
        .enum(["latest", "full", "turns", "since"])
        .default("latest")
        .describe(
          "latest = last agent reply; full = every event; turns = per-turn summaries; since = events after since_seq.",
        ),
      since_seq: z.number().int().optional().describe("Required when mode='since'."),
      include_raw: z.boolean().optional().describe("Include raw ACP payloads. Verbose."),
      include_thoughts: z.boolean().optional().describe("Include reasoning chunks in 'latest'."),
    },
  },
  async (args) => {
    let run: AgentRun;
    try {
      run = await registry.resolve(args.agent_id);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    if (args.mode === "latest") {
      const last = run.turns[run.turns.length - 1];
      if (!last) return json({ agent_id: run.id, state: run.state, reply: null });
      return json({
        agent_id: run.id,
        name: run.name,
        state: run.state,
        turn_index: last.index,
        complete: Boolean(last.endedAt),
        stop_reason: last.stopReason,
        prompt: last.prompt,
        ...(last.promptSource ? { prompt_source: last.promptSource } : {}),
        ...replyFields(run, last),
        ...(args.include_thoughts ? { reasoning: last.thought } : {}),
        tool_calls: last.toolCalls,
        usage: last.usage,
        error: last.error,
      });
    }

    if (args.mode === "turns") {
      return json({
        agent_id: run.id,
        name: run.name,
        state: run.state,
        turns: run.turns.map((t) => ({
          index: t.index,
          prompt: t.prompt,
          ...(t.promptSource ? { prompt_source: t.promptSource } : {}),
          reply: t.text,
          stop_reason: t.stopReason,
          started_at: t.startedAt,
          ended_at: t.endedAt,
          tool_calls: t.toolCalls.length,
          usage: t.usage,
          error: t.error,
        })),
      });
    }

    if (args.mode === "since") {
      if (args.since_seq === undefined) return fail("since_seq is required when mode='since'");
      const events = run.events.filter((e) => e.seq > args.since_seq!);
      return json({
        agent_id: run.id,
        state: run.state,
        next_seq: events.length ? events[events.length - 1].seq : args.since_seq,
        events: renderTranscript(events, Boolean(args.include_raw)),
      });
    }

    return json({
      agent_id: run.id,
      state: run.state,
      dropped_events: run.dropped,
      events: renderTranscript(run.events, Boolean(args.include_raw)),
    });
  },
);

// ---------------------------------------------------------------------------
// 4. send / interrupt / steer
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_send",
  {
    title: "Send further instructions to an agent",
    description:
      "Continue the conversation with a running agent. mode='steer' injects the message into the " +
      "in-flight turn without killing it (the agent picks it up at its next step); mode='interrupt' " +
      "cancels the current turn first and then sends the message; mode='turn' requires the agent to " +
      "be idle (or rate_limited) and starts a fresh turn. If the agent is in a turn no orchestrator asked for (the " +
      "adapter's own turn after a background job ended, or a hub wake, follow-up or retry), mode='turn' waits for it " +
      "(up to timeout_s) instead of refusing as busy: outcome 'startedAfterAgentTurn', or 'queued' without wait. Queued " +
      "messages are sent in order, one turn each; agent_wait returns the reply to the last one. One that cannot be sent " +
      "(still queued after timeout_s, the turn it waited for failed, a pinned send no longer matches) is listed under " +
      "undelivered_sends in agent_status and agent_wait, and you are sent a failed notice. " +
      "Use agent_ask instead for a plain back-and-forth. With " +
      "mode='turn', expected_session_id and expected_completed_turns pin the send: it is refused " +
      "unless the agent is on that session with exactly that many turns taken, checked and reserved " +
      "atomically across every hub sharing the state dir. Refusals start with a code — " +
      "session_mismatch, turn_mismatch, busy, claim_pending, claim_failed — and send nothing." +
      (commsOn ? AGENT_SEND_COMMS_TEXT : ""),
    inputSchema: {
      // With the switch off this is main's schema, field for field: agent_id required, nothing added.
      agent_id: commsOn
        ? z
            .string()
            .optional()
            .describe("Agent id, id prefix, or name of an agent THIS hub started. Or `to` for any registered agent.")
        : z.string().describe("Agent id, id prefix, or name."),
      ...(commsOn
        ? {
            to: z
              .string()
              .optional()
              .describe(
                "Any registered agent, any provider: a name, name@provider, name@provider:account or session:<id>. Instead of agent_id.",
              ),
            reply_to: z
              .string()
              .optional()
              .describe("With `to`: the msg_id of a message you were sent, which this answers. Refused if it does not exist or was not sent to you."),
            notify_on: z
              .array(z.enum(SEND_NOTIFY))
              .optional()
              .describe("With `to`: which of the recipient's events come back to you as messages. Default: failure only; the reply arrives as a message anyway. turn_end and done are opt-in."),
            kind: z
              .enum(["question", "progress", "result", "blocker"])
              .optional()
              .describe("With `to`: what the message is. Default question (reply when reply_to is set)."),
            msg_id: z
              .string()
              .min(8)
              .optional()
              .describe(
                "With `to`: this send's idempotency key. Made for you if omitted and returned in the result. If a send ends 'unknown, msg_id X', send again with that id: it is stored once.",
              ),
          }
        : {}),
      message: z.string().min(1).optional().describe("Or message_file."),
      message_file: fileSchema("message"),
      strip_trailing_newline: STRIP_TRAILING_NEWLINE_SCHEMA,
      mode: z
        .enum(["steer", "interrupt", "turn"])
        .default("steer")
        .describe("steer = inject mid-turn, interrupt = cancel then send, turn = new turn (agent must be idle)."),
      output_schema: OUTPUT_SCHEMA.describe(
        "For the new turn this message starts (not with steer into a running turn). " + OUTPUT_SCHEMA.description,
      ),
      expected_session_id: z
        .string()
        .min(1)
        .optional()
        .describe("mode='turn' only. Refuse (session_mismatch) unless the agent is on this provider session."),
      expected_completed_turns: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          "mode='turn' only. Refuse (turn_mismatch) unless exactly this many turns have been sent on the " +
            "session — i.e. the new turn would get this index. A turn whose outcome is unknown counts as sent.",
        ),
      wait: z.boolean().optional().describe("Block until the agent finishes replying."),
      timeout_s: z.number().min(1).max(3600).optional().describe("Timeout when wait=true. Default 300."),
    },
  },
  async (rawArgs, extra) => {
    const args = rawArgs as typeof rawArgs & {
      to?: string;
      reply_to?: string;
      notify_on?: readonly (typeof SEND_NOTIFY)[number][];
      kind?: "question" | "progress" | "result" | "blocker";
      msg_id?: string;
    };
    if (args.to !== undefined) {
      if (args.agent_id !== undefined) return fail("pass either agent_id (an agent this hub started) or to (any registered agent), not both");
      let text: string;
      try {
        text = messageBody(["message", "message_file"], args.message, args.message_file, args.strip_trailing_newline).text;
        const client = await requireComms(sessionClient);
        return json(
          await sendByName(client, {
            from: hubSessionId,
            to: args.to,
            message: text,
            kind: args.kind,
            replyTo: args.reply_to,
            notifyOn: args.notify_on,
            msgId: args.msg_id,
          }),
        );
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
    if (args.agent_id === undefined) return fail("agent_id (an agent this hub started) or to (any registered agent) is required");

    let run: AgentRun;
    try {
      run = await registry.resolve(args.agent_id);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    const pinned = args.expected_session_id !== undefined || args.expected_completed_turns !== undefined;
    if (pinned && args.mode !== "turn") {
      return fail('expected_session_id and expected_completed_turns need mode: "turn"');
    }

    let body: ReturnType<typeof messageBody>;
    try {
      body = messageBody(["message", "message_file"], args.message, args.message_file, args.strip_trailing_newline);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const sourceReport: Record<string, unknown> = body.source ? { prompt_source: body.source } : {};

    let outcome = "startedNewTurn";
    // The whole call blocks for at most timeout_s: time spent queued counts against the wait for the reply.
    const callStart = Date.now();
    const blockMs = (args.timeout_s ?? 300) * 1000;
    try {
      const structured = outputRequest(args.output_schema);
      if (structured && args.mode === "steer" && run.state === "running") {
        return fail(
          "output_schema applies to a new turn, and steer would splice this message into the one in " +
            'flight. Use mode: "interrupt" or wait for the agent and use mode: "turn".',
        );
      }
      let turn: Turn;
      if ((args.mode === "turn" || structured) && args.mode !== "interrupt" && run.mustQueue) {
        // The agent is in a turn nobody asked for (Claude's own turn after a background job ended, a wake, a
        // follow-up, a retry), or sends are already queued: this one joins the queue (first in, first out) instead of
        // being refused as busy. Each queued send is delivered in order, or its sender is told it was not.
        const own = run.ownTurnInFlight;
        const expect = { sessionId: args.expected_session_id, completedTurns: args.expected_completed_turns };
        const tagSource = (t: Turn) => {
          if (body.source) t.promptSource = body.source;
        };
        if (!args.wait) {
          const q = run.enqueueSend(body.text, { timeoutMs: blockMs, structured, expect, onStart: tagSource });
          q.started.catch(() => undefined); // reported through undelivered_sends and the sender's notice
          return json({
            ...summary(run),
            outcome: "queued",
            send_id: q.id,
            queue_position: q.position,
            ...(q.behindTurn !== undefined ? { queued_behind_turn: q.behindTurn } : {}),
            note:
              (own
                ? `The agent is in turn ${own.index}, which ${own.selfStarted ? "it started by itself" : "the hub started"}. `
                : "Earlier messages are queued or running. ") +
              `Your message is number ${q.position} in the queue and starts its own turn when the ones before it have ended (within timeout_s). ` +
              "agent_wait waits through those turns and returns the reply to the last queued message. If it cannot be sent, " +
              "agent_status and agent_wait list it under undelivered_sends and you are sent a failed notice.",
            ...sourceReport,
          });
        }
        // The caller waits: its whole call is bounded by timeout_s, and a caller that gives up takes the message back.
        const q = run.enqueueSend(body.text, { timeoutMs: blockMs, structured, expect, signal: (extra as { signal?: AbortSignal }).signal, reportFailure: false, onStart: tagSource });
        const started = await q.started;
        turn = started.turn;
        outcome = "startedAfterAgentTurn";
        sourceReport.waited_for_turns = started.waitedFor;
      } else if (args.mode === "interrupt") {
        turn = await run.cancelAndStart(body.text, structured);
      } else if (args.mode === "turn" || structured) {
        turn = run.startTurn(body.text, structured, undefined, {
          sessionId: args.expected_session_id,
          completedTurns: args.expected_completed_turns,
        });
      } else {
        ({ outcome, turn } = await run.steer(body.text));
      }
      // A steer spliced into a running turn is not that turn's prompt, so only a turn it began is tagged.
      if (body.source && outcome === "startedNewTurn") turn.promptSource = body.source;
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }

    if (!args.wait) return json({ ...summary(run), outcome, ...sourceReport });

    const stop = heartbeat(extra as never, () => `agent ${run.name ?? run.id.slice(0, 8)} is ${run.state}`);
    try {
      const result = await run.wait(Math.max(0, blockMs - (Date.now() - callStart)));
      return json({
        ...summary(run),
        outcome,
        ...sourceReport,
        timed_out: result === null,
        ...turnNotes(run, result?.turn ?? run.turns[run.turns.length - 1]),
        ...replyFields(run, result?.turn ?? run.turns[run.turns.length - 1]),
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// 4b. notify: be told about another agent's events (communication contract only)
// ---------------------------------------------------------------------------
if (commsOn) {
  server.registerTool(
    "agent_notify",
    {
      title: "Get notified about another agent's events",
      description: AGENT_NOTIFY_TEXT,
      inputSchema: {
        action: z.enum(["subscribe", "list", "cancel"]).default("subscribe"),
        agent: z
          .string()
          .optional()
          .describe("subscribe: the agent to watch, any provider: a name, name@provider[:account] or session:<id>."),
        events: z
          .array(z.enum(WATCH_EVENTS))
          .min(1)
          .optional()
          .describe("subscribe: which events to be told about. Default turn_end and done."),
        ttl_s: z.number().int().min(1).max(7 * 24 * 3600).optional().describe("subscribe: seconds until it expires. Default 12 hours."),
        subscription_id: z.string().optional().describe("cancel: the sub_id to remove."),
      },
    },
    async (args) => {
      try {
        const client = await requireComms(sessionClient);
        if (args.action === "list") return json(await client.listSubscriptions(hubSessionId));
        if (args.action === "cancel") {
          if (!args.subscription_id) return fail("subscription_id is required to cancel");
          const mine = (await client.listSubscriptions(hubSessionId)).subscriptions;
          if (!mine.some((s) => s.sub_id === args.subscription_id)) return fail("that is not one of your subscriptions");
          return json(await client.unsubscribe(args.subscription_id));
        }
        if (!args.agent) return fail("agent is required to subscribe");
        const out = await watchAgent(client, {
          subscriber: hubSessionId,
          agent: args.agent,
          events: args.events ?? ["turn_end", "done"],
          ttlS: args.ttl_s,
        });
        return json({
          ok: true,
          ...out,
          note:
            "Each event is delivered to you as a message, by wake if you are idle. Nothing polls. " +
            "A turn you start only because of a notice sends no notice back. Messages you send from it still count toward the chain's hop limit.",
        });
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    },
  );
}

// ---------------------------------------------------------------------------
// 5. status
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_status",
  {
    title: "Check agent status",
    description:
      "Report the state of one agent, or of every live agent when agent_id is omitted. States: " +
      "starting, idle, running, awaiting_permission, rate_limited (a usage limit stopped its last turn; agent_send " +
      "continues the same session after the reset shown in rate_limited.resets_at), completed, failed, stopped. A " +
      "turn that ended with the agent's background work still running carries warning: background_jobs_running. The list also " +
      "shows `resumable` agents: known from a previous hub process, reattachable with agent_resume. " +
      "With run_id, lists every agent dispatched with that run_id (live, resumable or stopped) and " +
      "each one's last finished turn, read from disk — nothing is resumed to answer.",
    inputSchema: {
      agent_id: z.string().optional().describe("Agent id or name. Omit to list all live agents."),
      run_id: z
        .string()
        .min(1)
        .optional()
        .describe("List the agents tagged with this run_id by agent_dispatch/agent_ask, with their last results."),
    },
  },
  async (args) => {
    if (args.run_id !== undefined) {
      if (args.agent_id) return fail("pass agent_id or run_id, not both");
      return json(describeRun(args.run_id));
    }
    if (!args.agent_id) {
      return json({
        state_dir: config.stateDir,
        default_provider: config.defaultProvider,
        providers: Object.keys(config.providers),
        signin: (await Promise.all(Object.keys(config.providers).filter((p) => SIGNIN_CHECKS[p]).map((p) => signinOf(p)))).filter(Boolean),
        setup: { ...describeSetup(setup), ...(setupIgnored.length ? { warnings: setupIgnored } : {}) },
        event_bus: bus ? bus.address : null,
        orchestration: describeOrchestrationPolicy(),
        build: await describeBuild(),
        adapter_updates: describeUpdates(),
        ...(orphanRecovery && Object.values(orphanRecovery).some((v) => v.length)
          ? { orphan_recovery: orphanRecovery }
          : {}),
        ...(registry.store.persistFailure()
          ? {
              state_not_persisted: registry.store.persistFailure(),
              warning:
                "the agent table could not be written, so agents recorded since then are only in " +
                "this hub's memory and could not be resumed after a restart",
            }
          : {}),
        agents: registry.list().map(summary),
        resumable: registry.resumable().map((r) => ({
          agent_id: r.agent_id,
          name: r.name,
          ...(r.run_id ? { run_id: r.run_id } : {}),
          provider: r.provider,
          session_id: r.session_id,
          ...(r.worktree ? { worktree: { path: r.worktree.path, branch: r.worktree.branch } } : {}),
          turns: r.turns,
          updated_at: r.updated_at,
          stopped: Boolean(r.stopped_at),
          ...(r.reaped_at && !r.stopped_at ? { reaped_at: r.reaped_at, reap_reason: r.reap_reason } : {}),
          ...(r.keep_alive ? { keep_alive: true } : {}),
          ...(r.rate_limited && !r.stopped_at ? { rate_limited: r.rate_limited } : {}),
        })),
        ...(registry.lastAdapterSweep && Object.values(registry.lastAdapterSweep.outcome).some((v) => v.length)
          ? { stale_adapter_sweep: registry.lastAdapterSweep }
          : {}),
      });
    }
    try {
      // A reaped agent is described from its record: a status check is no reason to start its process again.
      const reaped = registry.find(args.agent_id) ? undefined : registry.store.find(args.agent_id);
      if (reaped?.reaped_at) return json(describeReaped(reaped));
      return json(summary(await registry.resolve(args.agent_id)));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------
// 6. wait — the orchestrator's pause
// ---------------------------------------------------------------------------
/** One agent's agent_wait result: its latest turn, and whether the wait ran out first. */
function waitResult(
  run: AgentRun,
  result: TurnEndPayload | null,
  opts: { thoughts?: boolean; stderr?: boolean } = {},
) {
  const last = result?.turn ?? run.turns[run.turns.length - 1];
  return {
    agent_id: run.id,
    name: run.name,
    state: run.state,
    timed_out: result === null,
    turn_index: last?.index,
    stop_reason: last?.stopReason,
    ...turnNotes(run, last),
    ...replyFields(run, last),
    ...(opts.thoughts ? { reasoning: last?.thought ?? "" } : {}),
    tool_calls: last?.toolCalls ?? [],
    usage: last?.usage,
    error: last?.error ?? run.error,
    ...healthFields(run, opts.stderr === true),
    pending_permissions: [...run.pendingPermissions.values()].map((p) => ({
      request_id: p.requestId,
      options: p.options,
    })),
  };
}

server.registerTool(
  "agent_wait",
  {
    title: "Wait for one or several agents to reply",
    description:
      "Block until the agent finishes its current turn, then return the reply. This is how the " +
      "orchestrator pauses and is woken by the agent: the tool call returns the moment the agent " +
      "responds. Returns immediately with the last reply if the agent is already idle. On timeout " +
      "it returns timed_out=true and the agent keeps running — call again to keep waiting. Pass " +
      "agent_ids instead of agent_id to wait on several: mode='all' (default) returns every " +
      "result once the slowest finishes or the timeout runs out; mode='any' returns the first to " +
      "finish plus the ids still running.",
    inputSchema: {
      agent_id: z.string().optional().describe("Agent id or name. Give this or agent_ids."),
      agent_ids: z
        .array(z.string())
        .min(1)
        .optional()
        .describe("Several agent ids or names to wait on together. Give this or agent_id."),
      mode: z
        .enum(["all", "any"])
        .default("all")
        .describe("With agent_ids: all = wait for every agent, any = return when the first finishes."),
      timeout_s: z.number().min(1).max(3600).default(300).describe("Max seconds to block. Default 300."),
      include_thoughts: z.boolean().optional(),
      include_adapter_stderr: z
        .boolean()
        .optional()
        .describe("Add the adapter's recent stderr (secrets redacted) to a stalled or failed agent's result."),
    },
  },
  async (args, extra) => {
    const opts = { thoughts: args.include_thoughts, stderr: args.include_adapter_stderr };
    // The client cancelled the call (or its connection closed): stop waiting and free the timer.
    const cancelled = (extra as { signal?: AbortSignal }).signal;
    if ((args.agent_id === undefined) === (args.agent_ids === undefined)) {
      return fail("pass exactly one of agent_id or agent_ids");
    }

    if (args.agent_id !== undefined) {
      let run: AgentRun;
      try {
        run = await registry.resolve(args.agent_id);
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
      const stop = heartbeat(extra as never, () => runProgress(run));
      try {
        return json(waitResult(run, await run.waitForReply(args.timeout_s * 1000, cancelled), opts));
      } finally {
        stop();
      }
    }

    const runs: AgentRun[] = [];
    for (const ref of args.agent_ids!) {
      try {
        const run = await registry.resolve(ref);
        // Named twice (by name and by id, say): one wait, one result.
        if (!runs.includes(run)) runs.push(run);
      } catch (e) {
        return fail(`agent_ids: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    let done = 0;
    const stop = heartbeat(
      extra as never,
      () => `${done}/${runs.length} done` + runs.filter((r) => r.stalledSince).map((r) => `; ${runProgress(r)}`).join(""),
    );
    const timeoutMs = args.timeout_s * 1000;
    try {
      if (args.mode === "all") {
        const results = await Promise.all(
          runs.map(async (run) => {
            const r = await run.waitForReply(timeoutMs, cancelled);
            if (r) done += 1;
            return waitResult(run, r, opts);
          }),
        );
        return json({ mode: "all", done, timed_out: done < runs.length, results });
      }

      type Finisher = { run: AgentRun; r: TurnEndPayload } | null;
      const abort = new AbortController();
      let cancelDeadline: (() => void) | undefined;
      // A wait that times out must not win the race; only the shared deadline ends it empty.
      const finishers = runs.map((run) =>
        run.waitForReply(timeoutMs, abort.signal).then((r) => (r ? { run, r } : new Promise<Finisher>(() => undefined))),
      );
      // Wall clock, so a suspended machine cannot stretch the wait (see wallClockTimeout).
      const deadline = new Promise<Finisher>((resolve) => {
        cancelDeadline = wallClockTimeout(timeoutMs, () => resolve(null));
        if (cancelled?.aborted) resolve(null);
        else cancelled?.addEventListener("abort", () => resolve(null), { once: true });
      });
      const first = await Promise.race([...finishers, deadline]);
      cancelDeadline?.();
      abort.abort();
      if (first) done = 1;
      return json({
        mode: "any",
        timed_out: first === null,
        result: first ? waitResult(first.run, first.r, opts) : null,
        still_running: runs.filter((r) => r !== first?.run && !r.settled).map((r) => r.id),
      });
    } finally {
      stop();
    }
  },
);

// ---------------------------------------------------------------------------
// 7. events — how to be woken instead of polling
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_events",
  {
    title: "Event bus address and wake-up recipes",
    description:
      "Return the local event bus endpoints and the exact invocations that make this session wake " +
      "up when a background agent finishes, instead of polling for it. Call this once before " +
      "dispatching long-running agents you do not want to block on." +
      (commsOn
        ? " With AGENT_HUB_COMMS=1 the result also has `session_inbox`: a websocket that carries every message " +
          "addressed to THIS session (replies, agent_notify events), for sessions with no inbound channel of their own."
        : ""),
    inputSchema: {},
  },
  async () => {
    // With the contract on, a session with no bus still has an inbox: its own secret opens it, never the daemon token.
    const sessionInbox =
      hubInbox && sessionClient
        ? {
            session_inbox: {
              websocket: `${sessionClient.url.replace("http://", "ws://")}/v1/events?session_id=${encodeURIComponent(hubSessionId)}&token=${hubSecret}`,
              how: "Monitor({ws:{url}, persistent: true}) on this wakes the session when a peer's message or notice arrives.",
            },
          }
        : {};
    if (!bus) {
      return json({
        enabled: false,
        reason: "eventsPort is 0 or the port could not be bound; see server stderr.",
        ...sessionInbox,
      });
    }
    const wsUrl = bus.address.replace("http://", "ws://") + "/events";
    return json({
      enabled: true,
      address: bus.address,
      ...sessionInbox,
      endpoints: {
        websocket: wsUrl,
        long_poll: `${bus.address}/wait?agent_id=<id>&timeout_s=600`,
        inbound_webhook: `${bus.address}/notify`,
        recent: `${bus.address}/recent`,
      },
      recipes: {
        wake_on_every_agent: {
          how: "Arm once. Every finished turn from any agent becomes a notification that wakes this session.",
          tool: "Monitor",
          args: { ws: { url: wsUrl }, description: "agent turn completions", persistent: true },
        },
        wake_once_for_one_agent: {
          how: "Background Bash that exits when that agent replies; its completion notification wakes this session.",
          tool: "Bash",
          args: {
            command: `curl -sS "${bus.address}/wait?agent_id=<AGENT_ID>&timeout_s=1800"`,
            run_in_background: true,
          },
        },
        wake_from_an_external_system: {
          how: "POST any JSON here and it is republished to the websocket above.",
          curl: `curl -X POST ${bus.address}/notify -H 'content-type: application/json' -d '{"type":"external","message":"deploy finished"}'`,
        },
      },
      note:
        "Claude Code settings.json hooks fire on this session's own lifecycle and cannot be " +
        "triggered by an inbound webhook, so the websocket recipe above is the push path there. " +
        "An orchestrator that DOES accept inbound messages (OpenCode's `opencode serve` exposes " +
        "POST /session/:id/prompt_async) should use agent_wake instead — it needs no listener.",
    });
  },
);

// ---------------------------------------------------------------------------
// 8. wake — register an orchestrator that can be pushed into
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_wake",
  {
    title: "Register where finished turns should be pushed",
    description:
      (commsOn
        ? "Wake an orchestrator OUTSIDE the hub (not agent-to-agent: that is agent_send with `to` and agent_notify). "
        : "") +
      "Point completed agent turns at an orchestrator that accepts inbound messages, so it is " +
      "woken instead of polling. Use kind='opencode' with the base URL of `opencode serve` and a " +
      "session id: every turn end is POSTed to /session/:id/prompt_async and lands in that " +
      "session as a new message. kind='webhook' POSTs the same payload anywhere else. " +
      "Claude Code has no inbound channel — it can only listen outward, so there use " +
      "Monitor({ws:{url}}) from agent_events instead. action='list' shows registrations and the " +
      "last delivery result, which is where a misconfigured URL shows up. Registrations persist " +
      "across hub restarts and are shared by every hub using the same state directory. A failed " +
      "delivery is retried with backoff, then queued on disk and retried until it lands (see " +
      "`last_delivery` and `queued`), and an OpenCode server that restarted on a new port is found " +
      "again automatically — on the next turn end and at hub startup.",
    inputSchema: {
      action: z
        .enum(["register", "unregister", "list"])
        .default("list")
        .describe("list = show registrations and delivery results (default), register = add or replace one, unregister = remove by id."),
      id: z
        .string()
        .optional()
        .describe("Name for this registration. Defaults to 'default'. Required to unregister."),
      kind: z.enum(["opencode", "webhook"]).optional().describe("Required when registering."),
      url: z
        .string()
        .optional()
        .describe("opencode: base URL of `opencode serve`, e.g. http://127.0.0.1:4096. webhook: the full URL."),
      session_id: z.string().optional().describe("OpenCode session id to inject into. Required for kind='opencode'."),
      agent: z.string().optional().describe("OpenCode agent to attribute the injected message to."),
      model: z.string().optional().describe("OpenCode model override for the injected message."),
      only_agent_id: z.string().optional().describe("Only wake for this agent. Omit to wake for all."),
      token: z.string().optional().describe("Bearer token, if the target requires one."),
    },
  },
  async (args) => {
    if (!bus) return fail("the event bus is disabled (eventsPort is 0, or no port was free)");
    const id = args.id ?? "default";

    if (args.action === "list") {
      return json({
        bus: bus.address,
        targets: bus.listWake().map((t) => ({
          id: t.id,
          kind: t.target.kind,
          url: t.target.url,
          session_id: t.target.sessionId,
          only_agent_id: t.target.onlyAgentId,
          registered_at: t.target.registeredAt,
          last_delivery: t.last ?? "(nothing delivered yet)",
          queued: t.queued,
        })),
        ...(bus.wakeFailure()
          ? {
              not_persisted: bus.wakeFailure(),
              warning:
                "a wake-target write did not reach disk, so these registrations are only in this " +
                "hub's memory and will not survive a restart",
            }
          : {}),
      });
    }

    if (args.action === "unregister") {
      return bus.unregisterWake(id)
        ? json({ unregistered: id })
        : fail(`no wake target registered as "${id}"`);
    }

    if (!args.kind) return fail("kind is required when registering ('opencode' or 'webhook')");
    if (!args.url) return fail("url is required when registering");
    if (args.kind === "opencode" && !args.session_id) {
      return fail(
        "session_id is required for kind='opencode'. Get it from GET /session on your " +
          "`opencode serve` instance, or from the session you want woken.",
      );
    }

    const target: WakeTarget = {
      kind: args.kind,
      url: args.url,
      sessionId: args.session_id,
      agent: args.agent,
      model: args.model,
      onlyAgentId: args.only_agent_id,
      token: args.token,
      registeredAt: new Date().toISOString(),
    };
    bus.registerWake(id, target);
    return json({
      registered: id,
      target: {
        kind: target.kind,
        url: target.url,
        session_id: target.sessionId,
        agent: target.agent,
        model: target.model,
        only_agent_id: target.onlyAgentId,
        token: target.token ? "(set)" : undefined,
      },
      note:
        "Every completed turn will now be pushed to this target. Dispatch with wait:false and " +
        "stop polling. Check action='list' for delivery failures.",
    });
  },
);

// ---------------------------------------------------------------------------
// 9. update — keep the model catalogues current
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_update",
  {
    title: "Check for or install newer provider adapters",
    description:
      "Update the provider adapter packages so newer models become visible. " +
      "action='check' compares installed against the npm registry; action='apply' installs " +
      "the newest adapters. No restart is needed: the next agent spawned uses the new one. " +
      "Run agent_models afterwards to see what appeared. (The model list comes from the adapter, " +
      "so an out-of-date adapter hides models that already exist.)",
    inputSchema: {
      action: z.enum(["check", "apply"]).default("check").describe("check = report only, apply = install newest adapters."),
    },
  },
  async (args) => {
    if (args.action === "check") {
      updateReport = await checkForUpdates();
      return json(describeUpdates());
    }

    const before = updateReport?.packages ?? [];
    const result = await applyUpdates();
    updateReport = await checkForUpdates();
    const changed = result.updated.filter((u) => u.from !== u.to);
    // `outcome` is the honest answer: a timeout or a failed npm can still have moved some
    // versions, and must not be reported as a completed update.
    const note =
      result.outcome === "timeout"
        ? `npm did not finish within ${result.stillRunning?.afterMs} ms. It was left running rather than ` +
          "killed, because interrupting an install leaves node_modules half-written — so the update is " +
          "neither applied nor rolled back yet. Wait, then call agent_update(action: \"check\") again. " +
          "The install can outlive this hub."
        : result.outcome === "failed"
          ? "npm failed; nothing can be assumed about the versions listed above. See npm_output_tail."
          : changed.length
            ? "New adapters are live for the next agent spawned — no restart needed. Call " +
              "agent_models to see the refreshed catalogue."
            : "Everything was already current." + (before.length ? "" : " (No prior check to compare against.)");
    return json({
      ok: result.ok,
      outcome: result.outcome,
      ...(result.stillRunning ? { npm_still_running: result.stillRunning } : {}),
      ...(result.exitCode !== undefined && result.exitCode !== 0 ? { npm_exit_code: result.exitCode } : {}),
      changed: changed.length
        ? changed.map((u) => `${u.name}: ${u.from ?? "(absent)"} -> ${u.to ?? "(absent)"}`)
        : [],
      unchanged: result.updated.filter((u) => u.from === u.to).map((u) => `${u.name}@${u.to}`),
      now: describeUpdates(),
      note,
      npm_output_tail: result.output.slice(-600),
    });
  },
);

server.registerTool(
  "hub_version",
  {
    title: "Which hub build is running",
    description:
      "Report the build this hub process is running — version, git commit, build time — and whether " +
      "it is stale: a newer build is in dist/ than the one loaded, or its commit is behind origin/main. " +
      "Use it to check that a feature has been deployed before relying on it. Also reports what the " +
      "startup self-update did (startup_update). A stale hub picks up the new build when the client " +
      "reconnects the MCP server.",
    inputSchema: {
      fetch: z
        .boolean()
        .default(false)
        .describe("Fetch origin/main first (bounded to 15s) instead of comparing against the last fetch."),
    },
  },
  async (args) => json(await describeBuild({ fetch: args.fetch })),
);

// ---------------------------------------------------------------------------
// 10. resume — reattach to a provider session after a hub restart
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_resume",
  {
    title: "Resume an agent from its provider session",
    description:
      "Reattach to an agent's conversation after the hub restarted or the agent was stopped. " +
      "Agents are recorded on disk (<state_dir>/agents.json), so any tool given a lost agent's " +
      "name or id resumes it automatically; this tool is the explicit path, and the only one " +
      "that brings back an agent removed with agent_stop. Pass `agent` to resume a recorded " +
      "agent, or `session_id` + `provider` (+ `cwd`) to adopt any provider session id, e.g. " +
      "one listed under agent_status's `resumable` or in <state_dir>/<agent_id>/latest.json.",
    inputSchema: {
      agent: z.string().optional().describe("Name or agent_id of a recorded agent."),
      session_id: z.string().optional().describe("Provider session id to reattach to directly."),
      provider: z.string().optional().describe("Provider owning session_id. Defaults to the recorded one, then the default provider."),
      cwd: z.string().optional().describe("Working directory the session was created in."),
      name: z.string().optional().describe("Handle for the resumed agent when adopting a raw session_id."),
    },
  },
  async (args) => {
    try {
      // A failed run still sits in the registry but its process is gone: it is torn down and resumed below
      // (registry.resume), not reported as live.
      const found = args.agent ? registry.find(args.agent) : null;
      const live = found && found.state !== "failed" ? found : null;
      if (live) {
        const note =
          live.state === "rate_limited"
            ? live.rateLimit?.source !== "text"
              ? "Already live and held by a usage limit, on the same session with no pending claim. agent_send to it " +
                "(after the reset, if one is shown) continues the conversation; there is nothing to resume."
              : "Already live and held by what its error text calls a usage limit, on the same session. Its claim is kept " +
                "(pending_claim): check, agent_release_claim, then agent_send continues it; there is nothing to resume."
            : "Already live; nothing to resume.";
        return json({ ...summary(live), note });
      }

      const record = args.agent ? registry.store.find(args.agent, { includeStopped: true }) : undefined;
      let run: AgentRun;
      if (record) {
        run = await registry.resume(record, {
          ...(args.cwd ? { cwd: args.cwd } : {}),
          ...(args.provider ? { provider: args.provider } : {}),
        });
      } else if (args.session_id) {
        run = await spawnAgent({
          provider: args.provider,
          cwd: args.cwd,
          name: args.name ?? args.agent,
          resumeSessionId: args.session_id,
        });
      } else {
        return fail(
          args.agent
            ? `no recorded agent "${args.agent}". Pass session_id + provider to adopt a session directly.`
            : "pass `agent` (a recorded name or id) or `session_id` (+ provider)",
        );
      }
      return json({ ...summary(run), note: "Resumed. Continue with agent_ask/agent_send as before." });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------
// housekeeping — idle reaper, stale adapters, file cleanup, keep_alive
// ---------------------------------------------------------------------------
server.registerTool(
  "hub_housekeeping",
  {
    title: "Reap idle agents, clean up old worktrees and files",
    description:
      "The hub stops an idle agent's process after idleReapMs (default 30 minutes) to free memory; the agent keeps " +
      "its history and agent_send or agent_resume brings it back. The daemon removes old worktrees, profile mirrors, " +
      "temp files and turn logs at start and every few hours. This tool runs either by hand. action='cleanup' runs " +
      "the file cleanup (dry_run lists what would go and what is kept, and why); action='reap' runs the idle reaper " +
      "now (dry_run lists who would be stopped), and also ends adapters whose agent this hub no longer holds; " +
      "action='keep_alive' sets or clears keep_alive on an agent so the reaper never stops it. A worktree is removed " +
      "only when its agent is stopped and it has no uncommitted changes and no commits missing from a remote.",
    inputSchema: {
      action: z.enum(["cleanup", "reap", "keep_alive"]).describe("cleanup = files; reap = idle agents; keep_alive = set the flag."),
      dry_run: z.boolean().default(true).describe("List only, change nothing. Default true: pass false to act."),
      agent: z.string().optional().describe("For keep_alive: the agent's name or id."),
      on: z.boolean().default(true).describe("For keep_alive: true sets it, false clears it."),
      idle_minutes: z.number().min(0).optional().describe("For reap: the idle limit for this run, instead of the configured one."),
    },
  },
  async (args) => {
    try {
      if (args.action === "keep_alive") {
        if (!args.agent) return fail("keep_alive needs `agent`");
        const live = registry.find(args.agent);
        const record = live ? registry.store.find(live.id, { includeStopped: true }) : registry.store.find(args.agent, { includeStopped: true });
        if (!record) return fail(`no recorded agent "${args.agent}"`);
        registry.setKeepAlive(record.agent_id, args.on);
        return json({ agent_id: record.agent_id, name: record.name, keep_alive: args.on });
      }
      if (args.action === "reap") {
        const limitMs = args.idle_minutes !== undefined ? args.idle_minutes * 60_000 : undefined;
        if ((limitMs ?? config.idleReapMs ?? 0) <= 0) return json({ note: "the idle reaper is off (idleReapMs is 0); pass idle_minutes to run it once", reaped: [], kept: [] });
        const report = await registry.reapIdle({ dryRun: args.dry_run, limitMs });
        const adapters = args.dry_run ? undefined : await registry.sweepStaleAdapters();
        return json({ ...report, ...(adapters ? { stale_adapters: adapters } : {}) });
      }
      const report = await runCleanup({
        stateDir: config.stateDir,
        dryRun: args.dry_run,
        retentionDays: config.fileRetentionDays,
        hubHome: hubHomeFor(config.stateDir),
        spillDir: process.env.AGENT_HUB_SPILL_DIR,
      });
      return json({ ...report, summary: describeCleanup(report)[0] });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------
// 11. types — the named presets agent_type can pick from
// ---------------------------------------------------------------------------
server.registerTool(
  "agent_types",
  {
    title: "List agent definitions",
    description:
      "List the named agent definitions (presets) that agent_dispatch/agent_ask accept as " +
      "`agent_type`: Markdown files with YAML frontmatter in <cwd>/.agent-hub/agents, " +
      "~/.agent-hub/agents and <cwd>/.claude/agents, searched in that order — the first file " +
      "defining a name wins. Files that fail to parse are listed under `errors`.",
    inputSchema: {
      cwd: z.string().optional().describe("Project directory to search from. Defaults to the server cwd."),
    },
  },
  async (args) => {
    const cwd = args.cwd ?? process.cwd();
    const { definitions, errors } = loadDefinitions(cwd);
    return json({
      search_path: definitionDirs(cwd).map((d) => d.dir),
      definitions: definitions.map((d) => ({
        name: d.name,
        description: d.description,
        source: d.source,
        provider: d.provider,
        model: d.model,
        effort: d.effort,
        tools: d.tools,
        ...(d.ignored ? { ignored_fields: d.ignored } : {}),
      })),
      errors,
    });
  },
);

// ---------------------------------------------------------------------------
// Lifecycle / auth / model helpers
// ---------------------------------------------------------------------------
function triggerArchiveOffload(agentId?: string): void {
  if (!config.archiveDir || !config.archiveOnStop || config.hubDepth > 0) return;
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "migrate-runs.mjs");
  if (!fs.existsSync(script)) return;
  const args = [
    script,
    "--apply",
    "--state-dir",
    config.stateDir,
    "--archive-dir",
    config.archiveDir,
    "--worktree-age-hours",
    "0",
    "--run-age-days",
    "0",
  ];
  if (agentId) args.push("--only-agent", agentId);
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {
    // Non-fatal: nightly scheduled task will pick it up.
  }
}

server.registerTool(
  "agent_stop",
  {
    title: "Stop an agent",
    description:
      "Cancel any in-flight turn, close the ACP session, and terminate the adapter process. For an " +
      "agent dispatched with isolation: \"worktree\", the worktree and its branch are removed if the " +
      "agent changed nothing; otherwise they are kept and reported under `worktree`.",
    inputSchema: { agent_id: z.string().describe("Agent id or name.") },
  },
  async (args) => {
    try {
      const live = registry.find(args.agent_id);
      if (live) {
        await live.cancel().catch(() => undefined);
        const released = await registry.remove(live.id);
        triggerArchiveOffload(live.id);
        return json({ agent_id: live.id, name: live.name, state: "stopped", ...released });
      }
      // Lost in a restart: retiring the record is what keeps it from being auto-resumed.
      const record = registry.store.find(args.agent_id);
      if (!record) return fail(`unknown agent "${args.agent_id}"`);
      const released = await registry.retire(record);
      triggerArchiveOffload(record.agent_id);
      return json({ agent_id: record.agent_id, name: record.name, state: "stopped", ...released });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "agent_release_claim",
  {
    title: "Release a session's unresolved turn claim",
    description:
      "A turn whose outcome is unknown — the provider errored mid-turn, the adapter died, or the hub " +
      "exited during it — leaves its provider session claimed, and every new turn on that session is " +
      "refused with claim_pending so nothing is sent twice by accident; the refusal carries the likely " +
      "cause (a usage limit, an authentication failure) and the exact call to make. Once you have checked " +
      "what the provider actually did, release the claim with the claim_id shown as pending_claim in " +
      "agent_status. Nothing is sent. The unknown turn still counts toward expected_completed_turns.",
    inputSchema: {
      agent_id: z.string().describe("Agent id or name."),
      claim_id: z.string().min(1).describe("The pending claim's id, as agent_status reports it."),
    },
  },
  async (args) => {
    try {
      // Read the session from the record rather than resuming: releasing must not touch the provider.
      const live = registry.find(args.agent_id);
      const record = live ? undefined : registry.store.find(args.agent_id, { includeStopped: true });
      const sessionId = live?.sessionId || record?.session_id;
      if (!sessionId) return fail(`unknown agent "${args.agent_id}"`);
      const runningHere = registry.list().some((a) => a.sessionId === sessionId && !a.settled);
      const released = registry.claims.release(sessionId, args.claim_id, runningHere);
      return json({ agent_id: live?.id ?? record?.agent_id, session_id: sessionId, released });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "agent_permission",
  {
    title: "Resolve a parked permission request",
    description:
      "Answer a tool-call permission request that an agent running with permission_mode='ask' is " +
      "blocked on. Pass option_id to allow, or omit it to cancel the tool call.",
    inputSchema: {
      agent_id: z.string().describe("Agent id or name that is blocked (state awaiting_permission)."),
      request_id: z.string().describe("The pending request's id, as agent_status reports it."),
      option_id: z.string().optional().describe("Omit to deny/cancel."),
    },
  },
  async (args) => {
    try {
      const run = await registry.resolve(args.agent_id);
      const ok = run.resolvePermission(args.request_id, args.option_id ?? null);
      if (!ok) return fail(`no pending permission request "${args.request_id}" on agent ${run.id}`);
      return json(summary(run));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "agent_models",
  {
    title: "List models and auth methods for a provider",
    description:
      "Start a throwaway session against a provider to report its available models (including " +
      "reasoning variants), its authentication methods, and its capabilities. Also usable on a " +
      "live agent_id without spawning anything.",
    inputSchema: {
      provider: z.string().optional().describe("Provider key, e.g. codex, claude, claude-2. Defaults to the configured default."),
      agent_id: z.string().optional().describe("Inspect an existing agent instead of spawning one."),
      cwd: z.string().optional().describe("Working directory for the throwaway session. Defaults to the server cwd."),
    },
  },
  async (args) => {
    try {
      if (args.agent_id) {
        const run = await registry.resolve(args.agent_id);
        return json({
          provider: run.provider,
          agent_info: run.agentInfo,
          current_model: run.model,
          models: run.availableModels,
          config_options: describeConfigOptions(run),
          auth_methods: run.authMethods,
          capabilities: run.agentCapabilities,
        });
      }
      const run = await registry.spawn({ provider: args.provider, cwd: args.cwd, ephemeral: true });
      const payload = {
        provider: run.provider,
        agent_info: run.agentInfo,
        current_model: run.model,
        models: run.availableModels,
        config_options: describeConfigOptions(run),
        auth_methods: run.authMethods,
        capabilities: run.agentCapabilities,
        meta: run.agentMeta,
      };
      await registry.remove(run.id);
      return json(payload);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------
// Cross-CLI Session Relationship Registry & Parent/Child Messaging
// ---------------------------------------------------------------------------
// Cloud layer: summon a Claude cloud session (this replaced `node dist/cloud/cli.js summon`)
// ---------------------------------------------------------------------------
server.registerTool(
  "cloud_summon",
  {
    title: "Start a Claude cloud session",
    description:
      "Start a Claude cloud session (`claude --cloud`) on a checkout, as a lane of this hub. It runs on the account's own plan, so " +
      "it costs money: call it only when asked. Replies come back through the hub (session_inbox) when the callback is mcp; " +
      "callback none starts a bare session. dry_run returns the envelope and starts nothing. What a " +
      "provider still needs: `node dist/cloud/cli.js doctor`. Refused while remote.off exists.",
    inputSchema: {
      provider: z.enum(["claude", "antigravity"]).default("claude").describe("antigravity needs the labs layer."),
      task: z.string().min(1).describe("What the lane should do."),
      cwd: z.string().optional().describe("A checkout of the repository. Default: the hub's cwd."),
      account: z.string().optional().describe("main (default) or second."),
      environment: z.string().optional().describe("Cloud environment id, if the account needs one."),
      branch: z.string().optional(),
      callback: z.enum(["mcp", "relay", "none"]).optional().describe("How the lane reports back."),
      project: z.string().optional().describe("Repository identity for the remote allowlist; default: the checkout's origin."),
      dry_run: z.boolean().optional(),
    },
  },
  async (args) => {
    const cwd = args.cwd ?? process.cwd();
    if (!fs.existsSync(cwd)) return fail(`cwd does not exist: ${cwd}`);
    try {
      const result = await startCloudLane(
        { client: sessionClient ?? undefined, providers: cloudProviders() },
        {
          provider: args.provider,
          account: args.account,
          task: args.task,
          cwd,
          environmentId: args.environment,
          branch: args.branch,
          project: args.project,
          parentSessionId: hubSessionId,
          callback: args.callback,
          dryRun: args.dry_run,
        },
      );
      return result.ok ? json(result) : { ...json(result), isError: true };
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---------------------------------------------------------------------------
server.registerTool(
  "session_tree",
  {
    title: "Inspect the cross-CLI parent/child session tree",
    description:
      "Return the persistent parent/child session hierarchy (ancestors, siblings, and descendants) " +
      "for this session or a specified session_id across all CLIs on this machine.",
    inputSchema: {
      session_id: z.string().optional().describe("Session id to inspect. Defaults to this hub's session."),
    },
  },
  async (args) => {
    if (!sessionClient) return fail("session registry daemon is disabled or unavailable");
    try {
      const tree = await sessionClient.getTree(args.session_id ?? hubSessionId);
      return json(tree);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "session_list",
  {
    title: "List sessions across all CLIs",
    description:
      "Query the persistent cross-CLI session registry (Claude Code, Codex, Antigravity, Cursor, " +
      "OpenCode, and spawned ACP subagents) by status, cli_type, root_only, or run_id.",
    inputSchema: {
      status: z.string().optional().describe("Filter by status: active, idle, awaiting_reply, stopped, archived."),
      cli_type: z.string().optional().describe("Filter by CLI type, e.g. claude-code, codex, antigravity, acp-codex."),
      root_only: z.boolean().optional().describe("When true, return only top-level human sessions."),
      parent_session_id: z.string().optional().describe("Filter by direct parent_session_id."),
      run_id: z.string().optional().describe("Filter by run_id."),
      limit: z.number().int().min(1).max(500).optional().describe("Maximum sessions to return."),
    },
  },
  async (args) => {
    if (!sessionClient) return fail("session registry daemon is disabled or unavailable");
    try {
      const res = await sessionClient.listSessions(args);
      return json({ self_session_id: hubSessionId, ...res });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "session_inbox",
  {
    title: "Read inbound messages from subagents or parent sessions",
    description:
      "Read messages routed to this session (or a specified session_id) via the cross-CLI session " +
      "daemon, such as progress updates, blockers, questions, or results sent via parent_message.",
    inputSchema: {
      session_id: z.string().optional().describe("Defaults to this hub's session."),
      unread_only: z.boolean().optional().describe("Default true: return only unacknowledged messages."),
      ack: z.boolean().optional().describe("When true, mark returned messages as acknowledged."),
    },
  },
  async (args) => {
    if (!sessionClient) return fail("session registry daemon is disabled or unavailable");
    try {
      const targetId = args.session_id ?? hubSessionId;
      const { messages } = await sessionClient.getInbox(targetId, args.unread_only ?? true);
      if (args.ack) {
        await Promise.allSettled(messages.map((m) => sessionClient!.ackMessage(m.msg_id)));
      }
      return json({ session_id: targetId, messages });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "child_reply",
  {
    title: "Reply to a subagent message or send a message to a child session",
    description:
      "Deliver a reply to a subagent that messaged you (waking it if it called parent_message with " +
      "wait_for_reply: true) or send an instruction to a child session's inbox.",
    inputSchema: {
      to_session_id: z.string().min(1).describe("Target child session_id."),
      message: z.string().min(1).describe("Reply or instruction body."),
      reply_to_msg_id: z.string().optional().describe("msg_id being answered, to wake a waiting child."),
      kind: z.enum(["reply", "steer", "progress"]).optional().describe("Default: reply."),
    },
  },
  async (args) => {
    if (!sessionClient) return fail("session registry daemon is disabled or unavailable");
    try {
      if (args.reply_to_msg_id) {
        await sessionClient.ackMessage(args.reply_to_msg_id).catch(() => undefined);
      }
      const res = await sessionClient.sendMessage({
        from_session_id: hubSessionId,
        to_session_id: args.to_session_id,
        kind: args.kind ?? "reply",
        body: args.message,
        reply_to_msg_id: args.reply_to_msg_id ?? null,
      });
      return json(res);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "parent_message",
  {
    title: "Send a message to this session's parent",
    description:
      "When running inside a spawned subagent or nested sub-orchestrator, send a structured " +
      "update, question, blocker, or result back to the parent session.",
    inputSchema: {
      kind: z.enum(["progress", "question", "blocker", "result"]).default("progress").describe("What this message is. Default progress."),
      message: z.string().min(1).describe("Message body for the parent."),
      wait_for_reply: z.boolean().optional().describe("Block until the parent answers with child_reply. Default false."),
      timeout_s: z.number().int().min(1).max(1800).optional().describe("Timeout when wait_for_reply=true. Default 120."),
    },
  },
  async (args) => {
    if (!sessionClient) return fail("session registry daemon is disabled or unavailable");
    if (!config.parentSessionId) return fail("this hub is a top-level session and has no parent_session_id");
    try {
      const sent = await sessionClient.sendMessage({
        from_session_id: hubSessionId,
        to_session_id: config.parentSessionId,
        kind: args.kind,
        body: args.message,
      });
      if (!args.wait_for_reply) {
        return json({ ok: true, msg_id: sent.message.msg_id, to_session_id: config.parentSessionId, delivered: sent.delivered });
      }
      const waited = await sessionClient.waitForReply(sent.message.msg_id, args.timeout_s ?? 120);
      return json({
        ok: true,
        msg_id: sent.message.msg_id,
        to_session_id: config.parentSessionId,
        delivered: sent.delivered,
        timed_out: waited.timed_out,
        reply: waited.reply,
      });
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerResource(
  "session_tree_resource",
  "agent-hub://sessions/tree",
  { title: "Current session hierarchy tree", mimeType: "application/json" },
  async (uri) => {
    const data = sessionClient
      ? await sessionClient.getTree(hubSessionId).catch((e) => ({ error: String(e) }))
      : { error: "session registry daemon disabled" };
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] };
  },
);

server.registerResource(
  "session_inbox_resource",
  "agent-hub://sessions/inbox",
  { title: "Unread messages for this session", mimeType: "application/json" },
  async (uri) => {
    const data = sessionClient
      ? await sessionClient.getInbox(hubSessionId, true).catch((e) => ({ error: String(e) }))
      : { error: "session registry daemon disabled" };
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] };
  },
);

// ---------------------------------------------------------------------------

/** Connect to (or auto-start) the singleton cross-CLI SessionDaemon. */
async function startSessionClient(): Promise<SessionClient | null> {
  if (config.daemonUrl && config.daemonToken) {
    return new SessionClient(config.daemonUrl, config.daemonToken);
  }
  if (!config.daemonPort || config.daemonPort <= 0) return null;
  try {
    return await ensureDaemon({
      port: config.daemonPort,
      dbPath: config.sessionsDbPath!,
      tokenFile: config.daemonTokenFile!,
    });
  } catch (e) {
    console.error("[agent-hub] session daemon unavailable:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** Bind the event bus, walking a few ports if the preferred one is taken. */
async function startBus(): Promise<EventBus | null> {
  if (!config.eventsPort) return null;
  for (let port = config.eventsPort; port < config.eventsPort + 10; port++) {
    const candidate = new EventBus(
      port,
      "127.0.0.1",
      config.eventsToken,
      path.join(config.stateDir, "wake-targets.json"),
    );
    try {
      await candidate.start();
      return candidate;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== "EADDRINUSE") {
        console.error(`[agent-hub] event bus failed on port ${port}:`, e);
        return null;
      }
    }
  }
  console.error(
    `[agent-hub] event bus disabled: ports ${config.eventsPort}-${config.eventsPort + 9} are all in use.`,
  );
  return null;
}

/**
 * Runs after the transport is up, like the update check: reading the process table costs a
 * spawned tool (about 1.7 s on Windows), and recovering an earlier hub's leftovers is never
 * worth delaying this hub's first dispatch for. It costs nothing when there is nothing to
 * recover — no records, no process table read.
 */
async function recoverOrphansInBackground() {
  try {
    const outcome = await registry.recoverOrphanedAdapters();
    orphanRecovery = outcome;
    for (const a of outcome.stopped) {
      console.error(
        `[agent-hub] ended orphaned adapter pid ${a.pid} (agent ${a.agent_id}) left by a hub that ` +
          `was killed outright, with ${a.descendants} descendant process(es).`,
      );
    }
    for (const a of outcome.unproven) {
      console.error(`[agent-hub] left adapter pid ${a.pid} (agent ${a.agent_id}) alone: ${a.reason}`);
    }
    if (outcome.possible_orphan_children.length) {
      console.error(
        `[agent-hub] ${outcome.possible_orphan_children.length} process(es) look like children of an ` +
          "adapter that is itself already gone. They were not killed, because with the adapter dead " +
          "there is no way left to prove the pid was not reused: " +
          outcome.possible_orphan_children.map((c) => c.pid).join(", "),
      );
    }
  } catch (e) {
    console.error("[agent-hub] orphan recovery failed:", e);
  }
}

/**
 * Runs after the transport is up so a slow or offline registry can never delay or break
 * startup. A failed check leaves the report unknown rather than claiming freshness.
 */
async function checkAdaptersInBackground() {
  if (!config.updateCheck) return;
  try {
    updateReport = await checkForUpdates();
    if (!updateReport.outdated.length) return;

    console.error(
      `[agent-hub] newer provider adapters available: ${updateReport.outdated.join(", ")} — ` +
        `newer models may exist that this server cannot see. ` +
        (config.autoUpdate ? "installing (autoUpdate)..." : "run agent_update(action: \"apply\")."),
    );
    if (!config.autoUpdate) return;

    const result = await applyUpdates(ADAPTER_PACKAGES);
    updateReport = await checkForUpdates();
    const changed = result.updated.filter((u) => u.from !== u.to);
    console.error(
      result.outcome === "timeout"
        ? `[agent-hub] auto-update did not finish within ${result.stillRunning?.afterMs} ms; npm was left ` +
          "running, so the adapter tree may be part-way through an install."
        : result.outcome === "failed"
          ? "[agent-hub] auto-update failed; adapter versions are unchanged or partly applied."
          : changed.length
            ? `[agent-hub] adapters updated: ${changed.map((u) => `${u.name} ${u.from}->${u.to}`).join(", ")}`
            : "[agent-hub] auto-update made no changes.",
    );
  } catch (e) {
    console.error("[agent-hub] adapter update check failed:", e);
  }
}

async function main() {
  bus = await startBus();
  registry.setBus(bus);

  sessionClient = await startSessionClient();
  // The idle reaper and the stale adapter sweep run in every hub: each holds its own adapters.
  registry.startHousekeeping();
  // File cleanup normally runs in the shared daemon; a top-level hub without one runs it once itself.
  if (!sessionClient && config.hubDepth === 0) {
    void runCleanup({ stateDir: config.stateDir, retentionDays: config.fileRetentionDays, hubHome: hubHomeFor(config.stateDir), spillDir: process.env.AGENT_HUB_SPILL_DIR })
      .then((r) => console.error(`[agent-hub] cleanup: ${describeCleanup(r)[0]}`))
      .catch((e) => console.error("[agent-hub] cleanup failed:", e));
  }
  if (sessionClient && commsOn) {
    // Agents this hub holds can only be reached through the hub, so it serves their delivery channel.
    try {
      if ((await sessionClient.health()).comms) {
        hubInbox = new HubInbox((id) => registry.heldOrRevive(id), (m) => console.error(`[agent-hub] ${m}`));
        await hubInbox.start();
        registry.setInbox(hubInbox);
      } else {
        console.error("[agent-hub] comms is set up here but the running daemon started without it; stop the daemon so the next hub starts it with comms. Agent messaging stays off until then");
      }
    } catch (e) {
      console.error("[agent-hub] agent inbox unavailable:", e instanceof Error ? e.message : String(e));
    }
  }
  if (sessionClient) {
    await sessionClient
      .registerSession({
        session_id: hubSessionId,
        parent_session_id: config.parentSessionId ?? null,
        cli_type: config.clientCli ?? (config.hubDepth > 0 ? "nested-hub" : "mcp-client"),
        cwd: process.cwd(),
        status: "active",
        hub_pid: process.pid,
        host: os.hostname(),
        channel_type: bus ? "ws_monitor" : "mcp_poll",
        channel_endpoint: bus ? { events_url: bus.address } : null,
        // A hub started inside an agent (selfSessionId is set by the parent hub) is not that agent's
        // owner: it must not replace the owner's delivery channel on the agent's row.
        via_hub: config.selfSessionId !== undefined,
        ...(hubInbox ? { secret: hubSecret } : {}),
      })
      .catch((e) => console.error("[agent-hub] session registration failed:", e));
    registry.setSessionContext(sessionClient, hubSessionId);
  }

  // stdin close, stdin end and the transport's onclose all fire for one disconnect.
  let stopping: Promise<void> | undefined;
  const shutdown = () =>
    (stopping ??= (async () => {
      await registry.shutdown().catch(() => undefined);
      if (sessionClient && config.selfSessionId === undefined) {
        // (A nested hub leaves its agent's row to the hub that owns it.)
        await Promise.race([
          sessionClient.updateSession(hubSessionId, { status: "stopped" }).catch(() => undefined),
          new Promise((r) => setTimeout(r, 300)),
        ]);
      }
      await Promise.race([bus?.stop().catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
      await hubInbox?.stop().catch(() => undefined);
      process.exit(0);
    })());
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Closing the terminal sends SIGHUP on POSIX; on Windows, Ctrl+Break and closing the
  // console window arrive as SIGBREAK / SIGHUP. Windows SIGTERM is never delivered.
  process.on("SIGHUP", shutdown);
  if (process.platform === "win32") process.on("SIGBREAK", shutdown);
  // A stdio MCP server outlives nothing: when the client goes away its end of the pipe
  // closes, and without this the process lingers forever holding its event-bus port.
  // Orphans accumulated across sessions until the whole port range was exhausted.
  process.stdin.on("close", shutdown);
  process.stdin.on("end", shutdown);

  const transport = new StdioServerTransport();
  transport.onclose = () => void shutdown();
  await server.connect(transport);
  void checkAdaptersInBackground();
  void recoverOrphansInBackground();

  console.error(
    `[agent-hub] ready. providers=${Object.keys(config.providers).join(",")} ` +
      `default=${config.defaultProvider} state=${config.stateDir} ` +
      `events=${bus ? bus.address : "disabled"}`,
  );
}

main().catch((e) => {
  console.error("[agent-hub] fatal:", e);
  process.exit(1);
});
