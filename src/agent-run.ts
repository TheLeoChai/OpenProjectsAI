import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  client,
  ndJsonStream,
  type ClientContext,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type {
  AgentState,
  BackgroundJob,
  HubConfig,
  PendingPermission,
  PermissionMode,
  ProviderConfig,
  RateLimitInfo,
  TranscriptEvent,
  Turn,
} from "./types.js";
import type { WorktreeInfo } from "./worktree.js";
import { killTree, treeSpawnOptions } from "./process-tree.js";
import { descendantsOf, listProcesses, pidAlive, type ProcessTable } from "./process-table.js";
import { cmdInvocation, cmdLine } from "./win-cmd.js";
import {
  ASYNC_TASKS_CLIENT_META,
  BackgroundTasks,
  isAutonomousTurn,
  isTerminalState,
  signalOfUpdate,
  tapAsyncTaskUpdates,
  type AsyncTaskSignal,
} from "./background-wake.js";
import { sweepCrashedAdapterChildren, type AdapterOwners } from "./adapter-owners.js";
import {
  correctionPrompt,
  extractStructured,
  withOutputInstruction,
  type StructuredRequest,
} from "./structured.js";
import {
  ASKING_MODES,
  askPermissionModeFor,
  assessEnforcement,
  needsAskingMode,
  type ToolKind,
  type ToolsEnforcement,
} from "./tool-kinds.js";
import { TurnRefused, type TurnExpectation, type TurnGate } from "./claims.js";
import { wallClockTimeout } from "./wall-clock.js";
import { redactSecrets, redactedTail } from "./redact.js";
import {
  classifyProviderError,
  rateLimitResetAt,
  refusedBeforeRun,
  structuredRateLimit,
  type ProviderErrorKind,
} from "./provider-errors.js";
import { setupState } from "./setup-state.js";
import { defaultPolicyPath, evaluate, loadPolicy, type PolicyDecision } from "./policy/evaluate.js";
import { writeGrant } from "./azure/store.js";
import { OWNED_TOKEN_ENV, codexConfigExcludingToken, newOwnedToken } from "./policy/owned.js";
import { dshGateMissing, normalizeDshCwd, recordedDshCwd } from "./dsh.js";
import { agyHome, agyLiveRefusal, agyStrictOnlyRead, claudeConfigDir, claudeProfileMcpServers, dshMcpSettleMs, isAgyProvider, isClaudeProvider, isCodexProvider, isDshProvider, workerLaunchConfigAsync } from "./profile-mcp.js";

/** Windows requires cmd.exe to spawn a .cmd/.bat file at all (EINVAL otherwise). */
function needsCmd(command: string): boolean {
  return process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

/**
 * Assembling `undefined` into an env object stringifies it to "undefined", so an
 * inherited variable has to be deleted rather than overwritten to be truly absent.
 */
function buildEnv(cfg: ProviderConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(cfg.env ?? {}) };
  for (const key of cfg.unsetEnv ?? []) delete env[key];
  // The hub reports this agent's turns itself, so the vendor's own hooks (which inherit this environment) must not
  // register it a second time. An explicit marker: the vendor's entrypoint name is the same for a hand-started `claude -p`.
  env[HUB_OWNED_ENV] = "1";
  return env;
}

/** Set on every adapter the hub spawns; hooks/claude/lib.mjs skips a session that carries it. */
export const HUB_OWNED_ENV = "AGENT_HUB_OWNED_SESSION";

/**
 * `_meta` for session/new, resume and load. The Claude adapter spreads `_meta.claudeCode.options` into the Agent SDK
 * options. Without `strictMcpConfig` Claude Code adds every MCP server of the profile on its own, agent-hub included,
 * so a worker would start a second hub beside its uplink. Strict keeps Claude Code to what the hub passes, and the hub
 * passes the profile's servers itself, without any agent-hub (design rule 2, src/profile-mcp.ts). The adapter merges
 * `options.mcpServers` under the ACP list, so the uplink keeps its name.
 */
export function adapterSessionMeta(provider: string, cfg: ProviderConfig, cwd?: string): Record<string, unknown> | undefined {
  if (!isClaudeProvider(provider, cfg)) return undefined;
  const profile = claudeProfileMcpServers(claudeConfigDir(cfg), cwd).servers;
  const options: Record<string, unknown> = { strictMcpConfig: true };
  if (Object.keys(profile).length) options.mcpServers = profile;
  return { claudeCode: { options: { ...options, ...envClaudeOptions() } } };
}

/**
 * Extra Agent SDK options for every Claude session of this hub, from `OPENPROJECTS_CLAUDE_OPTIONS` (a JSON object, for
 * example `{"settingSources":["project"],"tools":["Read"]}`). Applied over the hub's own options, so it can narrow what a
 * session loads; the benchmark uses it to run hub agents in the same clean profile as its direct `claude -p` calls.
 * Unset, empty, not JSON, or not an object: nothing changes.
 *
 * Only options that narrow a session are honoured; every dropped key or flag gets a warning on stderr:
 * - `settings` keeps only `claudeMdExcludes` and `autoMemoryEnabled` (no permissions, hooks or anything else);
 * - `allowedTools` is dropped, since it widens auto-approval (`tools` is a restriction and stays);
 * - `mcpServers` is accepted only as an empty object (strict MCP);
 * - an `extraArgs` flag naming permission, dangerously, executable, settings, mcp-config, plugin-dir, add-dir or allowed is dropped.
 */
const CLAUDE_OPTIONS_ALLOWED = new Set(["settingSources", "tools", "mcpServers", "extraArgs", "settings"]);
const SETTINGS_ALLOWED = new Set(["claudeMdExcludes", "autoMemoryEnabled"]);
const FORBIDDEN_EXTRA_ARG = /permission|dangerously|executable|settings|mcp-config|plugin-dir|add-dir|allowed/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function warnDropped(what: string): void {
  process.stderr.write(`[agent-hub] AGENT_HUB_CLAUDE_OPTIONS: ignoring ${what}\n`);
}

export function envClaudeOptions(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const raw = env.AGENT_HUB_CLAUDE_OPTIONS;
  if (!raw) return {};
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isPlainObject(v)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(v)) {
    if (!CLAUDE_OPTIONS_ALLOWED.has(key)) {
      warnDropped(`"${key}" (only ${[...CLAUDE_OPTIONS_ALLOWED].join(", ")} are honoured)`);
    } else if (key === "extraArgs") {
      if (!isPlainObject(value)) continue;
      const args: Record<string, unknown> = {};
      for (const [flag, arg] of Object.entries(value)) {
        if (FORBIDDEN_EXTRA_ARG.test(flag)) warnDropped(`extraArgs "${flag}"`);
        else args[flag] = arg;
      }
      out.extraArgs = args;
    } else if (key === "settings") {
      if (!isPlainObject(value)) continue;
      const kept: Record<string, unknown> = {};
      for (const [name, setting] of Object.entries(value)) {
        if (SETTINGS_ALLOWED.has(name)) kept[name] = setting;
        else warnDropped(`settings "${name}"`);
      }
      out.settings = kept;
    } else if (key === "mcpServers") {
      if (isPlainObject(value) && Object.keys(value).length === 0) out.mcpServers = value;
      else warnDropped(`"mcpServers" (only an empty object is accepted)`);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Hub or agent-started turns in a row (wakes, follow-ups, the adapter's own) allowed without a turn from an orchestrator. */
const DEFAULT_WAKE_CHAIN = 3;

/** A running turn with no adapter output for this long is reported as stalled. */
const DEFAULT_STALL_AFTER_MS = 120_000;

/** The last thing that went wrong with an agent, kept after the state moves on. */
export interface LastError {
  kind: "auth_required" | "rate_limited" | "turn_failed" | "adapter_failed";
  message: string;
  at: string;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface StartOptions {
  provider: string;
  providerConfig: ProviderConfig;
  cwd: string;
  model?: string;
  mcpServers?: unknown[];
  /** This agent was given the hub's own tools and may orchestrate agents of its own. */
  orchestration?: boolean;
  /** The git worktree `cwd` lives in, when the agent was dispatched with isolation. */
  worktree?: WorktreeInfo;
  /** Tool-call kinds this agent may use. Unset means no allowlist. */
  tools?: ToolKind[];
  permissionMode: PermissionMode;
  /**
   * The policy every tool request is checked against (the next-phase design, section 1). Unset: the policy file when
   * the policy step is set up, else none. With a policy an `auto` agent is put in its asking mode, so the adapter sends
   * its tool calls here, and `auto` approves only what the policy allows.
   */
  policyFile?: string | null;
  /** The CLI behind the provider (`codex` for `codex-b`), registered with the adapter's ownership token. */
  vendor?: string;
  /** Tells the session daemon the adapter's ownership token, pid and vendor (src/policy/owned.ts); unset: no registration. */
  ownedRegistry?: { register: (token: string, adapterPid: number, vendor: string) => Promise<void>; forget: (token: string) => Promise<void> };
  maxEvents: number;
  name?: string;
  /** Caller-chosen id of the run (plan) this agent belongs to. */
  runId?: string;
  configOptions?: Record<string, string | boolean>;
  /** Keep a known agent_id, so a resumed agent answers to the id it had before. */
  id?: string;
  /** Reattach to this provider session instead of opening a new one. */
  resumeSessionId?: string;
  /** Turns already taken in a resumed session, so turn numbering (and turn files) continue. */
  priorTurns?: number;
  /** See HubConfig.stopTimeoutMs. */
  stopTimeoutMs?: number;
  /** Records this adapter's pid so a hard-killed hub's orphans can be found. */
  owners?: AdapterOwners;
  /** Where the filtered profile mirrors of this hub live (`<stateDir>/profiles`, src/profile-mcp.ts). */
  profileDir?: string;
  /** See HubConfig.stallAfterMs. */
  stallAfterMs?: number;
  /**
   * Wake the agent with the result when its own background task finishes while it is idle
   * (src/background-wake.ts). Defaults to on when comms is set up (src/setup-state.ts).
   * `graceMs` is how long to wait for the adapter to start a turn of its own before the hub does; `maxChain` (default 3)
   * caps wake turns in a row without a turn from an orchestrator, so an agent that always starts more background work
   * cannot loop; `retryMs` is the first delay before a wake the hub could not send is tried again (three tries, tripling).
   */
  backgroundWake?: boolean | { graceMs?: number; maxChain?: number; retryMs?: number };
  /** See HubConfig.backgroundJobsFollowUp. */
  backgroundJobsFollowUp?: boolean;
  /** See HubConfig.rateLimitRetry. */
  rateLimitRetry?: HubConfig["rateLimitRetry"];
  /**
   * Asks the provider itself whether a limit the error text reported is real (agy: `agy usage`, src/channels/antigravity.ts).
   * Confirmed, the limit counts like a structured one: its claim is released and it can be retried.
   */
  confirmRateLimit?: (model: string | undefined) => Promise<{ confirmed: boolean; resetsAt?: string; detail: string }>;
}

/** The usage or rate limit an agent is held by, and when the hub will try it again (rateLimitRetry). */
export interface RateLimitHold extends RateLimitInfo {
  /** When the hub's automatic retry is due, if one is scheduled. */
  retryAt?: string;
  /** Automatic retries sent since the last turn an orchestrator started. */
  retries: number;
}

/** Prompt of the one follow-up turn backgroundJobsFollowUp sends. */
export function backgroundFollowUpPrompt(jobs: BackgroundJob[]): string {
  return [
    jobs.length === 1
      ? "[agent-hub] Your turn ended while background work you started is still running:"
      : `[agent-hub] Your turn ended while ${jobs.length} pieces of background work you started are still running:`,
    ...jobs.map((j) => `- ${j.type ? `${j.type} ` : ""}"${j.label}"${j.outputFilePath ? ` (output: ${j.outputFilePath})` : ""}`),
    "Your reply is what the orchestrator takes as your result, so wait for this work in the foreground now (block on it; " +
      "do not start it again in the background), then report the real outcome.",
  ].join("\n");
}

/** Prompt of the continuation turn rateLimitRetry sends once a limit has reset. */
/** A send queued with enqueueSend. */
interface QueuedSend {
  id: string;
  text: string;
  queuedAt: string;
  deadline: number;
  /** Turns that ended while it waited. */
  waitedFor: number[];
  structured?: StructuredRequest;
  expect?: TurnExpectation;
  reportFailure: boolean;
  onStart?: (t: Turn) => void;
  resolve: (v: { turn: Turn; waitedFor: number[] }) => void;
  reject: (e: unknown) => void;
  cancelTimer: () => void;
}

/** A send the hub queued and then could not deliver. */
export interface UndeliveredSend {
  send_id: string;
  /** timeout: still queued after timeout_s; own_turn_failed: the turn it waited for failed; agent_unavailable: the agent failed or stopped; refused: its turn was refused when its time came (a pinned send that no longer matches). */
  code: "timeout" | "own_turn_failed" | "agent_unavailable" | "refused";
  reason: string;
  queued_at: string;
  failed_at: string;
  message_preview: string;
}

export function rateLimitRetryPrompt(provider: string): string {
  return (
    `[agent-hub] Your previous turn was stopped by a usage or rate limit of provider "${provider}", which should now ` +
    "have reset. Check what you had already done in that turn, then continue the task you were given and report the result."
  );
}

export interface SessionConfigOptionInfo {
  id: string;
  name?: string;
  description?: string | null;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: { value: string; name: string; description?: string | null }[];
}

export interface TurnEndPayload {
  agentId: string;
  turn: Turn;
  state: AgentState;
}

/**
 * One live conversation with one external agent, backed by a spawned ACP
 * adapter process. Owns the transcript, the turn state machine, and the
 * waiters that let an orchestrator block until the agent replies.
 */
export class AgentRun {
  readonly id: string;
  /** What the session daemon is told about this run's adapter (src/policy/owned.ts); unset without a policy. */
  private owned?: { token: string; pid: number; vendor: string; reg: NonNullable<StartOptions["ownedRegistry"]> };
  readonly createdAt = new Date().toISOString();
  readonly provider: string;
  readonly cwd: string;
  readonly name?: string;
  readonly runId?: string;
  readonly orchestration: boolean;
  readonly worktree?: WorktreeInfo;
  readonly tools?: ToolKind[];
  /** How far `tools` is guaranteed, decided once the session's modes are known. */
  toolsEnforcement?: ToolsEnforcement;
  /** What project context (instructions, knowledge index) the hub put before the first prompt; set by the hub. */
  projectContext?: Record<string, unknown>;
  /** What memory (src/memory) the hub gave this agent and when; set by the hub. */
  memory?: Record<string, unknown>;
  /** Text the next turn starts with, once: the memory block of an agent that was just resumed. Set by the registry. */
  pendingPrefix?: string;

  sessionId = "";
  model?: string;
  agentInfo: Record<string, unknown> = {};
  availableModels: { modelId: string; name: string; description?: string }[] = [];
  authMethods: { id: string; name: string; description?: string }[] = [];
  agentCapabilities: Record<string, unknown> = {};
  agentMeta: Record<string, unknown> = {};
  /** Provider-specific session settings (model, effort/thinking level, mode, ...). */
  configOptions: SessionConfigOptionInfo[] = [];

  state: AgentState = "starting";
  error?: string;
  /** Set when a turn or the adapter fails; survives a later turn that succeeds. */
  lastError?: LastError;
  /** Set while the agent is held by a usage or rate limit; cleared by the next turn that succeeds. */
  rateLimit?: RateLimitHold;
  lastActivityAt = this.createdAt;

  events: TranscriptEvent[] = [];
  turns: Turn[] = [];
  pendingPermissions = new Map<string, PendingPermission>();
  permissionMode: PermissionMode;
  /** The policy file this agent's tool requests are checked against, or null for none. */
  readonly policyFile: string | null;

  /** Fired every time a turn reaches a terminal state. */
  onTurnEnd?: (payload: TurnEndPayload) => void;
  /** Fired when a turn begins: from startTurn, or from a steer that found the agent idle and opened one. */
  onTurnStart?: () => void;
  /**
   * Fired for lifecycle events that are not a turn end: the adapter process died while no turn was in flight
   * (`failed`), or the agent is parked on a permission request a person has to answer (`waiting_input`).
   */
  onLifecycle?: (e: { event: "failed" | "waiting_input"; detail: string }) => void;
  /** Cross-hub reservation every new turn must take. Unset only for throwaway sessions. */
  gate?: TurnGate;

  private proc: ChildProcess | null = null;
  /** Set at spawn; records this adapter so a later hub can recover it. */
  private owners?: AdapterOwners;
  private ctx: ClientContext | null = null;
  private closeConnection: (() => void) | null = null;
  private seq = 0;
  private droppedEvents = 0;
  private readonly maxEvents: number;
  private waiters: ((r: TurnEndPayload | null) => void)[] = [];
  private activeTurn: Turn | null = null;
  private priorTurns: number;
  private readonly stopTimeoutMs: number;
  private readonly stallAfterMs: number;
  /** The newest adapter stderr, kept to explain a run that went quiet. */
  private stderrTail = "";
  /** How a failed turn ended: whether it provably never ran (see `refusedBeforeRun`), and what the error reads as. */
  private readonly failedTurns = new WeakMap<Turn, { neverRan: boolean; kind: ProviderErrorKind }>();
  /** Session updates and permission requests seen since the current claim's first prompt was sent (correction turns share it). */
  private turnActivity = 0;
  private readonly bgWake: { graceMs: number; maxChain: number; retryMs: number } | null;
  /** Wake turns in a row (the hub's re-prompts and the adapter's own) with no turn from an orchestrator between them. */
  private wakeChain = 0;
  private wakeRetries = 0;
  private firingWake = false;
  /**
   * Set while a steer or interrupt cancels the running turn: the turn that cancel frees belongs to its text. Without
   * it a message queued for the turn end takes the slot first and the steer text is refused and lost.
   */
  private cancelReserved = 0;
  private readonly background = new BackgroundTasks();
  private bgTimer: NodeJS.Timeout | null = null;
  /** The turn the adapter started on its own and has not yet reported finished. */
  private selfTurn: Turn | null = null;
  /**
   * Set when a tool call started background work (`run_in_background`) that the hub cannot follow to its end, because
   * the adapter's task reports are off (comms off). The idle reaper then keeps the agent for the life of this adapter:
   * the hub cannot tell when the work is done (review of PR #12, F3).
   */
  private untrackedBackground: string | null = null;
  /** The adapter's descendants right after it started (`pid:identity`): its CLI and MCP servers, not work. */
  private processBaseline: Set<string> | null = null;
  private readonly followUp: boolean;
  private readonly confirmRateLimit?: StartOptions["confirmRateLimit"];
  private readonly rlRetry: { fallbackMs: number; maxAttempts: number; graceMs: number } | null;
  private cancelRateLimitRetry: (() => void) | null = null;
  private firingRateLimitRetry = false;
  /** Turns the hub sent without an orchestrator: wakes, follow-ups, rate-limit retries. */
  private readonly hubTurns = new WeakSet<Turn>();
  /** Orchestrator sends waiting behind turns they cannot go before (enqueueSend), oldest first. */
  private sendQueue: QueuedSend[] = [];
  /** Turns that queued sends started. */
  private readonly queuedTurns = new WeakSet<Turn>();

  constructor(opts: StartOptions) {
    this.id = opts.id ?? randomUUID();
    this.priorTurns = opts.priorTurns ?? 0;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? 500;
    this.stallAfterMs = opts.stallAfterMs ?? DEFAULT_STALL_AFTER_MS;
    const bg = opts.backgroundWake ?? setupState().comms.on;
    const o = typeof bg === "object" ? bg : {};
    this.bgWake = bg ? { graceMs: o.graceMs ?? 3000, maxChain: o.maxChain ?? DEFAULT_WAKE_CHAIN, retryMs: o.retryMs ?? 5000 } : null;
    this.followUp = opts.backgroundJobsFollowUp === true;
    this.confirmRateLimit = opts.confirmRateLimit;
    const rl = opts.rateLimitRetry;
    const ro = typeof rl === "object" && rl ? rl : {};
    this.rlRetry = rl
      ? { fallbackMs: ro.fallbackMs ?? 15 * 60_000, maxAttempts: ro.maxAttempts ?? 3, graceMs: ro.graceMs ?? 60_000 }
      : null;
    this.provider = opts.provider;
    this.cwd = opts.cwd;
    this.model = opts.model;
    this.permissionMode = opts.permissionMode;
    this.policyFile = opts.policyFile !== undefined ? opts.policyFile : setupState().guardrails.on ? defaultPolicyPath() : null;
    this.maxEvents = opts.maxEvents;
    this.name = opts.name;
    this.runId = opts.runId;
    this.orchestration = opts.orchestration ?? false;
    this.worktree = opts.worktree;
    this.tools = opts.tools;
    // agy over ACP applies neither the person's deny rules nor the workspace's agent-hub filtering itself (R20-1, R20-2).
    if (opts.providerConfig && isAgyProvider(opts.provider, opts.providerConfig)) this.guardAgy(opts);
  }

  /**
   * Answer this worker's permission requests with agy's own rules (agyLiveRefusal). Chosen by the provider config, and
   * again by what the adapter calls itself in `initialize` (agy 1.5.25: "Antigravity ACP Server"), so an agy started
   * through a wrapper command under another provider name is guarded too (review of PR #14, L4).
   */
  private guardAgy(opts: StartOptions): void {
    if (this.vendorRefusal) return;
    const home = agyHome(opts.providerConfig?.env);
    this.vendorRefusal = (tc) => agyLiveRefusal(home, opts.cwd, tc);
    this.vendorDefaultAllows = (tc) => agyStrictOnlyRead(opts.cwd, tc);
  }

  /**
   * What the session updates said about each tool call, by id (bounded). dsh sends a permission request with only a
   * `toolCallId`: its title, kind and input are what the `tool_call` update said, so the policy reads them from here.
   */
  private readonly seenToolCalls = new Map<string, { title?: string; kind?: string; rawInput?: unknown; locations?: unknown }>();

  private noteToolCall(u: { toolCallId?: string; title?: string; kind?: string; rawInput?: unknown; locations?: unknown }): void {
    if (typeof u.toolCallId !== "string") return;
    const prev = this.seenToolCalls.get(u.toolCallId);
    this.seenToolCalls.delete(u.toolCallId);
    this.seenToolCalls.set(u.toolCallId, {
      title: u.title ?? prev?.title,
      kind: u.kind ?? prev?.kind,
      rawInput: u.rawInput ?? prev?.rawInput,
      locations: u.locations ?? prev?.locations,
    });
    if (this.seenToolCalls.size > 200) this.seenToolCalls.delete(this.seenToolCalls.keys().next().value as string);
  }

  /** A permission request's tool call with what the updates said about its id filled in where the request left it out. */
  private withSeenToolCall(tc: any): any {
    const seen = typeof tc?.toolCallId === "string" ? this.seenToolCalls.get(tc.toolCallId) : undefined;
    if (!seen) return tc;
    const out = { ...tc };
    for (const k of ["title", "kind", "rawInput", "locations"] as const) if (out[k] === undefined && seen[k] !== undefined) out[k] = seen[k];
    return out;
  }

  /** Why the vendor's own rules refuse a permission request the adapter asks the hub about, in every permission mode. */
  private vendorRefusal?: (toolCall: unknown) => string | null;
  /** A request the vendor asks about only because the hub made it ask (agy `strict`), and its default allowed. */
  private vendorDefaultAllows?: (toolCall: unknown) => boolean;

  // ---------------------------------------------------------------- lifecycle

  async start(opts: StartOptions): Promise<void> {
    // Node refuses to exec .cmd/.bat directly since the CVE-2024-27980 fix (npx.cmd,
    // cursor-agent.cmd), so those go through cmd.exe. Build and quote that command line
    // ourselves — `{shell: true}` with an args array only concatenates (DEP0190), and
    // cmd.exe would otherwise expand `%VAR%` in a provider's args and eat a trailing
    // backslash. See src/win-cmd.ts.
    // The profile's MCP servers reach the worker, but never a second agent-hub (design rule 2, src/profile-mcp.ts).
    let leftMirror: (() => void) | undefined;
    const launch = await workerLaunchConfigAsync(opts.provider, opts.providerConfig, (m) => console.error(`[agent-hub] ${m}`), opts.mcpServers ?? [], opts.profileDir, (r) => (leftMirror = r));
    // The last Codex worker out of a mirror takes its auth.json link with it (audit round 16, R16-6).
    const leaveMirror = () => {
      const r = leftMirror;
      leftMirror = undefined;
      r?.();
    };
    // The launch may have waited for another hub's mirror build; a stop (hub shutdown) in that time means no adapter is
    // started at all, so none is left running with nothing to end it.
    if (this.state === "stopped") {
      leaveMirror();
      throw new Error("stopped before its adapter started");
    }
    if (this.isDsh(opts) && (this.policyFile || this.permissionMode !== "auto")) {
      const missing = dshGateMissing({ ...process.env, ...(launch.env ?? {}) }, launch.args);
      if (missing) {
        leaveMirror();
        throw new Error(missing);
      }
    }
    const viaCmd = needsCmd(launch.command);
    const invocation = viaCmd
      ? cmdInvocation(cmdLine(launch.command, launch.args))
      : { command: launch.command, args: launch.args, options: {} };

    // With a policy, the adapter gets a token that proves to the daemon that a hook runs in this hub-started session
    // (src/policy/owned.ts): the inherited OPENPROJECTS_OWNED_SESSION=1 alone also reaches a CLI the agent runs by hand.
    const ownedToken = this.policyFile ? newOwnedToken() : null;
    const env = buildEnv(launch);
    // The dsh plugin tells the daemon this mode: with no policy set up, only a worker started in "auto" is let through.
    if (this.isDsh(opts)) env.AGENT_HUB_DSH_MODE = this.permissionMode;
    if (ownedToken) {
      env[OWNED_TOKEN_ENV] = ownedToken;
      // A Codex agent's tool shells do not get the token; its hooks do (W2).
      if (isCodexProvider(opts.provider, launch)) {
        const config = codexConfigExcludingToken(env.CODEX_CONFIG);
        if (config) env.CODEX_CONFIG = config;
      }
    }
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(invocation.command, invocation.args, {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
        ...invocation.options,
        ...treeSpawnOptions,
      });
    } catch (e) {
      leaveMirror(); // Nothing started, so no exit follows.
      throw e;
    }
    this.proc = proc;
    this.owners = opts.owners;
    if (ownedToken && proc.pid !== undefined) {
      // Without the registration the daemon treats the session as not hub-owned: stricter, never looser. It is not
      // awaited: the CLI needs seconds to start, and a hook that runs first is only refused (a Codex approval call).
      const reg = opts.ownedRegistry;
      if (reg) {
        this.owned = { token: ownedToken, pid: proc.pid, vendor: opts.vendor ?? opts.provider, reg };
        void this.registerOwned();
        proc.once("exit", () => void reg.forget(ownedToken).catch(() => undefined));
      }
    }
    // Recorded before anything can go wrong with the session: the record is what a later hub
    // uses to end this process if this one is killed outright.
    this.owners?.record(this.id, proc.pid, [invocation.command, ...invocation.args].join(" "));

    proc.stderr?.on("data", (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000);
    });
    proc.on("error", (e) => {
      if (proc.pid === undefined) leaveMirror(); // It never started, so no exit follows.
      this.fail(`adapter process error: ${e.message}`);
    });
    proc.on("exit", (code, signal) => {
      leaveMirror();
      const exitedAt = new Date();
      if (this.state !== "stopped") {
        this.fail(
          `adapter process exited (code=${code} signal=${signal}). stderr tail: ${redactedTail(this.stderrTail, 800)}`,
        );
        // It exited on its own, so nothing ran to take its children with it: on Windows
        // taskkill can no longer link them to a dead parent.
        void this.sweepOrphanedChildren(proc.pid, exitedAt);
      }
      this.owners?.release(this.id, proc.pid);
    });

    // Background tasks are tracked for every agent, wake or not: a turn that ends with them still running is reported
    // as such (background_jobs_running).
    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      tapAsyncTaskUpdates(Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>),
    );

    const app = client({ name: "openprojects" })
      .onNotification(CLIENT_METHODS.session_update, (c: { params: SessionNotification }) => {
        this.handleSessionUpdate(c.params);
      })
      .onRequest(
        CLIENT_METHODS.session_request_permission,
        (c: { params: RequestPermissionRequest }) => this.handlePermission(c.params),
      );

    const ready = deferred<void>();
    const hold = deferred<void>();
    this.closeConnection = () => hold.resolve();

    void app
      .connectWith(stream, async (ctx) => {
        this.ctx = ctx;
        try {
          const init = (await ctx.request(AGENT_METHODS.initialize, {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              _meta: ASYNC_TASKS_CLIENT_META,
            },
          } as never)) as Record<string, any>;

          this.agentInfo = init.agentInfo ?? {};
          if (/antigravity/i.test(String(this.agentInfo?.name ?? ""))) this.guardAgy(opts);
          this.agentCapabilities = init.agentCapabilities ?? {};
          this.agentMeta = init._meta ?? {};
          this.authMethods = (init.authMethods ?? []).map((m: any) => ({
            id: m.id,
            name: m.name,
            description: m.description,
          }));

          const session = opts.resumeSessionId
            ? await this.reattach(ctx, opts)
            : ((await ctx.request(AGENT_METHODS.session_new, {
                cwd: this.isDsh(opts) ? normalizeDshCwd(opts.cwd) : opts.cwd,
                mcpServers: (opts.mcpServers ?? []) as never,
                ...this.sessionMeta(opts),
              } as never)) as Record<string, any>);

          this.sessionId = opts.resumeSessionId ?? session.sessionId;
          // dsh connects its MCP servers after session/new returns; a prompt sent at once can run without their tools.
          if (opts.providerConfig && isDshProvider(opts.provider, opts.providerConfig) && (opts.mcpServers?.length ?? 0) > 0) {
            const wait = dshMcpSettleMs();
            if (wait > 0) {
              this.push("mcp_settle", `waiting ${wait} ms for dsh to connect its MCP servers`);
              await new Promise((r) => setTimeout(r, wait));
              if (this.state === "stopped") throw new Error("stopped before its MCP servers were connected");
            }
          }
          this.configOptions = (session.configOptions ?? []) as SessionConfigOptionInfo[];

          // Three shapes in the wild: Codex advertises a `models` block, the Claude
          // adapter publishes the choice as a `model` entry in `configOptions`, and
          // Antigravity (`agy acp`) publishes both — per-tier ids (`gemini-4-argon-high`)
          // in `models.availableModels` and base family ids (`gemini-4-argon`) in the
          // `model` config option alongside a `thought_level` option. Merge both when
          // both are present so either form can be listed and selected.
          const modelOption = this.findConfigOption("model");
          // dsh groups its choices by provider (`{group, name, options: [...]}`) and names each by a JSON array
          // (`["mock","mock-model"]`): the groups are flattened and the name is `<group>/<name>`.
          const fromOption = (modelOption?.options ?? []).flatMap((o: any) =>
            Array.isArray(o?.options)
              ? o.options.map((m: any) => ({ modelId: m.value, name: `${o.group ?? o.name}/${m.name}`, description: m.description ?? undefined }))
              : [{ modelId: o.value, name: o.name, description: o.description ?? undefined }],
          );
          if (session.models?.availableModels?.length) {
            const seen = new Set(session.models.availableModels.map((m: { modelId: string }) => m.modelId));
            this.availableModels = [
              ...session.models.availableModels,
              ...fromOption.filter((m) => !seen.has(m.modelId)),
            ];
            if (session.models.currentModelId) this.model = session.models.currentModelId;
          } else if (modelOption) {
            this.availableModels = fromOption;
            if (modelOption.currentValue) this.model = String(modelOption.currentValue);
          }

          if (opts.model) {
            // A resumed session already carries its model; a catalogue that has since moved
            // on must not make the whole conversation unrecoverable.
            if (opts.resumeSessionId) {
              await this.setModel(opts.model).catch((e) =>
                this.push("config_failed", `model: ${e instanceof Error ? e.message : String(e)}`),
              );
            } else {
              await this.setModel(opts.model);
            }
          }
          for (const [configId, value] of Object.entries(opts.configOptions ?? {})) {
            // Providers expose different settings, so skip rather than fail on one the
            // adapter has never heard of — Codex has no `effort` option, for instance,
            // because its reasoning level rides in the model id instead.
            const option = this.findConfigOption(configId);
            if (!option) {
              this.push("config_skipped", `${configId}: not offered by ${this.provider}`);
              continue;
            }
            await this.setConfigOption(option.id, value).catch((e) =>
              this.push("config_failed", `${configId}: ${e instanceof Error ? e.message : String(e)}`),
            );
          }

          // `ask` parks what the adapter sends, and a policy has to see what `auto` would approve: either way the
          // adapter must send its tool calls instead of approving them itself (the next-phase design, section 1).
          if (this.permissionMode === "ask" || (this.permissionMode === "auto" && this.policyFile)) await this.enterAskingMode(session);
          if (this.tools) await this.gateTools(this.tools);

          this.state = "idle";
          this.push(
            opts.resumeSessionId ? "session_resumed" : "session_started",
            `session ${this.sessionId} on ${this.provider}`,
            {
              agentInfo: this.agentInfo,
            },
          );
          ready.resolve();
        } catch (e) {
          ready.reject(e);
          return;
        }
        await hold.promise;
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e);
        this.fail(`connection closed: ${msg}`);
        ready.reject(e);
      });

    await ready.promise;
  }

  private isDsh(opts: StartOptions): boolean {
    return !!opts.providerConfig && isDshProvider(opts.provider, opts.providerConfig);
  }

  /** The cwd string dsh recorded for the session when it names this folder (session/list), else the folder written one way. */
  private async dshResumeCwd(ctx: ClientContext, opts: StartOptions): Promise<string> {
    const wanted = normalizeDshCwd(opts.cwd);
    if (!(this.agentCapabilities as { sessionCapabilities?: { list?: unknown } }).sessionCapabilities?.list) return wanted;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const list = (await ctx.request("session/list", (cursor ? { cursor } : {}) as never)) as { nextCursor?: string } | undefined;
        const hit = recordedDshCwd(list, opts.resumeSessionId!, wanted);
        if (hit) return hit;
        cursor = list?.nextCursor;
        if (!cursor) break;
      }
    } catch {
      // A list that fails is not a reason to fail the resume.
    }
    return wanted;
  }

  private sessionMeta(opts: StartOptions): { _meta?: Record<string, unknown> } {
    const meta = adapterSessionMeta(opts.provider, opts.providerConfig, opts.cwd);
    return meta ? { _meta: meta } : {};
  }

  /**
   * `session/resume` reattaches without replaying history; `session/load` replays it as
   * session updates. Prefer the quiet one, and use whichever the adapter advertises.
   */
  private async reattach(ctx: ClientContext, opts: StartOptions): Promise<Record<string, any>> {
    const caps = this.agentCapabilities as {
      loadSession?: boolean;
      sessionCapabilities?: { resume?: unknown };
    };
    const params = {
      sessionId: opts.resumeSessionId,
      cwd: this.isDsh(opts) ? await this.dshResumeCwd(ctx, opts) : opts.cwd,
      mcpServers: (opts.mcpServers ?? []) as never,
      ...this.sessionMeta(opts),
    };
    if (caps.sessionCapabilities?.resume) {
      return ((await ctx.request(AGENT_METHODS.session_resume, params as never)) ?? {}) as Record<string, any>;
    }
    if (caps.loadSession) {
      return ((await ctx.request(AGENT_METHODS.session_load, params as never)) ?? {}) as Record<string, any>;
    }
    throw new Error(`provider "${this.provider}" supports neither session/resume nor session/load`);
  }

  /**
   * `permission_mode: "ask"` parks the requests the adapter sends, so the adapter must send them: put this session (only
   * this one, not the profile) in a mode where it asks the client instead of approving by itself (Claude's `auto` or a
   * profile `defaultMode`, Codex's auto-review `agent`). Through the `mode` config option, else ACP `session/set_mode`.
   * An adapter that offers neither (agy, which asks by default) is left alone.
   */
  private async enterAskingMode(session: Record<string, any>): Promise<void> {
    const option = this.findConfigOption("mode");
    if (option) {
      const offered = (option.options ?? []).flatMap((o: any) => (Array.isArray(o?.options) ? o.options : [o])).map((o: any) => String(o?.value));
      const value = askPermissionModeFor(offered, option.currentValue === undefined ? undefined : String(option.currentValue));
      if (!value) return;
      await this.setConfigOption(option.id, value).catch((e) =>
        this.push("config_failed", `${option.id}: ${e instanceof Error ? e.message : String(e)}`),
      );
      return;
    }
    const modes = session?.modes as { availableModes?: { id: string }[]; currentModeId?: string } | undefined;
    const value = askPermissionModeFor((modes?.availableModes ?? []).map((m) => m.id), modes?.currentModeId);
    if (!value || !this.ctx) return;
    try {
      await this.ctx.request("session/set_mode", { sessionId: this.sessionId, modeId: value } as never);
      this.push("config_changed", `mode=${value}`);
    } catch (e) {
      this.push("config_failed", `mode: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Put the session into a mode where the adapter asks before edits, so excluded kinds
   * reach the permission handler at all, then record what the list can guarantee.
   */
  private async gateTools(tools: ToolKind[]): Promise<void> {
    let askingMode = false;
    if (needsAskingMode(tools)) {
      const option = this.findConfigOption("mode");
      const value = ASKING_MODES.find((v) => option?.options?.some((o) => o.value === v));
      if (option && value) {
        try {
          if (option.currentValue !== value) await this.setConfigOption(option.id, value);
          askingMode = true;
        } catch (e) {
          this.push("config_failed", `${option.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    this.toolsEnforcement = assessEnforcement(tools, this.provider, askingMode);
    this.push(
      "tools_allowlist",
      `${tools.join(",") || "(none)"} — ${this.toolsEnforcement.level}` +
        (this.toolsEnforcement.reasons ? `: ${this.toolsEnforcement.reasons.join("; ")}` : ""),
    );
  }

  /**
   * Match a config option by id, or failing that by category (adapters differ: Claude
   * names its reasoning level `effort`, while Antigravity names it `thought_level`).
   */
  findConfigOption(idOrCategory: string): SessionConfigOptionInfo | undefined {
    const aliases = idOrCategory === "effort" ? ["effort", "thought_level"] : [idOrCategory];
    for (const key of aliases) {
      const found =
        this.configOptions.find((o) => o.id === key) ??
        this.configOptions.find((o) => o.category === key);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * Bounded: a busy or hung adapter may never answer session/close, and it is killed either
   * way, so the polite close only gets `stopTimeoutMs` before the process tree is ended.
   *
   * Windows skips the polite close. taskkill finds descendants by parent pid, so an adapter
   * that exits once its session closes — or on EOF, hence closing the connection last —
   * would strand its own children before the kill could reach them. The kill there is
   * forceful anyway (no SIGTERM to handle), so the close bought nothing but that race.
   */
  /**
   * Tell the session daemon this run's adapter token (W3). At spawn, and again whenever the daemon forgot it (a restart).
   * Retried: a daemon that has just started, on a busy machine, may not be ready to read process ids at once.
   */
  async registerOwned(): Promise<void> {
    const o = this.owned;
    if (!o || this.state === "stopped" || !pidAlive(o.pid)) return;
    for (let attempt = 1; ; attempt++) {
      try {
        return await o.reg.register(o.token, o.pid, o.vendor);
      } catch (e) {
        if (attempt >= 3 || (this.state as string) === "stopped") return this.push("config_failed", `ownership registration: ${e instanceof Error ? e.message : String(e)}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  async stop(opts: { waitMs?: number } = {}): Promise<void> {
    this.state = "stopped";
    if (this.bgTimer) clearTimeout(this.bgTimer);
    this.bgTimer = null;
    this.clearRateLimitRetry();
    try {
      if (this.ctx && this.sessionId && process.platform !== "win32") {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          this.ctx
            .request<unknown, unknown>(AGENT_METHODS.session_close, { sessionId: this.sessionId })
            .catch(() => undefined),
          new Promise((r) => (timer = setTimeout(r, this.stopTimeoutMs))),
        ]);
        clearTimeout(timer);
      }
    } finally {
      this.flushWaiters(null);
      this.pumpQueue();
      if (this.proc) {
        await killTree(this.proc, opts.waitMs ?? this.stopTimeoutMs);
        // A caller that can wait (the reaper, agent_stop of a worktree agent) waits for the exit itself, up to waitMs.
        for (const end = Date.now() + (opts.waitMs ?? 0); !this.exited && Date.now() < end; ) await new Promise((r) => setTimeout(r, 50));
        // Review of PR #12, F7: the record goes only once the adapter has exited (the exit handler drops it then). One
        // that outlived the wait keeps it, so the stale adapter sweep can still end it.
        if (this.exited) this.owners?.release(this.id, this.proc.pid);
      }
      this.closeConnection?.();
    }
  }

  /**
   * Children of an adapter that crashed or exited by itself. Reported rather than silent,
   * because a left-behind child holds a model session and a lock on the agent's worktree.
   */
  private async sweepOrphanedChildren(pid: number | undefined, exitedAt: Date): Promise<void> {
    if (pid === undefined || process.platform !== "win32") return;
    try {
      const { killed, unproven } = await sweepCrashedAdapterChildren(
        pid,
        this.owners?.adapterStartedAt(pid) ?? null,
        exitedAt,
      );
      if (killed.length) {
        console.error(
          `[agent-hub] adapter for ${this.id} exited on its own; ended ${killed.length} ` +
            `child process(es) it left behind: ${killed.join(", ")}`,
        );
      }
      if (unproven.length) {
        console.error(
          `[agent-hub] adapter for ${this.id} exited on its own; left ${unproven.length} ` +
            `process(es) that could not be proven to be its children: ${unproven.join(", ")}`,
        );
      }
    } catch (e) {
      console.error(`[agent-hub] could not sweep children of the adapter for ${this.id}:`, e);
    }
  }

  private fail(message: string) {
    if (this.state === "stopped" || this.state === "failed") return;
    this.state = "failed";
    this.error = message;
    this.lastError = { kind: "adapter_failed", message, at: new Date().toISOString() };
    this.push("error", message);
    const t = this.activeTurn;
    // With a turn in flight the failure is that turn's end, reported as such; otherwise nothing else would say it.
    if (!t) this.onLifecycle?.({ event: "failed", detail: message });
    if (t) {
      t.error = message;
      t.endedAt = new Date().toISOString();
      t.stopReason = "failed";
      this.activeTurn = null;
      this.emitTurnEnd(t);
    } else {
      this.flushWaiters(null);
      this.pumpQueue();
    }
  }

  // ------------------------------------------------------------------- turns

  /**
   * Send a prompt and run the turn in the background. Returns as soon as the
   * turn is accepted; use `wait()` (or the turn-end hook) for the reply.
   */
  startTurn(text: string, structured?: StructuredRequest, resources?: unknown[], expect?: TurnExpectation): Turn {
    if (!this.ctx) throw new Error(`agent ${this.id} has no live connection`);
    if (!this.firingWake) this.wakeChain = 0;
    if (this.state === "running" || this.state === "awaiting_permission") {
      throw new TurnRefused("busy", `agent ${this.id} is mid-turn (${this.state}); use mode "steer" or "interrupt"`);
    }
    if (this.cancelReserved > 0) {
      throw new TurnRefused("busy", `agent ${this.id} is cancelling its turn to take a steer or interrupt instruction; this waits for that turn`);
    }
    if (this.state === "failed" || this.state === "stopped") {
      throw new Error(`agent ${this.id} is ${this.state}: ${this.error ?? "no detail"}`);
    }
    if (expect?.sessionId !== undefined && expect.sessionId !== this.sessionId) {
      throw new TurnRefused("session_mismatch", `agent ${this.id} is on session ${this.sessionId}, not ${expect.sessionId}`);
    }
    if (this.gate) {
      const taken = this.gate.acquire(this.id, this.sessionId, this.totalTurns, expect?.completedTurns);
      // Another hub took turns on this session: number on from them rather than reuse their indices.
      this.priorTurns += taken - this.totalTurns;
    } else if (expect?.completedTurns !== undefined) {
      throw new TurnRefused("claim_failed", `agent ${this.id} has no durable turn record to check against`);
    }
    // Any turn supersedes a scheduled retry; only a turn an orchestrator started resets the count of retries in a row.
    this.clearRateLimitRetry();
    // A message sent before the reset is most likely limited again; it must not buy a fresh set of automatic retries.
    if (this.rateLimit && !this.firingRateLimitRetry && !this.beforeReset(this.rateLimit)) this.rateLimit.retries = 0;
    const lead = this.pendingPrefix ?? "";
    const turn = this.beginTurn(structured ? withOutputInstruction(lead + text, structured) : lead + text, structured, undefined, resources);
    // Cleared only once the turn has begun, so a refused turn leaves it for the next one.
    this.pendingPrefix = undefined;
    return turn;
  }

  private beginTurn(
    text: string,
    structured?: StructuredRequest,
    correctionOf?: number,
    resources: unknown[] = [],
  ): Turn {
    const turn: Turn = {
      index: this.priorTurns + this.turns.length,
      prompt: text,
      startedAt: new Date().toISOString(),
      text: "",
      thought: "",
      toolCalls: [],
      ...(structured ? { structuredRequested: true } : {}),
      ...(correctionOf !== undefined ? { correctionOf } : {}),
    };
    this.turns.push(turn);
    this.activeTurn = turn;
    this.state = "running";
    this.onTurnStart?.();
    this.push(
      correctionOf !== undefined ? "structured_correction" : "user_message",
      text,
      resources.length ? { resources } : undefined,
    );

    // A correction turn runs under the first turn's claim, so what that turn did still counts.
    if (correctionOf === undefined) this.turnActivity = 0;
    void this.ctx!
      .request(AGENT_METHODS.session_prompt, {
        sessionId: this.sessionId,
        prompt: [...resources, { type: "text", text }],
      } as never)
      .then((res: any) => {
        turn.stopReason = res?.stopReason ?? "end_turn";
        // The prompt result's usage and the context figure usage_update gave are both kept; where they overlap the result wins.
        turn.usage = res?.usage && turn.usage ? { ...turn.usage, ...res.usage } : (res?.usage ?? turn.usage);
        // The provider is working again: what went wrong earlier is history, not status.
        this.lastError = undefined;
        this.rateLimit = undefined;
        this.stderrTail = "";
      })
      .catch(async (e: unknown) => {
        const { code, data } = (e ?? {}) as { code?: unknown; data?: unknown };
        // codex-acp answers a capped turn with "Internal error" and puts the provider's own words in `data.message`.
        const said = (data as { message?: unknown } | null)?.message;
        const raw = e instanceof Error ? e.message : String(e);
        const detail = redactSecrets(
          typeof said === "string" && said && /^internal error$/i.test(raw.trim()) ? `${raw}: ${said}` : raw,
        );
        const kind = classifyProviderError(detail, data);
        if (kind === "rate_limited") {
          turn.rateLimit = {
            at: new Date().toISOString(),
            resetsAt: rateLimitResetAt(detail, data),
            source: structuredRateLimit(data) ? "structured" : "text",
            message: detail,
          };
          // Only the text says it was a limit, and text can echo the prompt. Where the provider can be asked directly
          // (agy: `agy usage`), a confirmed limit counts like a structured one; the turn ends once the answer is in.
          if (turn.rateLimit.source === "text" && this.confirmRateLimit) {
            try {
              const c = await this.confirmRateLimit(this.model);
              this.push("rate_limit_check", c.detail);
              if (c.confirmed) {
                turn.rateLimit.source = "provider_check";
                turn.rateLimit.check = c.detail;
                if (c.resetsAt) turn.rateLimit.resetsAt = c.resetsAt;
              }
            } catch (err) {
              this.push("rate_limit_check", `the check failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        const resets = turn.rateLimit?.resetsAt;
        turn.error =
          kind === "auth_required"
            ? `provider "${this.provider}" rejected its credentials (${detail}). Sign in to it again, ` +
              `then dispatch or resume the agent.`
            : kind === "rate_limited"
              ? `provider "${this.provider}" reported a usage or rate limit (${detail}); ` +
                (resets ? `it resets at ${resets}. ` : "it gave no reset time. ") +
                (turn.rateLimit?.source !== "text"
                  ? `The agent is kept as rate_limited on the same session: agent_send to it after the reset continues it` +
                    (this.rlRetry ? `, and the hub will retry it by itself.` : `.`)
                  : `The agent is kept as rate_limited on the same session. Only the error text says it was a limit, so ` +
                    `the turn's claim is kept: check what the provider did, release it with agent_release_claim, then agent_send.`)
              : detail;
        turn.stopReason = "failed";
        this.lastError = { kind, message: turn.error, at: new Date().toISOString() };
        // Only a structured refusal before any activity proves the turn never ran; text never does.
        this.failedTurns.set(turn, { kind, neverRan: refusedBeforeRun(code, data, this.turnActivity > 0) });
      })
      .finally(() => {
        turn.endedAt = new Date().toISOString();
        // A correction turn continues the same exchange: waiters are only woken, and the
        // turn end only published, once the structured result is settled.
        if (structured && this.settleStructured(turn, structured, correctionOf ?? turn.index)) return;
        if (this.state === "running" || this.state === "awaiting_permission") {
          // A usage limit, or a request refused as malformed, leaves the adapter and session intact, so
          // the agent can take its next turn (the session's claim may still hold it back; see
          // TurnGate.settle). Bad credentials do not.
          const failure = this.failedTurns.get(turn);
          const intact = failure !== undefined && (failure.neverRan || failure.kind === "rate_limited") && failure.kind !== "auth_required";
          const limited = turn.error !== undefined && turn.rateLimit !== undefined;
          this.state = turn.error && !intact ? "failed" : limited ? "rate_limited" : "idle";
          if (turn.error && !intact) this.error = turn.error;
          if (limited) this.rateLimit = { ...turn.rateLimit!, retries: this.rateLimit?.retries ?? 0 };
        }
        this.activeTurn = null;
        // Scheduled before the turn end is published, so the notice can say when; a turn a waiter starts cancels it.
        if (this.state === "rate_limited") this.scheduleRateLimitRetry();
        this.emitTurnEnd(turn);
      });

    return turn;
  }

  /**
   * Validate a structured turn's output. Returns true when a correction turn was started
   * in its place, which then owns the rest of the exchange.
   */
  private settleStructured(turn: Turn, req: StructuredRequest, original: number): boolean {
    if (turn.error || turn.stopReason !== "end_turn") {
      turn.structuredError = [`the turn ended without a reply to check (stopReason=${turn.stopReason})`];
      return false;
    }
    const outcome = extractStructured(turn.text, req);
    if (outcome.ok) {
      turn.structured = outcome.value;
      return false;
    }
    const live = this.ctx && (this.state === "running" || this.state === "awaiting_permission");
    if (req.retries <= 0 || !live) {
      turn.structuredError = outcome.errors;
      return false;
    }
    this.push("structured_invalid", outcome.errors.join("; "));
    this.beginTurn(correctionPrompt(outcome.errors, req), { ...req, retries: req.retries - 1 }, original);
    return true;
  }

  /**
   * Inject an instruction into the in-flight turn. Falls back to a new turn if
   * the agent has already finished or does not support steering.
   */
  async steer(text: string): Promise<{ outcome: string; turn: Turn }> {
    if (!this.ctx) throw new Error(`agent ${this.id} has no live connection`);
    if (this.state === "awaiting_permission") {
      throw new TurnRefused(
        "busy",
        `agent ${this.id} is waiting for a permission decision, so nothing can be steered into its turn; answer it with agent_permission, or use mode "interrupt" to cancel the turn`,
      );
    }

    if (this.state !== "running") {
      return { outcome: "startedNewTurn", turn: this.startTurn(text) };
    }

    this.push("user_steer", text);
    try {
      const res = (await this.ctx.request<any, any>("_session/steering", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      })) as { outcome?: string };
      const outcome = res?.outcome ?? "injected";
      if (outcome === "startedNewTurn") {
        // The agent opened a fresh turn on its own; mirror that locally.
        const turn: Turn = {
          index: this.priorTurns + this.turns.length,
          prompt: text,
          startedAt: new Date().toISOString(),
          text: "",
          thought: "",
          toolCalls: [],
        };
        this.turns.push(turn);
        this.activeTurn = turn;
        this.state = "running";
        this.onTurnStart?.();
        return { outcome, turn };
      }
      if (this.activeTurn) this.activeTurn.prompt += `\n[steer] ${text}`;
      return { outcome, turn: this.activeTurn ?? this.turns[this.turns.length - 1] };
    } catch {
      // The adapter has no steering (agy): cancel the turn and prompt again with the steer text.
      return { outcome: "startedNewTurn", turn: await this.cancelAndStart(text) };
    }
  }

  /**
   * Cancel the running turn and start one with `text`, which takes the freed turn ahead of anything queued for the
   * turn end. Used by the steer fallback and by mode "interrupt".
   */
  async cancelAndStart(text: string, structured?: StructuredRequest): Promise<Turn> {
    this.cancelReserved++;
    try {
      await this.cancel();
    } finally {
      this.cancelReserved--;
    }
    // No await from here to the prompt, so nothing queued can take the turn in between.
    if (this.state === "running" || this.state === "awaiting_permission") {
      throw new TurnRefused(
        "busy",
        `agent ${this.id} did not end its turn within 15 s of the cancel, so the instruction was not sent; send it again, or agent_stop the agent`,
      );
    }
    return this.startTurn(text, structured);
  }

  async cancel(): Promise<void> {
    if (!this.ctx) return;
    for (const p of this.pendingPermissions.values()) p.resolve(null);
    this.pendingPermissions.clear();
    await this.ctx
      .notify(AGENT_METHODS.session_cancel, { sessionId: this.sessionId } as never)
      .catch(() => undefined);
    this.push("cancelled", "cancel requested by orchestrator");
    // Wait for the in-flight prompt request to settle so the next turn is clean.
    const start = Date.now();
    while (this.state === "running" && Date.now() - start < 15_000) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async setModel(asked: string): Promise<void> {
    if (!this.ctx) throw new Error("no live connection");
    // A model may be asked for by the name agent_models shows (dsh: `mock/mock-model`) as well as by its id.
    const modelId = this.availableModels.some((m) => m.modelId === asked) ? asked : (this.availableModels.find((m) => m.name === asked)?.modelId ?? asked);
    const known = this.availableModels.map((m) => m.modelId);
    if (known.length && !known.includes(modelId)) {
      throw new Error(
        `unknown model "${modelId}" for provider "${this.provider}". Available: ${known.join(", ")}`,
      );
    }

    // Codex takes session/set_model; the Claude adapter exposes the same choice as a
    // config option instead. Try the dedicated method, then fall back.
    try {
      await this.ctx.request<unknown, unknown>("session/set_model", {
        sessionId: this.sessionId,
        modelId,
      });
    } catch (e) {
      const option = this.findConfigOption("model");
      if (!option) throw e;
      await this.setConfigOption(option.id, modelId);
    }
    this.model = modelId;
    this.push("model_changed", modelId);
  }

  /**
   * Set a provider-specific session config option. Codex exposes
   * `collaboration_mode` here, which is how chat/plan mode is turned on.
   */
  async setConfigOption(configId: string, value: string | boolean): Promise<void> {
    if (!this.ctx) throw new Error("no live connection");
    const res = await this.ctx.request<{ configOptions?: SessionConfigOptionInfo[] }, unknown>(
      AGENT_METHODS.session_set_config_option,
      {
        sessionId: this.sessionId,
        configId,
        value,
      },
    );
    if (Array.isArray(res?.configOptions)) {
      this.configOptions = res.configOptions;
    }
    this.push("config_changed", `${configId}=${String(value)}`);
  }

  /**
   * Block until the current turn ends. This is the orchestrator's "pause" —
   * an MCP tool call that returns exactly when the agent has replied.
   */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<TurnEndPayload | null> {
    if (this.state !== "running" && this.state !== "awaiting_permission" && this.state !== "starting") {
      const last = this.turns[this.turns.length - 1];
      return Promise.resolve(last ? { agentId: this.id, turn: last, state: this.state } : null);
    }
    if (signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      const giveUp = () => {
        cancelTimer();
        signal?.removeEventListener("abort", giveUp);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        resolve(null);
      };
      const waiter = (r: TurnEndPayload | null) => {
        cancelTimer();
        signal?.removeEventListener("abort", giveUp);
        resolve(r);
      };
      // Wall clock, not setTimeout: a suspended machine must not stretch the timeout.
      const cancelTimer = wallClockTimeout(timeoutMs, giveUp);
      // Lets a wait on several agents drop the losers' waiters once one has answered.
      signal?.addEventListener("abort", giveUp);
      this.waiters.push(waiter);
    });
  }

  /**
   * When a running turn went quiet, if it has been quiet longer than `stallAfterMs`. The
   * adapter says nothing while it retries a failing API call (Claude's api_retry reaches
   * clients only if they speak the JetBrains AIR extension), so silence is the only
   * signal the hub has. It is a hint, not a verdict: a long tool call is silent too.
   */
  get stalledSince(): string | undefined {
    if (this.state !== "running") return undefined;
    return Date.now() - Date.parse(this.lastActivityAt) > this.stallAfterMs ? this.lastActivityAt : undefined;
  }

  /** What an orchestrator needs to tell a slow agent from a stuck or failing one. */
  health(opts: { stderr?: boolean } = {}): {
    stalledSince?: string;
    quietForS?: number;
    lastError?: LastError;
    rateLimit?: RateLimitHold;
    adapterStderr?: string;
  } {
    const stalledSince = this.stalledSince;
    const rateLimit = this.state === "rate_limited" && this.rateLimit ? { ...this.rateLimit } : undefined;
    // Redacted: adapters echo request headers and environment into stderr.
    const stderr = opts.stderr ? redactedTail(this.stderrTail, 600) : "";
    return {
      ...(stalledSince
        ? { stalledSince, quietForS: Math.round((Date.now() - Date.parse(stalledSince)) / 1000) }
        : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(rateLimit ? { rateLimit } : {}),
      // Only when something is wrong; otherwise a chatty adapter would bloat every status.
      ...(stderr && (stalledSince || this.lastError) ? { adapterStderr: stderr } : {}),
    };
  }

  /**
   * Why the idle reaper must leave this agent's adapter running, or null when it may stop it. Anything that a stop
   * would cut short counts: a turn (the orchestrator's or one the adapter started itself), a permission request parked
   * for a person, a caller blocked in agent_wait, a background task the hub will wake the agent for, a steer between
   * its cancel and its new turn.
   */
  idleBlocker(): string | null {
    // `rate_limited` and `failed` are resumable from the record like `idle` (review round 4, M2): kept only while a
    // retry is scheduled (checked below), never for the state alone.
    if (this.state !== "idle" && this.state !== "rate_limited" && this.state !== "failed") return `it is ${this.state}`;
    if (this.activeTurn || this.selfTurn) return "a turn is running";
    if (this.pendingPermissions.size > 0) return "a permission request is parked";
    if (this.waiters.length > 0) return "a caller is waiting on it";
    if (this.cancelReserved > 0) return "a steer is in progress";
    if (this.background.active > 0) return `${this.background.active} background task(s) it started are still running`;
    if (this.firingWake || this.bgTimer || this.background.hasPending()) return "a background task will wake it";
    if (this.untrackedBackground) return this.untrackedBackground;
    if (this.sendQueue.length > 0) return `${this.sendQueue.length} send(s) are queued for it`;
    if (this.cancelRateLimitRetry || this.firingRateLimitRetry) return "a retry after its rate limit is scheduled";
    // A tool call of its last turn the adapter has not reported finished (agy's only background signal). An update that
    // arrives after the turn end closes it (handleSessionUpdate), so this keeps the agent only while the call is open.
    const last = this.turns.at(-1);
    const open = last?.toolCalls.filter((tc) => tc.status === "pending" || tc.status === "in_progress") ?? [];
    if (open.length) return `a tool call of its last turn never reported finished (${open[0].title ?? open[0].id})`;
    return null;
  }

  /**
   * Record the adapter's process tree as it stands right after start: the CLI and the MCP servers it launched. Anything
   * a shell runs later and leaves running is work (a background build, a Codex background terminal), which the idle
   * reaper must not kill. Best effort: until it is recorded, the reaper keeps the agent.
   */
  async recordProcessBaseline(table?: ProcessTable | null): Promise<void> {
    const pid = this.adapterPid;
    if (pid === undefined) return;
    const t = table ?? (await listProcesses());
    if (!t) return;
    this.processBaseline = new Set(descendantsOf(t, pid).map((p) => `${p.pid}:${p.identity}`));
  }

  /**
   * Processes under the adapter that are background work: a shell (and whatever runs under it) that was not there
   * when the adapter started. Null when the hub cannot tell: no baseline yet, or the adapter is not running.
   */
  backgroundProcesses(table: ProcessTable): string[] | null {
    const pid = this.adapterPid;
    if (pid === undefined || !this.processBaseline) return null;
    const busy: string[] = [];
    const below = descendantsOf(table, pid);
    const shells = new Set<number>();
    for (const p of below) {
      if (this.processBaseline.has(`${p.pid}:${p.identity}`)) continue;
      if (isShellCommand(p.command)) shells.add(p.pid);
    }
    for (const p of below) {
      if (this.processBaseline.has(`${p.pid}:${p.identity}`)) continue;
      // A shell, or anything with a new shell above it.
      let q: number | undefined = p.pid;
      for (let hops = 0; q !== undefined && q !== pid && hops < 64; hops++) {
        if (shells.has(q)) {
          busy.push(`${p.pid} ${programOf(p.command)}`);
          break;
        }
        q = table.get(q)?.ppid;
      }
    }
    return busy;
  }

  /** Whether the adapter process has exited. */
  get exited(): boolean {
    return !this.proc || this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  /** The adapter's pid while it runs; undefined before the spawn and after the stop. */
  get adapterPid(): number | undefined {
    return this.proc && this.proc.exitCode === null && this.proc.signalCode === null ? this.proc.pid : undefined;
  }

  /**
   * The turn in flight when no orchestrator asked for it: one the adapter started by itself (Claude's turn after a
   * background job ends), or one the hub sent (a wake, a follow-up, a rate-limit retry). Undefined otherwise.
   */
  get ownTurnInFlight(): Turn | undefined {
    const t = this.activeTurn;
    if (!t || (this.state !== "running" && this.state !== "awaiting_permission")) return undefined;
    return t.selfStarted || this.hubTurns.has(t) ? t : undefined;
  }

  /**
   * Whether an orchestrator's new turn has to queue: the agent is in a turn no orchestrator asked for, a queued send's
   * turn is running, or sends are already queued (they go first: first in, first out).
   */
  get mustQueue(): boolean {
    const t = this.activeTurn;
    return this.sendQueue.length > 0 || this.ownTurnInFlight !== undefined || (t !== null && this.queuedTurns.has(t) && !this.settled);
  }

  /** True only with no turn in flight and no send queued: the one moment the session may be replaced without cutting work off. */
  isIdleForReplace(): boolean {
    return this.state === "idle" && !this.activeTurn && this.sendQueue.length === 0;
  }

  /** Sends waiting their turn, oldest first. */
  get queuedSends(): { send_id: string; position: number; queued_at: string; expires_at: string; waited_for_turns: number[] }[] {
    return this.sendQueue.map((q, i) => ({ send_id: q.id, position: i + 1, queued_at: q.queuedAt, expires_at: new Date(q.deadline).toISOString(), waited_for_turns: [...q.waitedFor] }));
  }

  /** Whether a queued send's turn is the one in flight. */
  get queuedTurnInFlight(): boolean {
    const t = this.activeTurn;
    return t !== null && this.queuedTurns.has(t) && !this.settled;
  }

  /**
   * Queue an orchestrator's turn behind the turns it cannot go before (see `mustQueue`). Sends are started in the order
   * they were queued, each once the turn before it has ended. The promise settles when this send's turn starts, or is
   * rejected when it cannot be sent; then the send is recorded in `undeliveredSends` and `onSendUndelivered` is told
   * (unless `reportFailure` is false: a caller still waiting learns it from the rejection). It cannot be sent when:
   * it is still queued `timeoutMs` after it was queued; the agent's own turn it waited for fails; the agent fails or
   * is stopped; or its turn is refused when its time comes (a pinned send that no longer matches). A caller that aborts
   * `signal` before the send starts takes it out of the queue: nothing is sent later.
   */
  enqueueSend(
    text: string,
    opts: { timeoutMs: number; structured?: StructuredRequest; expect?: TurnExpectation; signal?: AbortSignal; reportFailure?: boolean; onStart?: (t: Turn) => void },
  ): { id: string; position: number; behindTurn?: number; started: Promise<{ turn: Turn; waitedFor: number[] }> } {
    const id = randomUUID();
    const d = deferred<{ turn: Turn; waitedFor: number[] }>();
    const behind = this.activeTurn && !this.settled ? this.activeTurn.index : undefined;
    const q: QueuedSend = {
      id,
      text,
      queuedAt: new Date().toISOString(),
      deadline: Date.now() + opts.timeoutMs,
      waitedFor: behind !== undefined ? [behind] : [],
      structured: opts.structured,
      expect: opts.expect,
      reportFailure: opts.reportFailure !== false,
      onStart: opts.onStart,
      resolve: d.resolve,
      reject: d.reject,
      cancelTimer: () => undefined,
    };
    q.cancelTimer = wallClockTimeout(opts.timeoutMs, () =>
      this.dropQueued(q, "timeout", `the agent was still busy ${Math.round(opts.timeoutMs / 1000)} s after the message was queued (turns ${q.waitedFor.join(", ") || "none"})`),
    );
    if (opts.signal) {
      const abort = () => {
        if (!this.sendQueue.includes(q)) return;
        this.sendQueue = this.sendQueue.filter((x) => x !== q);
        q.cancelTimer();
        this.push("queued_send_cancelled", `send ${id}: its caller stopped waiting before it could start; it is not sent`);
        q.reject(new TurnRefused("busy", `send ${id} was cancelled by its caller before the agent was free; nothing was sent`));
      };
      if (opts.signal.aborted) {
        q.cancelTimer();
        d.reject(new TurnRefused("busy", "the caller stopped waiting before the send was queued; nothing was sent"));
        return { id, position: 0, behindTurn: behind, started: d.promise };
      }
      opts.signal.addEventListener("abort", abort, { once: true });
    }
    this.sendQueue.push(q);
    this.push("queued_send", `send ${id} queued at position ${this.sendQueue.length}${behind !== undefined ? `, behind turn ${behind}` : ""}`);
    const position = this.sendQueue.length;
    this.pumpQueue();
    return { id, position, behindTurn: behind, started: d.promise };
  }

  /** Recent sends the hub accepted into the queue and could not deliver, newest last. */
  readonly undeliveredSends: UndeliveredSend[] = [];
  /** Told about every queued send that could not be delivered (the registry sends the sender a notice). */
  onSendUndelivered?: (u: UndeliveredSend) => void;

  private dropQueued(q: QueuedSend, code: UndeliveredSend["code"], reason: string, error?: unknown) {
    if (!this.sendQueue.includes(q) && code !== "refused") return;
    this.sendQueue = this.sendQueue.filter((x) => x !== q);
    q.cancelTimer();
    const u: UndeliveredSend = {
      send_id: q.id,
      code,
      reason,
      queued_at: q.queuedAt,
      failed_at: new Date().toISOString(),
      message_preview: q.text.slice(0, 200),
    };
    this.undeliveredSends.push(u);
    if (this.undeliveredSends.length > 20) this.undeliveredSends.shift();
    this.push("queued_send_failed", `send ${q.id} not delivered (${code}): ${reason}`, u);
    q.reject(error instanceof Error ? error : new TurnRefused("busy", `send ${q.id} was not delivered: ${reason}`));
    if (q.reportFailure) this.onSendUndelivered?.(u);
  }

  /**
   * Start the oldest queued send if nothing is in flight. Called when a send is queued and at every turn end; the
   * send it starts is a turn like any other, so the next one waits for its end.
   */
  private pumpQueue(endedTurn?: Turn) {
    if (endedTurn) for (const q of this.sendQueue) if (!q.waitedFor.includes(endedTurn.index)) q.waitedFor.push(endedTurn.index);
    // The agent's own turn the sends waited for failed: the conversation is not where the sender left it.
    if (endedTurn?.error && (endedTurn.selfStarted || this.hubTurns.has(endedTurn))) {
      for (const q of [...this.sendQueue]) this.dropQueued(q, "own_turn_failed", `turn ${endedTurn.index}, which the agent ${endedTurn.selfStarted ? "started by itself" : "was sent by the hub"}, failed: ${endedTurn.error}`);
      return;
    }
    while (this.sendQueue.length) {
      if (this.state === "failed" || this.state === "stopped") {
        for (const q of [...this.sendQueue]) this.dropQueued(q, "agent_unavailable", `the agent is ${this.state}${this.error ? `: ${this.error}` : ""}`);
        return;
      }
      if (!this.settled || this.activeTurn || this.cancelReserved > 0 || !this.ctx) return;
      const q = this.sendQueue[0];
      let turn: Turn;
      try {
        turn = this.startTurn(q.text, q.structured, undefined, q.expect);
      } catch (e) {
        this.dropQueued(q, "refused", `its turn was refused when its time came: ${e instanceof Error ? e.message : String(e)}`, e);
        continue;
      }
      this.sendQueue.shift();
      q.cancelTimer();
      this.queuedTurns.add(turn);
      q.onStart?.(turn);
      this.push("queued_send_started", `send ${q.id} is turn ${turn.index}, after turn(s) ${q.waitedFor.join(", ") || "none"}`);
      q.resolve({ turn, waitedFor: q.waitedFor });
      return;
    }
  }

  /**
   * agent_wait's wait: like `wait`, but an end that queued sends are still waiting behind is not the answer. It returns
   * once no send is queued and no queued send's turn is running, so the turn it returns is the reply to the last
   * queued message (or the turn a queued send failed behind, with the failure in `undeliveredSends`).
   */
  async waitForReply(timeoutMs: number, signal?: AbortSignal): Promise<TurnEndPayload | null> {
    const deadline = Date.now() + timeoutMs;
    let r = await this.wait(timeoutMs, signal);
    while (r && (this.sendQueue.length > 0 || this.queuedTurnInFlight)) {
      const left = deadline - Date.now();
      if (left <= 0 || signal?.aborted) return null;
      // Queued but not started yet (a cancel holds the slot for a moment): look again shortly.
      if (this.settled) await new Promise((res) => setTimeout(res, Math.min(50, left)));
      else r = await this.wait(left, signal);
    }
    return r;
  }

  /** Whether wait() would return at once, because no turn is in flight. */
  get settled(): boolean {
    return this.state !== "running" && this.state !== "awaiting_permission" && this.state !== "starting";
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    const p = this.pendingPermissions.get(requestId);
    if (!p) return false;
    this.pendingPermissions.delete(requestId);
    // An approved Azure gate call: the gate runs a write only with a one-time grant for exactly these arguments.
    if (p.azureArgs && optionId && p.options.find((o) => o.optionId === optionId)?.kind?.startsWith("allow")) {
      writeGrant(p.azureArgs, `agent_permission on agent ${this.id}`);
    }
    p.resolve(optionId);
    if (this.pendingPermissions.size === 0 && this.state === "awaiting_permission") {
      this.state = "running";
    }
    return true;
  }

  /** Whether the adapter takes ACP embedded resources (file contents) in a prompt. */
  get acceptsEmbeddedContext(): boolean {
    const caps = this.agentCapabilities as { promptCapabilities?: { embeddedContext?: boolean } };
    return caps.promptCapabilities?.embeddedContext === true;
  }

  /** Turns across the whole provider session, including those before a resume. */
  get totalTurns(): number {
    return this.priorTurns + this.turns.length;
  }

  get dropped(): number {
    return this.droppedEvents;
  }

  // --------------------------------------------------------------- internals

  private emitTurnEnd(turn: Turn) {
    // agy ends its turn when the hub refuses a call (seen live on 1.5.25), often with no text: the reply, the wait result
    // and the done notice then say what was refused instead of being empty (audit of PR #14, B3; the promise src/wake.ts
    // makes for resumed turns). A turn that wrote some text first keeps it, and the note follows it, so a partial answer
    // is never read as the whole one (round 2 review, L3).
    if (turn.hubRefusals?.length) {
      const n = turn.hubRefusals.length;
      const calls = n === 1 ? "a tool call" : `${n} tool calls`;
      const list = turn.hubRefusals.map((r) => `- ${r}`).join("\n");
      turn.text = turn.text.trim()
        ? `${turn.text.replace(/\s+$/, "")}\n\n[agent-hub] The hub refused ${calls} of this agent in this turn:\n${list}`
        : `[agent-hub] The hub refused ${calls} of this agent, and it ended its turn without an answer:\n${list}`;
    }
    // Before waking anyone, so a caller's next turn finds the session already free. A turn the adapter's own structured
    // data says a usage limit stopped releases its claim too: whether or not it ran, the hub never sends its prompt
    // again by itself, and what follows is a new message (an orchestrator's, or the retry's "check what you did, then
    // continue"). Held, the claim would block the very resume the rate_limited state is for. A limit read only from the
    // error text keeps its claim: that text can echo the prompt, so it proves nothing (see `refusedBeforeRun`).
    const failure = this.failedTurns.get(turn);
    this.gate?.settle(
      this.sessionId,
      this.totalTurns,
      turn.error,
      failure && { release: failure.neverRan || (turn.rateLimit !== undefined && turn.rateLimit.source !== "text"), kind: failure.kind },
    );
    if (!turn.error && turn.stopReason === "end_turn") {
      const jobs = this.backgroundJobsLeftBy(turn);
      if (jobs.length) {
        turn.backgroundJobs = jobs;
        this.push("background_jobs_running", jobs.map((j) => `${j.source}:${j.label}`).join("; "), jobs);
      }
    }
    this.push("turn_end", `stopReason=${turn.stopReason ?? "unknown"}`, { usage: turn.usage });
    // The follow-up turn takes over the exchange: waiters and the turn-end hooks hear its end instead of this one's.
    // Sends queued by an orchestrator go before a follow-up the hub would send on its own.
    if (turn.backgroundJobs && this.sendQueue.length === 0 && this.startBackgroundFollowUp(turn)) return;
    const payload: TurnEndPayload = { agentId: this.id, turn, state: this.state };
    this.flushWaiters(payload);
    this.onTurnEnd?.(payload);
    // The next queued send, if any, starts now: before a wake or a retry the hub would send on its own.
    this.pumpQueue(turn);
    // A task that finished while this turn was running and could not be told about it yet.
    if (this.background.hasPending()) this.scheduleBackgroundWake();
  }

  /**
   * What the agent left running as `turn` ended: the background tasks the adapter reported started and not yet
   * stopped (claude-agent-acp's async_task_* updates), and tool calls of the turn the adapter never reported
   * finished. The second needs nothing from the vendor, so it covers any adapter that reports a tool call before it
   * finishes; the first is the only way to see a Claude `run_in_background` shell, whose tool call completes at once.
   */
  private backgroundJobsLeftBy(turn: Turn): BackgroundJob[] {
    const jobs: BackgroundJob[] = this.background.runningTasks().map((t) => ({
      id: t.id,
      label: t.label,
      ...(t.taskType ? { type: t.taskType } : {}),
      source: "async_task" as const,
      ...(t.outputFilePath ? { outputFilePath: t.outputFilePath } : {}),
    }));
    // codex-acp reports a background terminal both ways, under the exec call's id: list it once.
    const seen = new Set(jobs.map((j) => j.id));
    for (const tc of turn.toolCalls) {
      if ((tc.status === "pending" || tc.status === "in_progress") && !seen.has(tc.id)) {
        jobs.push({ id: tc.id, label: tc.title ?? tc.id, ...(tc.kind ? { type: tc.kind } : {}), source: "tool_call" });
      }
    }
    return jobs;
  }

  /**
   * backgroundJobsFollowUp: send the one follow-up turn that asks the agent to wait for its jobs in the foreground.
   * Not for a follow-up turn itself (one only), a structured exchange, or a turn the hub could not start; those are
   * reported with the warning instead. Returns whether the follow-up was started.
   */
  private startBackgroundFollowUp(turn: Turn): boolean {
    if (!this.followUp || turn.followUpOf !== undefined || turn.structuredRequested || !turn.backgroundJobs) return false;
    if (this.state !== "idle" || this.activeTurn || !this.ctx) return false;
    // A follow-up is a turn the hub sends without an orchestrator, like a wake, so it counts toward the same cap and
    // does not reset it: an agent that starts new background work on every wake or follow-up would otherwise loop.
    const cap = this.bgWake?.maxChain ?? DEFAULT_WAKE_CHAIN;
    if (this.wakeChain >= cap) {
      this.push("background_follow_up_capped", `${this.wakeChain} hub or agent-started turns in a row without a turn from an orchestrator; not following up turn ${turn.index}`);
      return false;
    }
    this.firingWake = true;
    try {
      const next = this.startTurn(backgroundFollowUpPrompt(turn.backgroundJobs));
      next.followUpOf = turn.index;
      this.hubTurns.add(next);
      this.wakeChain++;
      this.push("background_follow_up", `turn ${next.index} asks the agent to wait for what turn ${turn.index} left running`);
      return true;
    } catch (e) {
      this.push("background_follow_up_failed", e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      this.firingWake = false;
    }
  }

  /** Whether the provider's reset time for `hold` is still ahead. Unknown counts as not ahead. */
  private beforeReset(hold: RateLimitHold): boolean {
    return hold.resetsAt !== undefined && Date.now() < Date.parse(hold.resetsAt);
  }

  private clearRateLimitRetry() {
    this.cancelRateLimitRetry?.();
    this.cancelRateLimitRetry = null;
    if (this.rateLimit) delete this.rateLimit.retryAt;
  }

  /** rateLimitRetry: one continuation turn once the limit has reset, up to `maxAttempts` in a row. */
  private scheduleRateLimitRetry() {
    const cfg = this.rlRetry;
    const hold = this.rateLimit;
    if (!cfg || !hold || this.state !== "rate_limited") return;
    this.clearRateLimitRetry();
    if (hold.source === "text") {
      this.push("rate_limit_retry_skipped", "only the error text says it was a limit, so its claim is kept and nothing is retried");
      return;
    }
    if (hold.retries >= cfg.maxAttempts) {
      this.push("rate_limit_retry_capped", `${hold.retries} automatic retries in a row were limited too; waiting for an orchestrator`);
      return;
    }
    const due = hold.resetsAt ? Date.parse(hold.resetsAt) + cfg.graceMs : Date.now() + cfg.fallbackMs;
    const delay = Math.max(0, due - Date.now());
    hold.retryAt = new Date(Date.now() + delay).toISOString();
    this.cancelRateLimitRetry = wallClockTimeout(delay, () => {
      this.cancelRateLimitRetry = null;
      this.fireRateLimitRetry();
    });
    this.push("rate_limit_retry_scheduled", `retry ${hold.retries + 1} of ${cfg.maxAttempts} at ${hold.retryAt}`);
  }

  private fireRateLimitRetry() {
    const hold = this.rateLimit;
    if (!hold || this.state !== "rate_limited" || !this.ctx) return;
    delete hold.retryAt;
    hold.retries++;
    this.firingRateLimitRetry = true;
    try {
      this.hubTurns.add(this.startTurn(rateLimitRetryPrompt(this.provider)));
      this.push("rate_limit_retry", `automatic retry ${hold.retries} after the limit reset`);
    } catch (e) {
      this.push("rate_limit_retry_failed", e instanceof Error ? e.message : String(e));
    } finally {
      this.firingRateLimitRetry = false;
    }
  }

  /**
   * A background task of the agent started or stopped (reported by the adapter, see
   * background-wake.ts). One that stops while no turn is in flight wakes the agent with its result.
   */
  private onAsyncTask(sig: AsyncTaskSignal) {
    // The adapter reports its background work: BackgroundTasks follows it from here, so the mark is no longer needed.
    if (sig.kind === "spawned" && !isAutonomousTurn(sig.id)) this.untrackedBackground = null;
    if (isAutonomousTurn(sig.id)) {
      if (sig.kind === "spawned") this.beginSelfStartedTurn(sig.description ?? sig.name);
      else if (isTerminalState(sig.state)) this.endSelfStartedTurn(sig.state);
      return;
    }
    const idle = this.state === "idle" && !this.activeTurn;
    // Results are queued for a wake only when the wake is on; tracking alone keeps no queue.
    const finished = this.background.apply(sig, idle && this.bgWake !== null);
    if (sig.kind === "spawned") this.push("background_task_started", sig.description ?? sig.name ?? sig.id, sig);
    else if (finished) {
      this.push("background_task_finished", `${finished.label}: ${finished.state}`, finished);
      if (idle) this.scheduleBackgroundWake();
    }
  }

  /**
   * The adapter started a turn on its own (it reports that as an `autonomous-turn-*` task): the
   * agent is awake and was told about its finished work, so the hub records the turn, and its
   * end wakes the orchestrator like any other turn end. A turn the hub is already running
   * absorbs it.
   */
  private beginSelfStartedTurn(why: string | undefined) {
    if (this.state !== "idle" || this.activeTurn || !this.ctx) return;
    try {
      const taken = this.gate?.acquire(this.id, this.sessionId, this.totalTurns);
      if (taken !== undefined) this.priorTurns += taken - this.totalTurns;
    } catch {
      return; // another hub holds this session mid-turn: the turn is theirs to record
    }
    const turn: Turn = {
      index: this.priorTurns + this.turns.length,
      prompt: `(started by the agent itself${why ? `: ${why}` : ""})`,
      startedAt: new Date().toISOString(),
      text: "",
      thought: "",
      toolCalls: [],
      selfStarted: true,
    };
    this.turns.push(turn);
    this.activeTurn = turn;
    this.selfTurn = turn;
    this.state = "running";
    this.wakeChain++;
    this.background.clearPending();
    this.push("self_started_turn", turn.prompt);
  }

  private endSelfStartedTurn(state: string) {
    const turn = this.selfTurn;
    if (!turn || this.activeTurn !== turn) return;
    this.selfTurn = null;
    turn.stopReason = state === "completed" ? "end_turn" : state;
    turn.endedAt = new Date().toISOString();
    if (this.state === "running") this.state = "idle";
    this.activeTurn = null;
    this.emitTurnEnd(turn);
  }

  private scheduleBackgroundWake() {
    if (!this.bgWake || this.bgTimer) return;
    // The adapter may start a turn of its own when it is able to; give it the grace period first.
    this.bgTimer = setTimeout(() => {
      this.bgTimer = null;
      this.fireBackgroundWake();
    }, this.bgWake.graceMs);
    this.bgTimer.unref();
  }

  private fireBackgroundWake() {
    if (!this.bgWake || this.state === "stopped" || this.state === "failed") return;
    // Mid-turn: the turn end schedules this again.
    if (this.state !== "idle" || this.activeTurn) return;
    if (this.wakeChain >= this.bgWake.maxChain) {
      const dropped = this.background.takePrompt();
      if (dropped) this.push("background_wake_capped", `${this.wakeChain} wake turns in a row without a turn from an orchestrator; not prompting again for: ${dropped.text.split("\n").slice(1, 4).join(" ")}`);
      return;
    }
    const wake = this.background.takePrompt();
    if (!wake) return;
    this.firingWake = true;
    try {
      this.hubTurns.add(this.startTurn(wake.text));
      this.wakeChain++;
      this.wakeRetries = 0;
      this.push("background_wake", wake.text);
    } catch (e) {
      this.background.restore(wake.done);
      const why = e instanceof Error ? e.message : String(e);
      if (this.wakeRetries < 3) {
        const delay = this.bgWake.retryMs * 3 ** this.wakeRetries++;
        this.push("background_wake_failed", `${why}; trying again in ${delay} ms`);
        this.bgTimer = setTimeout(() => {
          this.bgTimer = null;
          this.fireBackgroundWake();
        }, delay);
        this.bgTimer.unref();
      } else {
        this.background.clearPending();
        this.wakeRetries = 0;
        this.push("background_wake_failed", `${why}; gave up after 3 tries`);
      }
    } finally {
      this.firingWake = false;
    }
  }

  private flushWaiters(payload: TurnEndPayload | null) {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w(payload);
  }

  private push(kind: string, text?: string, raw?: unknown) {
    this.lastActivityAt = new Date().toISOString();
    this.events.push({
      seq: this.seq++,
      ts: this.lastActivityAt,
      turn: this.activeTurn?.index ?? this.priorTurns + this.turns.length - 1,
      kind,
      text,
      raw,
    });
    if (this.events.length > this.maxEvents) {
      const drop = this.events.length - this.maxEvents;
      this.events.splice(0, drop);
      this.droppedEvents += drop;
    }
  }

  /**
   * A tool call that leaves work running after it returns: Claude's Bash or Agent with `run_in_background`. The adapter
   * normally reports such work as a background task (async_task_spawned), and BackgroundTasks then follows it to its
   * end. Until it does, the hub cannot tell when that work ends, so the agent is marked and the idle reaper keeps it; an
   * adapter that never reports the task keeps the mark for the life of the adapter.
   */
  private noteBackgroundStart(u: { rawInput?: unknown; title?: string }): void {
    if (this.untrackedBackground) return;
    const input = u.rawInput as Record<string, unknown> | undefined;
    if (input && typeof input === "object" && input.run_in_background === true) {
      this.untrackedBackground =
        `it started background work (${u.title ?? "a tool call"}) that its adapter has not reported as a task, so the hub cannot see it end; it is kept until it does or until agent_stop`;
    }
  }

  private handleSessionUpdate(params: SessionNotification) {
    this.turnActivity += 1;
    const u = params.update as any;
    const signal = signalOfUpdate(u);
    if (signal) return this.onAsyncTask(signal);
    const kind: string = u?.sessionUpdate ?? "unknown";
    const turn = this.activeTurn;

    switch (kind) {
      case "agent_message_chunk": {
        const text = contentText(u.content);
        if (turn) turn.text += text;
        this.push(kind, text);
        break;
      }
      case "agent_thought_chunk": {
        const text = contentText(u.content);
        if (turn) turn.thought += text;
        this.push(kind, text);
        break;
      }
      case "tool_call": {
        this.noteToolCall(u);
        this.noteBackgroundStart(u);
        const tc = { id: u.toolCallId, title: u.title, kind: u.kind, status: u.status ?? "pending" };
        if (turn) turn.toolCalls.push(tc);
        this.push(kind, `${u.kind ?? "tool"}: ${u.title}`, u);
        break;
      }
      case "tool_call_update": {
        this.noteToolCall(u);
        this.noteBackgroundStart(u);
        // A call can finish after its turn ended (a Codex background terminal, an agy command left running): its update
        // is applied to the last turn, so that turn no longer shows it open (review of PR #12, round 4, M1).
        const tc = (turn ?? this.turns.at(-1))?.toolCalls.find((t) => t.id === u.toolCallId);
        if (tc && u.status) tc.status = u.status;
        if (tc && u.kind && !tc.kind) tc.kind = u.kind;
        this.push(kind, `${u.toolCallId} -> ${u.status ?? "?"}`, u);
        break;
      }
      case "usage_update": {
        if (turn) turn.usage = { used: u.used, size: u.size, cost: u.cost };
        this.push(kind, `used=${u.used}/${u.size}`, u);
        break;
      }
      case "config_option_update": {
        if (Array.isArray(u.configOptions)) {
          this.configOptions = u.configOptions;
        }
        this.push(kind, undefined, u);
        break;
      }
      case "plan": {
        this.push(kind, JSON.stringify(u.entries ?? u), u);
        break;
      }
      default:
        this.push(kind, undefined, u);
    }
  }

  /** The policy's class for an ACP tool request. An unreadable policy file parks the call (stricter, never looser). */
  /** Record a call the hub refused in the running turn, so the turn's reply and done notice say so (emitTurnEnd). */
  private noteRefusal(title: string, why: string): void {
    const turn = this.activeTurn;
    if (turn) (turn.hubRefusals ??= []).push(redactSecrets(`${title}: refused because ${why}`).slice(0, 500));
  }

  private policyDecision(toolCall: any, title: string, kind: string): PolicyDecision {
    try {
      const raw = toolCall?.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : {};
      const input = { ...raw, ...(Array.isArray(toolCall?.locations) ? { locations: toolCall.locations } : {}) };
      return evaluate(loadPolicy(this.policyFile!), { cli: "acp", tool: title, kind, input, cwd: this.cwd });
    } catch (e) {
      const reason = `the policy file cannot be used: ${e instanceof Error ? e.message : String(e)}`;
      return { decision: "needs_human", rule: null, reason, fail_closed: false };
    }
  }

  private handlePermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    this.turnActivity += 1;
    const options = ((params as any).options ?? []) as {
      optionId: string;
      name: string;
      kind: string;
    }[];
    const rawToolCall = (params as any).toolCall;
    const toolCall = this.withSeenToolCall(rawToolCall);
    const title = toolCall?.title ?? "tool call";

    // Claude's adapter sends the permission request without the tool's kind (seen live, claude-agent-acp 0.114, 7 Dec
    // 2026): the kind came in the turn's tool_call update for the same id, so it is taken from there.
    const kind: string =
      toolCall?.kind ?? this.activeTurn?.toolCalls.find((t) => t.id === toolCall?.toolCallId)?.kind ?? "other";
    const refused = this.vendorRefusal?.(toolCall);
    if (refused) {
      this.push("permission_denied", `${title} (${refused})`, params);
      this.noteRefusal(title, refused);
      const reject = options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
      return Promise.resolve((reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } }) as RequestPermissionResponse);
    }
    // A workspace read agy asks about only under the hub's `strict`: answered as agy's default did, in every mode, after
    // the policy's `refuse` rules, which apply to it in every mode too (round 2 review of PR #14, L4). Before strict the
    // hub never saw these reads, so the policy's approval classes do not park them.
    const allowRead = this.vendorDefaultAllows?.(toolCall) ? (options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always")) : undefined;
    if (allowRead) {
      if (this.policyFile) {
        const d = this.policyDecision(toolCall, title, kind);
        if (d.decision === "refuse") {
          this.push("permission_denied", `${title} (guardrails, not a sandbox${d.rule ? `, rule ${d.rule}` : ""}: ${d.reason})`, params);
          this.noteRefusal(title, `the hub's guardrails (not a sandbox)${d.rule ? ` rule ${d.rule}` : ""} refuses it: ${d.reason}`);
          return Promise.resolve({ outcome: { outcome: "cancelled" } } as RequestPermissionResponse);
        }
      }
      this.push("permission_auto_allow", `${title} -> ${allowRead.optionId} (a workspace read agy allows by default)`, params);
      return Promise.resolve({ outcome: { outcome: "selected", optionId: allowRead.optionId } } as RequestPermissionResponse);
    }
    if (this.tools && !this.tools.includes(kind as ToolKind)) {
      this.push("permission_denied", `${title} (kind=${kind} not in allowlist)`, params);
      return Promise.resolve({ outcome: { outcome: "cancelled" } } as RequestPermissionResponse);
    }

    // The policy runs before the mode (the next-phase design, section 1): `refuse` is cancelled whatever the mode, and
    // in `auto` only what it allows is approved; the approval classes are parked like `ask` until the approvals store
    // (R8) takes them.
    let policyParks = false;
    let azureArgs: string[] | undefined;
    // A request that names only an id the updates never mentioned says nothing the policy could judge: it is parked.
    const unreadable = toolCall?.title === undefined && toolCall?.rawInput === undefined && toolCall?.kind === undefined;
    if (this.policyFile && this.permissionMode !== "deny" && unreadable) {
      policyParks = true;
      this.push("policy_decision", `${title}: needs_human: the request names a tool call (${String(toolCall?.toolCallId ?? "?")}) that the session updates never described`, params);
    } else if (this.policyFile && this.permissionMode !== "deny") {
      const d = this.policyDecision(toolCall, title, kind);
      if (d.decision === "refuse") {
        this.push("permission_denied", `${title} (guardrails, not a sandbox${d.rule ? `, rule ${d.rule}` : ""}: ${d.reason})`, params);
        this.noteRefusal(title, `the hub's guardrails (not a sandbox)${d.rule ? ` rule ${d.rule}` : ""} refuses it: ${d.reason}`);
        return Promise.resolve({ outcome: { outcome: "cancelled" } } as RequestPermissionResponse);
      }
      if (d.decision !== "allow") {
        policyParks = true;
        azureArgs = d.azure_args;
        this.push("policy_decision", `${title}: ${d.decision}${d.rule ? ` (rule ${d.rule})` : ""}: ${d.reason}`, params);
      }
    }

    if (this.permissionMode === "deny") {
      this.push("permission_denied", title, params);
      return Promise.resolve({
        outcome: { outcome: "cancelled" },
      } as RequestPermissionResponse);
    }

    if (this.permissionMode === "auto" && !policyParks) {
      // With a policy, never "allow always": Codex turns it into a stored rule (`accept_execpolicy_amendment`) and later
      // calls of that prefix would no longer reach the hub at all. Allow once, so every call is checked.
      const pick = this.policyFile
        ? (options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind !== "allow_always" && !/^reject/.test(o.kind)) ?? options.find((o) => o.kind === "allow_always") ?? options[0])
        : (options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once") ?? options[0]);
      this.push("permission_auto_allow", `${title} -> ${pick?.optionId ?? "none"}`, params);
      return Promise.resolve(
        (pick
          ? { outcome: { outcome: "selected", optionId: pick.optionId } }
          : { outcome: { outcome: "cancelled" } }) as RequestPermissionResponse,
      );
    }

    // "ask": park the request and surface it through agent_status.
    const requestId = randomUUID();
    this.state = "awaiting_permission";
    this.push("permission_requested", `${title} [request_id=${requestId}]`, params);
    this.onLifecycle?.({ event: "waiting_input", detail: `permission requested: ${title}` });
    return new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, {
        requestId,
        toolCall,
        options,
        ...(azureArgs ? { azureArgs } : {}),
        resolve: (optionId) =>
          resolve(
            (optionId
              ? { outcome: { outcome: "selected", optionId } }
              : { outcome: { outcome: "cancelled" } }) as RequestPermissionResponse,
          ),
      });
    });
  }
}

function contentText(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).join("");
  const c = content as any;
  if (c.type === "text" && typeof c.text === "string") return c.text;
  return "";
}

/** A shell, by the program its command line starts. Command runners are what background work runs in. */
const SHELL = /^(cmd|bash|sh|zsh|dash|ksh|fish|pwsh|powershell|wsl|busybox)(\.exe)?$/i;

function programOf(command: string | null): string {
  if (!command) return "?";
  const c = command.trim();
  const first = c.startsWith('"') ? c.slice(1, c.indexOf('"', 1) > 0 ? c.indexOf('"', 1) : undefined) : c.split(/\s+/)[0];
  return first.split(/[\\/]/).pop() ?? first;
}

export function isShellCommand(command: string | null): boolean {
  return SHELL.test(programOf(command));
}
