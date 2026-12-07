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
  PendingPermission,
  PermissionMode,
  ProviderConfig,
  TranscriptEvent,
  Turn,
} from "./types.js";
import type { WorktreeInfo } from "./worktree.js";
import { killTree, treeSpawnOptions } from "./process-tree.js";
import { descendantsOf, listProcesses, type ProcessTable } from "./process-table.js";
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
import { classifyProviderError, refusedBeforeRun, type ProviderErrorKind } from "./provider-errors.js";
import { setupState } from "./setup-state.js";
import { claudeConfigDir, claudeProfileMcpServers, isClaudeProvider, workerLaunchConfigAsync } from "./profile-mcp.js";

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
 * passes the profile's servers itself, without any agent-hub (example's example 2, src/profile-mcp.ts). The adapter merges
 * `options.mcpServers` under the ACP list, so the uplink keeps its name.
 */
export function adapterSessionMeta(provider: string, cfg: ProviderConfig, cwd?: string): Record<string, unknown> | undefined {
  if (!isClaudeProvider(provider, cfg)) return undefined;
  const profile = claudeProfileMcpServers(claudeConfigDir(cfg), cwd).servers;
  const options: Record<string, unknown> = { strictMcpConfig: true };
  if (Object.keys(profile).length) options.mcpServers = profile;
  return { claudeCode: { options } };
}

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
  /** Records this adapter's pid so a hard-killed hub's orphans can be found (example-210). */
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
  lastActivityAt = this.createdAt;

  events: TranscriptEvent[] = [];
  turns: Turn[] = [];
  pendingPermissions = new Map<string, PendingPermission>();
  permissionMode: PermissionMode;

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
  /** Set at spawn; records this adapter so a later hub can recover it (example-210). */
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

  constructor(opts: StartOptions) {
    this.id = opts.id ?? randomUUID();
    this.priorTurns = opts.priorTurns ?? 0;
    this.stopTimeoutMs = opts.stopTimeoutMs ?? 500;
    this.stallAfterMs = opts.stallAfterMs ?? DEFAULT_STALL_AFTER_MS;
    const bg = opts.backgroundWake ?? setupState().comms.on;
    const o = typeof bg === "object" ? bg : {};
    this.bgWake = bg ? { graceMs: o.graceMs ?? 3000, maxChain: o.maxChain ?? 3, retryMs: o.retryMs ?? 5000 } : null;
    this.provider = opts.provider;
    this.cwd = opts.cwd;
    this.model = opts.model;
    this.permissionMode = opts.permissionMode;
    this.maxEvents = opts.maxEvents;
    this.name = opts.name;
    this.runId = opts.runId;
    this.orchestration = opts.orchestration ?? false;
    this.worktree = opts.worktree;
    this.tools = opts.tools;
  }

  // ---------------------------------------------------------------- lifecycle

  async start(opts: StartOptions): Promise<void> {
    // Node refuses to exec .cmd/.bat directly since the CVE-2024-27980 fix (npx.cmd,
    // cursor-agent.cmd), so those go through cmd.exe. Build and quote that command line
    // ourselves — `{shell: true}` with an args array only concatenates (DEP0190), and
    // cmd.exe would otherwise expand `%VAR%` in a provider's args and eat a trailing
    // backslash. See src/win-cmd.ts.
    // The profile's MCP servers reach the worker, but never a second agent-hub (example's example 2, src/profile-mcp.ts).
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
    const viaCmd = needsCmd(launch.command);
    const invocation = viaCmd
      ? cmdInvocation(cmdLine(launch.command, launch.args))
      : { command: launch.command, args: launch.args, options: {} };

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(invocation.command, invocation.args, {
        cwd: opts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: buildEnv(launch),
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
    // Recorded before anything can go wrong with the session: the record is what a later hub
    // uses to end this process if this one is killed outright (example-210).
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
        // taskkill can no longer link them to a dead parent (example-211).
        void this.sweepOrphanedChildren(proc.pid, exitedAt);
      }
      this.owners?.release(this.id, proc.pid);
    });

    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin!) as WritableStream<Uint8Array>,
      this.bgWake
        ? tapAsyncTaskUpdates(Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>)
        : (Readable.toWeb(proc.stdout!) as ReadableStream<Uint8Array>),
    );

    const app = client({ name: "mcp-agent-hub" })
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
              ...(this.bgWake ? { _meta: ASYNC_TASKS_CLIENT_META } : {}),
            },
          } as never)) as Record<string, any>;

          this.agentInfo = init.agentInfo ?? {};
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
                cwd: opts.cwd,
                mcpServers: (opts.mcpServers ?? []) as never,
                ...this.sessionMeta(opts),
              } as never)) as Record<string, any>);

          this.sessionId = opts.resumeSessionId ?? session.sessionId;
          this.configOptions = (session.configOptions ?? []) as SessionConfigOptionInfo[];

          // Three shapes in the wild: Codex advertises a `models` block, the Claude
          // adapter publishes the choice as a `model` entry in `configOptions`, and
          // Antigravity (`agy acp`) publishes both — per-tier ids (`gemini-4-argon-high`)
          // in `models.availableModels` and base family ids (`gemini-4-argon`) in the
          // `model` config option alongside a `thought_level` option. Merge both when
          // both are present so either form can be listed and selected.
          const modelOption = this.findConfigOption("model");
          const fromOption = (modelOption?.options ?? []).map((o) => ({
            modelId: o.value,
            name: o.name,
            description: o.description ?? undefined,
          }));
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

          if (this.permissionMode === "ask") await this.enterAskingMode(session);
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
      cwd: opts.cwd,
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
  async stop(opts: { waitMs?: number } = {}): Promise<void> {
    this.state = "stopped";
    if (this.bgTimer) clearTimeout(this.bgTimer);
    this.bgTimer = null;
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
    return this.beginTurn(structured ? withOutputInstruction(text, structured) : text, structured, undefined, resources);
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
        turn.usage = res?.usage;
        // The provider is working again: what went wrong earlier is history, not status.
        this.lastError = undefined;
        this.stderrTail = "";
      })
      .catch((e: unknown) => {
        const detail = redactSecrets(e instanceof Error ? e.message : String(e));
        const { code, data } = (e ?? {}) as { code?: unknown; data?: unknown };
        const kind = classifyProviderError(detail, data);
        turn.error =
          kind === "auth_required"
            ? `provider "${this.provider}" rejected its credentials (${detail}). Sign in to it again, ` +
              `then dispatch or resume the agent.`
            : kind === "rate_limited"
              ? `provider "${this.provider}" reported a usage or rate limit (${detail}). ` +
                `Wait for the limit to reset, or use another provider.`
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
          this.state = turn.error && !intact ? "failed" : "idle";
          if (turn.error && !intact) this.error = turn.error;
        }
        this.activeTurn = null;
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

  async setModel(modelId: string): Promise<void> {
    if (!this.ctx) throw new Error("no live connection");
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

  async authenticate(methodId: string): Promise<void> {
    if (!this.ctx) throw new Error("no live connection");
    await this.ctx.request(AGENT_METHODS.authenticate, { methodId } as never);
    this.push("authenticated", methodId);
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
    adapterStderr?: string;
  } {
    const stalledSince = this.stalledSince;
    // Redacted: adapters echo request headers and environment into stderr.
    const stderr = opts.stderr ? redactedTail(this.stderrTail, 600) : "";
    return {
      ...(stalledSince
        ? { stalledSince, quietForS: Math.round((Date.now() - Date.parse(stalledSince)) / 1000) }
        : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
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
    if (this.state !== "idle") return `it is ${this.state}`;
    if (this.activeTurn || this.selfTurn) return "a turn is running";
    if (this.pendingPermissions.size > 0) return "a permission request is parked";
    if (this.waiters.length > 0) return "a caller is waiting on it";
    if (this.cancelReserved > 0) return "a steer is in progress";
    if (this.background.active > 0) return `${this.background.active} background task(s) it started are still running`;
    if (this.firingWake || this.bgTimer || this.background.hasPending()) return "a background task will wake it";
    if (this.untrackedBackground) return this.untrackedBackground;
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

  /** Whether wait() would return at once, because no turn is in flight. */
  get settled(): boolean {
    return this.state !== "running" && this.state !== "awaiting_permission" && this.state !== "starting";
  }

  resolvePermission(requestId: string, optionId: string | null): boolean {
    const p = this.pendingPermissions.get(requestId);
    if (!p) return false;
    this.pendingPermissions.delete(requestId);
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
    // Before waking anyone, so a caller's next turn finds the session already free.
    const failure = this.failedTurns.get(turn);
    this.gate?.settle(this.sessionId, this.totalTurns, turn.error, failure && { release: failure.neverRan, kind: failure.kind });
    const payload: TurnEndPayload = { agentId: this.id, turn, state: this.state };
    this.push("turn_end", `stopReason=${turn.stopReason ?? "unknown"}`, { usage: turn.usage });
    this.flushWaiters(payload);
    this.onTurnEnd?.(payload);
    // A task that finished while this turn was running and could not be told about it yet.
    if (this.background.hasPending()) this.scheduleBackgroundWake();
  }

  /**
   * A background task of the agent started or stopped (reported by the adapter, see
   * background-wake.ts). One that stops while no turn is in flight wakes the agent with its result.
   */
  private onAsyncTask(sig: AsyncTaskSignal) {
    if (isAutonomousTurn(sig.id)) {
      if (sig.kind === "spawned") this.beginSelfStartedTurn(sig.description ?? sig.name);
      else if (isTerminalState(sig.state)) this.endSelfStartedTurn(sig.state);
      return;
    }
    const idle = this.state === "idle" && !this.activeTurn;
    const finished = this.background.apply(sig, idle);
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
      this.startTurn(wake.text);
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
   * A tool call that leaves work running after it returns: Claude's Bash or Agent with `run_in_background`. With the
   * adapter's task reports on, BackgroundTasks follows it to its end; without them the hub cannot, so the agent is
   * marked and the idle reaper keeps it.
   */
  private noteBackgroundStart(u: { rawInput?: unknown; title?: string }): void {
    if (this.bgWake || this.untrackedBackground) return;
    const input = u.rawInput as Record<string, unknown> | undefined;
    if (input && typeof input === "object" && input.run_in_background === true) {
      this.untrackedBackground =
        `it started background work (${u.title ?? "a tool call"}) whose end the hub cannot see with comms off, so it is kept until agent_stop`;
    }
  }

  private handleSessionUpdate(params: SessionNotification) {
    this.turnActivity += 1;
    const u = params.update as any;
    const signal = this.bgWake ? signalOfUpdate(u) : null;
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
        this.noteBackgroundStart(u);
        const tc = { id: u.toolCallId, title: u.title, kind: u.kind, status: u.status ?? "pending" };
        if (turn) turn.toolCalls.push(tc);
        this.push(kind, `${u.kind ?? "tool"}: ${u.title}`, u);
        break;
      }
      case "tool_call_update": {
        this.noteBackgroundStart(u);
        const tc = turn?.toolCalls.find((t) => t.id === u.toolCallId);
        if (tc && u.status) tc.status = u.status;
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

  private handlePermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    this.turnActivity += 1;
    const options = ((params as any).options ?? []) as {
      optionId: string;
      name: string;
      kind: string;
    }[];
    const toolCall = (params as any).toolCall;
    const title = toolCall?.title ?? "tool call";

    const kind: string = toolCall?.kind ?? "other";
    if (this.tools && !this.tools.includes(kind as ToolKind)) {
      this.push("permission_denied", `${title} (kind=${kind} not in allowlist)`, params);
      return Promise.resolve({ outcome: { outcome: "cancelled" } } as RequestPermissionResponse);
    }

    if (this.permissionMode === "deny") {
      this.push("permission_denied", title, params);
      return Promise.resolve({
        outcome: { outcome: "cancelled" },
      } as RequestPermissionResponse);
    }

    if (this.permissionMode === "auto") {
      const pick =
        options.find((o) => o.kind === "allow_always") ??
        options.find((o) => o.kind === "allow_once") ??
        options[0];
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
