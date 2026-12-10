import path from "node:path";
import os from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { AgentRun, type StartOptions } from "./agent-run.js";
import { hubMcpServer, orchestrationRefusal, uplinkMcpServer, type SessionLinkEnv } from "./nesting.js";
import { publishTurnEnd } from "./hooks.js";
import type { EventBus } from "./events.js";
import type { SessionClient } from "./session-client.js";
import { AgentStore, type AgentRecord } from "./store.js";
import { ClaimStore, TurnGate } from "./claims.js";
import { deliveryNote, memoryDelivery } from "./memory/delivery.js";
import { foldMemory, ruleFold, type Fold } from "./memory/compact.js";
import { memoryOptions } from "./memory/config.js";
import { memoryDir } from "./memory/dir.js";
import { contextTokens, logCall } from "./memory/metrics.js";
import { processSetup } from "./setup-state.js";
import { AdapterOwners, type RecoveryOutcome } from "./adapter-owners.js";
import fs from "node:fs";
import { listProcesses, type ProcessTable } from "./process-table.js";
import { nestedStateDir } from "./nesting.js";
import {
  createWorktree,
  ensureWorktree,
  holdWorktree,
  releaseWorktree,
  type WorktreeInfo,
  type WorktreeRelease,
} from "./worktree.js";
import type { HubInbox } from "./comms.js";
import { accountOfConfigDir } from "./channels/claude-cli.js";
import { confirmAgyRateLimit } from "./channels/antigravity.js";
import { claudeConfigDir, isAgyProvider, isClaudeProvider, isCodexProvider, isDshProvider } from "./profile-mcp.js";
import type { HubConfig, PermissionMode, Turn } from "./types.js";
import type { ToolKind } from "./tool-kinds.js";

export interface DispatchOptions {
  provider?: string;
  model?: string;
  cwd?: string;
  name?: string;
  /** Tag the agent as part of one run (plan), so agent_status(run_id) can list it later. */
  runId?: string;
  permissionMode?: PermissionMode;
  mcpServers?: unknown[];
  /** Expose this hub's own tools inside the agent, so it can orchestrate agents of its own. */
  orchestration?: boolean;
  /** Give the agent a git worktree of its own, cut from the HEAD of the repo `cwd` is in. */
  isolation?: "worktree";
  /** An existing worktree to run in — how a resumed isolated agent gets its tree back. */
  worktree?: WorktreeInfo;
  /** Tool-call kinds the agent may use; anything else it asks permission for is denied. */
  tools?: ToolKind[];
  configOptions?: Record<string, string | boolean>;
  /** Reattach to an existing provider session rather than opening a new one. */
  resumeSessionId?: string;
  id?: string;
  priorTurns?: number;
  /** Throwaway sessions (model listing, auth) that nothing will ever want to resume. */
  ephemeral?: boolean;
  /** Never stopped by the idle reaper. Unset keeps what the agent's record says. */
  keepAlive?: boolean;
}

/** One agent the idle reaper looked at. */
export interface ReapEntry {
  agent_id: string;
  name?: string;
  provider: string;
  idle_minutes: number;
  /** Why it was kept, when it was. */
  reason?: string;
}

export interface ReapReport {
  idle_limit_minutes: number;
  dry_run: boolean;
  /** Stopped (or, in a dry run, would be): idle past the limit with nothing in flight. */
  reaped: ReapEntry[];
  /** Idle past the limit but kept, each with the reason. */
  kept: ReapEntry[];
}

/**
 * Discussion mode. A coding agent's default posture is to go read the repo and
 * start editing; for a design debate we want it to argue, not act. Denying tool
 * calls and switching the provider into plan mode gets a fast conversational
 * partner instead of a contractor.
 */
export const CHAT_CONFIG_OPTIONS: Record<string, string | boolean> = {
  collaboration_mode: "plan",
};

/**
 * Process-wide table of agent conversations, keyed by agent_id. Live runs are held in
 * memory; every run is also recorded in an on-disk store so that after a hub restart a
 * reference to it resumes the provider session instead of failing as "unknown agent".
 */
/**
 * The vendor a configured provider runs, by what it launches as well as its name ("claude-2" and a provider whose
 * command is claude-agent-acp are Claude; "codex-b" and any codex-acp command are Codex; any `agy` command is
 * Antigravity), and the Claude account its config dir names. The daemon finds a vendor's channels (wake, resume) by
 * this, so a second account of any vendor resumes like the first (audit round 17, R17-3).
 */
export function vendorOfProvider(
  key: string,
  env?: Record<string, string>,
  launch?: { command?: string; args?: string[] },
  /** The CLAUDE_CONFIG_DIR the worker really runs with (its provider's, else the one it inherits from the hub). */
  effectiveClaudeDir?: string,
): { vendor: string; account?: string } {
  const cfg = { command: launch?.command ?? "", args: launch?.args ?? [], env };
  const dir = effectiveClaudeDir ?? env?.CLAUDE_CONFIG_DIR;
  if (isClaudeProvider(key, cfg)) {
    const account = dir ? accountOfConfigDir(dir) : undefined;
    return { vendor: "claude", ...(account && account !== "main" ? { account } : {}) };
  }
  if (isCodexProvider(key, cfg)) return { vendor: "codex" };
  if (isAgyProvider(key, cfg)) return { vendor: "antigravity" };
  if (isDshProvider(key, cfg)) return { vendor: "dsh" };
  return { vendor: key };
}

export class AgentRegistry {
  private agents = new Map<string, AgentRun>();
  /** Runs whose start has not finished: not in `agents` yet, but shutdown must stop them too. */
  private starting = new Set<AgentRun>();
  private shuttingDown = false;
  private resuming = new Map<string, Promise<AgentRun>>();
  /** Sessions being replaced by compaction, by agent id: a message for one waits for its new session. */
  private replacing = new Map<string, Promise<void>>();
  readonly store: AgentStore;
  readonly claims: ClaimStore;
  readonly owners: AdapterOwners;
  private sessionClient: SessionClient | null = null;
  private parentSessionId: string | null = null;
  private inbox: HubInbox | null = null;
  /** Agents the idle reaper stopped in this process. A message the daemon hands this hub's inbox brings one back. */
  private readonly reaped = new Set<string>();
  /** A reap in progress, so a resume of the same agent waits for its adapter to be gone first. */
  private readonly reapingNow = new Map<string, Promise<void>>();
  private reapTimer: NodeJS.Timeout | null = null;
  private ownedTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private reapPass: Promise<ReapReport> | null = null;
  /** The worktree lock each live agent holds (review F6): released when its adapter is stopped or reaped. */
  private readonly worktreeLocks = new Map<string, () => void>();
  /** What the last stale adapter sweep did, for agent_status. */
  lastAdapterSweep: { at: string; outcome: RecoveryOutcome } | null = null;

  constructor(
    private config: HubConfig,
    private bus: EventBus | null = null,
  ) {
    this.store = new AgentStore(path.join(config.stateDir, "agents.json"));
    this.claims = new ClaimStore(path.join(config.stateDir, "claims"));
    this.owners = new AdapterOwners(config.stateDir);
  }

  setSessionContext(client: SessionClient | null, parentSessionId: string | null): void {
    this.sessionClient = client;
    this.parentSessionId = parentSessionId;
  }

  /**
   * With the communication contract on: agents this hub holds register the inbox as their
   * delivery channel, and report turn starts as well as ends so the daemon knows idle from running.
   */
  setInbox(inbox: HubInbox | null): void {
    this.inbox = inbox;
  }

  private get comms(): boolean {
    return this.inbox !== null || process.env.AGENT_HUB_COMMS === "1";
  }

  /** The agent's turn start, to the daemon: its recorded state is what the ladder routes on. */
  private lifeSeq = 0;

  /** The agent died while idle, or is parked on a permission: the daemon tells whoever watches it. */
  private reportLifecycle(run: AgentRun, event: "failed" | "waiting_input" | "completed", detail?: string): Promise<unknown> {
    return (
      this.sessionClient
        ?.notify({
          event,
          session_id: run.id,
          agent_id: run.id,
          ...(event === "failed" && detail ? { error: detail } : {}),
          ...(detail && event === "waiting_input" ? { last_assistant_message: detail } : {}),
          event_id: `${run.id}:${event}:${++this.lifeSeq}`,
        })
        .catch(() => undefined) ?? Promise.resolve()
    );
  }

  private reportTurnStart(run: AgentRun): void {
    void this.sessionClient
      ?.notify({ event: "turn_start", session_id: run.id, agent_id: run.id })
      .catch(() => undefined);
  }

  /**
   * End the adapters a previous hub was killed outright before it could stop.
   *
   * Called once at startup. It costs nothing when there is nothing to recover, and it never
   * touches an adapter another live hub sharing the state directory still owns.
   */
  async recoverOrphanedAdapters(): Promise<RecoveryOutcome> {
    return this.owners.recoverOrphans();
  }

  setBus(bus: EventBus | null): void {
    this.bus = bus;
  }

  list(): AgentRun[] {
    return [...this.agents.values()];
  }

  /** Stored agents with no live run in this process — what a restart left behind. */
  resumable(): AgentRecord[] {
    return this.store.list().filter((r) => !this.agents.has(r.agent_id));
  }

  /**
   * Accepts a full agent_id, any unambiguous id prefix, or the friendly `name`
   * given at dispatch. Names are what make a debate readable: the orchestrator
   * talks to "gpt" and "critic", not to two UUIDs.
   */
  get(ref: string): AgentRun {
    const exact = this.agents.get(ref);
    if (exact) return exact;

    const byName = this.list().filter((a) => a.name === ref && a.state !== "stopped");
    if (byName.length === 1) return byName[0];
    if (byName.length > 1) throw new Error(`agent name "${ref}" is ambiguous — use the agent_id`);

    if (ref.length >= 6) {
      const matches = this.list().filter((a) => a.id.startsWith(ref));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw new Error(`agent id prefix "${ref}" is ambiguous`);
    }

    const known = this.list().map((a) => (a.name ? `${a.name} (${a.id})` : a.id));
    const label = (r: AgentRecord) => (r.name ? `${r.name} (${r.agent_id})` : r.agent_id);
    const stopped = this.store.find(ref, { includeStopped: true });
    const stored = this.resumable().filter((r) => !r.stopped_at).map(label);
    throw new Error(
      `unknown agent "${ref}". Live agents: ${known.join(", ") || "(none)"}` +
        (stopped?.stopped_at ? `. ${label(stopped)} was stopped; agent_resume brings it back` : "") +
        (stored.length ? `. Resumable with agent_resume: ${stored.join(", ")}` : ""),
    );
  }

  find(ref: string): AgentRun | null {
    try {
      return this.get(ref);
    } catch {
      return null;
    }
  }

  /**
   * `get`, but an agent that only exists in the store — because the hub restarted
   * under it — is resumed transparently. Agents removed with agent_stop are not.
   */
  async resolve(ref: string): Promise<AgentRun> {
    await this.settleReplacements();
    const live = this.find(ref);
    if (live) return live;
    const record = this.store.find(ref);
    if (!record) return this.get(ref);
    return this.resume(record);
  }

  /**
   * Live-or-resumed lookup that answers null when there is nothing to find. With a `runId`
   * only that run's agents are candidates, so a name reused from an earlier run starts a
   * fresh agent instead of continuing the old one.
   */
  async findOrResume(ref: string, runId?: string): Promise<AgentRun | null> {
    await this.settleReplacements();
    if (runId !== undefined) {
      const matches = (id: string, name?: string) => id === ref || name === ref;
      const live = this.list().find((a) => a.runId === runId && a.state !== "stopped" && matches(a.id, a.name));
      if (live) return live;
      const record = this.store.byRun(runId).find((r) => !r.stopped_at && matches(r.agent_id, r.name));
      return record ? this.resume(record) : null;
    }
    const live = this.find(ref);
    if (live) return live;
    const record = this.store.find(ref);
    return record ? this.resume(record) : null;
  }

  /** Reattach to a stored agent's provider session under its original agent_id. */
  async resume(given: AgentRecord, overrides: Partial<DispatchOptions> = {}, opts: { fresh?: boolean } = {}): Promise<AgentRun> {
    // The record as it is on disk now: another process may have changed it (migrate-runs moving or restoring its tree).
    this.store.reload();
    const record = this.store.find(given.agent_id, { includeStopped: true }) ?? given;
    const live = this.agents.get(record.agent_id);
    if (live && live.state !== "stopped" && live.state !== "failed") return live;

    // Two tool calls arriving together for the same lost agent must share one adapter.
    const pending = this.resuming.get(record.agent_id);
    if (pending) return pending;

    const attempt = (async () => {
      await this.reapingNow.get(record.agent_id);
      if (live) await this.remove(live.id).catch(() => undefined);
      // A fresh session (compaction, or a replacement never prompted, which the provider cannot resume) keeps the agent's
      // id and turn numbering but not the provider's conversation; the memory block is what it starts from.
      const fresh = Boolean(opts.fresh || record.unprimed);
      const run = await this.spawn({
        provider: record.provider,
        model: record.model,
        cwd: record.cwd,
        name: record.name,
        runId: record.run_id,
        permissionMode: record.permission_mode,
        configOptions: record.config_options,
        orchestration: record.orchestration,
        worktree: record.worktree,
        tools: record.tools,
        keepAlive: record.keep_alive,
        ...overrides,
        id: record.agent_id,
        resumeSessionId: fresh ? undefined : record.session_id,
        priorTurns: overrides.priorTurns ?? record.turns,
      });
      if (fresh) {
        const delivery = memoryDelivery(run.cwd, this.config.stateDir);
        if (delivery) {
          run.pendingPrefix = delivery.block;
          run.memory = { ...deliveryNote(delivery, "resume") };
        }
      }
      return run;
    })();
    this.resuming.set(record.agent_id, attempt);
    try {
      return await attempt;
    } catch (e) {
      throw new Error(
        `could not resume agent ${record.name ?? record.agent_id} (session ${record.session_id}): ` +
          (e instanceof Error ? e.message : String(e)),
      );
    } finally {
      this.resuming.delete(record.agent_id);
    }
  }

  /** How old turns are folded when a session is compacted. A later release's worker plugs in here. */
  private fold: Fold = ruleFold;
  setFold(fold: Fold): void {
    this.fold = fold;
  }

  private async settleReplacements(): Promise<void> {
    if (this.replacing.size) await Promise.allSettled([...this.replacing.values()]);
  }

  /**
   * Forced compaction (memory layer): once an idle agent's context passes `memoryCompactTokens`, fold its old turns into the
   * memory and replace its session with a fresh one seeded from the rendered block. Starts at the turn end and returns at
   * once; a message for the agent waits for the new session (`settleReplacements`). Never throws.
   */
  private maybeCompact(run: AgentRun, turn: Turn, state: string): void {
    try {
      if (state !== "idle" || turn.error || turn.backgroundJobs?.length || this.replacing.has(run.id) || this.agents.get(run.id) !== run || !run.isIdleForReplace()) return;
      if (!processSetup().memory.on) return;
      const { compactTokens } = memoryOptions(this.config);
      const tokens = contextTokens(turn.usage);
      if (compactTokens <= 0 || tokens < compactTokens) return;
      const job = this.replaceSession(run, turn.index, tokens)
        .catch((e) => console.error("[agent-hub] memory compaction failed:", e instanceof Error ? e.message : e))
        .finally(() => this.replacing.delete(run.id));
      this.replacing.set(run.id, job);
    } catch (e) {
      console.error("[agent-hub] memory compaction skipped:", e instanceof Error ? e.message : e);
    }
  }

  private async replaceSession(run: AgentRun, through: number, tokens: number): Promise<void> {
    const started = Date.now();
    const dir = memoryDir(run.cwd, this.config.stateDir);
    const folded = await foldMemory(dir, through, this.fold);
    if (!folded.ok) throw new Error(`fold failed: ${folded.message}`);
    // The record is the agent as the store knows it; the run is stopped, then the same agent starts again on a new session.
    this.store.reload();
    const record = this.store.find(run.id, { includeStopped: true });
    if (!record) throw new Error(`no stored record for agent ${run.id}`);
    // A send queued, or a turn started, while the fold ran: stopping now would kill it. The context is still over the
    // cap, so the next idle turn end tries again.
    if (!run.isIdleForReplace()) return;
    const before = run.sessionId;
    await run.stop();
    this.agents.delete(run.id);
    this.releaseWorktreeLock(run.id);
    const fresh = await this.resume(record, { priorTurns: run.totalTurns }, { fresh: true });
    // resume() seeded the block; this run has had no prompt, so a restart before its first turn must not try to resume it.
    this.store.markUnprimed(fresh.id);
    if (fresh.memory) fresh.memory = { ...fresh.memory, at: "compact", compacted_through: through };
    try {
      logCall(dir, { at: new Date().toISOString(), role: "compaction", agent_id: run.id, turn: through, context_tokens: tokens, session_before: before, session_after: fresh.sessionId, version: folded.doc.version, ms: Date.now() - started });
    } catch {
      // A metric that cannot be written never undoes a compaction.
    }
  }

  resolveProvider(name?: string) {
    const key = name ?? this.config.defaultProvider;
    const cfg = this.config.providers[key];
    if (!cfg) {
      throw new Error(
        `unknown provider "${key}". Configured: ${Object.keys(this.config.providers).join(", ")}`,
      );
    }
    return { key, cfg };
  }

  async spawn(opts: DispatchOptions): Promise<AgentRun> {
    const { key, cfg } = this.resolveProvider(opts.provider);
    const permissionMode = opts.permissionMode ?? this.config.permissionMode;
    // The child hub's state dir is keyed by agent_id, so the id has to exist before
    // the mcpServers list is built rather than being minted inside the run.
    const id = opts.id ?? randomUUID();

    // This agent's own credential for the daemon (contract on): the uplink gets it instead of the daemon token.
    const secret = this.inbox ? randomBytes(24).toString("hex") : undefined;
    const sessionLink: SessionLinkEnv | undefined =
      !opts.ephemeral && this.sessionClient && this.parentSessionId
        ? {
            daemonUrl: this.sessionClient.url,
            daemonToken: this.sessionClient.authToken,
            parentSessionId: this.parentSessionId,
            selfSessionId: id,
            clientCli: `acp-${key}`,
            comms: this.inbox !== null,
            uplinkToken: secret,
          }
        : undefined;

    let mcpServers = opts.mcpServers;
    if (opts.orchestration) {
      const refusal = orchestrationRefusal(this.config, permissionMode);
      if (refusal) throw new Error(`orchestration not available: ${refusal}`);
      mcpServers = [...(mcpServers ?? []), hubMcpServer(this.config, id, sessionLink)];
    }
    if (sessionLink) {
      mcpServers = [...(mcpServers ?? []), uplinkMcpServer(sessionLink)];
    }

    let cwd = opts.cwd ?? process.cwd();
    let worktree = opts.worktree;
    // Held from before the tree is checked until the adapter is stopped: a cleanup pass that is removing the tree is
    // waited for, and none starts while the agent runs in it (review F6).
    let releaseLock: (() => void) | undefined;
    if (worktree) {
      releaseLock = await holdWorktree(worktree);
      try {
        await ensureWorktree(worktree);
      } catch (e) {
        releaseLock();
        throw e;
      }
    } else if (opts.isolation === "worktree") {
      const made = await createWorktree(cwd, this.config.stateDir, id, opts.name);
      worktree = made.info;
      cwd = made.cwd;
      releaseLock = await holdWorktree(worktree);
    }

    const start: StartOptions = {
      provider: key,
      providerConfig: cfg,
      cwd,
      model: opts.model,
      mcpServers,
      orchestration: opts.orchestration,
      worktree,
      tools: opts.tools,
      permissionMode,
      ...(this.config.policyFile !== undefined ? { policyFile: this.config.policyFile } : {}),
      vendor: vendorOfProvider(key, cfg.env, cfg).vendor,
      ...(this.sessionClient ? { ownedRegistry: { register: (t: string, pid: number, v: string) => this.sessionClient!.registerOwned(t, pid, v), forget: (t: string) => this.sessionClient!.forgetOwned(t) } } : {}),
      maxEvents: this.config.maxEvents,
      name: opts.name,
      runId: opts.runId,
      configOptions: opts.configOptions,
      id,
      resumeSessionId: opts.resumeSessionId,
      priorTurns: opts.priorTurns,
      stopTimeoutMs: this.config.stopTimeoutMs,
      stallAfterMs: this.config.stallAfterMs,
      owners: this.owners,
      profileDir: path.join(this.config.stateDir, "profiles"),
      // Throwaway sessions (model listing, auth) take no turns worth following up or retrying.
      ...(opts.ephemeral ? {} : { backgroundJobsFollowUp: this.config.backgroundJobsFollowUp, rateLimitRetry: this.config.rateLimitRetry }),
      // agy reports a limit as text only; `agy usage` (read-only, in the provider's own home) confirms it (review of PR #11).
      ...(!opts.ephemeral && isAgyProvider(key, cfg)
        ? { confirmRateLimit: (model: string | undefined) => confirmAgyRateLimit(model, { launch: { command: cfg.command, args: [] }, env: cfg.env }) }
        : {}),
    };

    const run = new AgentRun(start);
    // A resumed agent gets the project's memory with its next prompt (memory layer; src/memory/delivery.ts).
    if (opts.resumeSessionId && !opts.ephemeral) {
      const delivery = memoryDelivery(cwd, this.config.stateDir);
      if (delivery) {
        run.pendingPrefix = delivery.block;
        run.memory = { ...deliveryNote(delivery, "resume") };
      }
    }
    if (!opts.ephemeral) run.gate = new TurnGate(this.claims, (sessionId) => this.store.turnsForSession(sessionId));
    const prior = this.store.find(run.id, { includeStopped: true });
    const createdAt = prior?.created_at ?? run.createdAt;
    const keepAlive = opts.keepAlive ?? prior?.keep_alive;
    const persist = () => {
      if (opts.ephemeral) return;
      this.store.upsert({
        agent_id: run.id,
        name: run.name,
        provider: run.provider,
        model: run.model,
        session_id: run.sessionId,
        cwd: run.cwd,
        permission_mode: run.permissionMode,
        config_options: opts.configOptions,
        orchestration: opts.orchestration ? true : undefined,
        worktree,
        tools: opts.tools,
        created_at: createdAt,
        updated_at: new Date().toISOString(),
        turns: run.totalTurns,
        run_id: opts.runId,
        ...(keepAlive ? { keep_alive: true } : {}),
        ...(run.state === "rate_limited" && run.rateLimit
          ? {
              rate_limited: {
                at: run.rateLimit.at,
                ...(run.rateLimit.resetsAt ? { resets_at: run.rateLimit.resetsAt } : {}),
                message: run.rateLimit.message,
              },
            }
          : {}),
        ...(this.parentSessionId ? { parent_session_id: this.parentSessionId } : {}),
      });
    };

    run.onTurnEnd = (payload) => {
      persist();
      // A correction turn's own text is the corrected object; keep the answer to what was asked.
      const { correctionOf, followUpOf, backgroundJobs, rateLimit } = payload.turn;
      const original = correctionOf !== undefined ? run.turns.find((t) => t.index === correctionOf) : undefined;
      const earlier = followUpOf !== undefined ? run.turns.find((t) => t.index === followUpOf) : undefined;
      const jobs = backgroundJobs?.map((j) => `${j.type ? `${j.type} ` : ""}"${j.label}" (${j.source})`);
      const limited = rateLimit && payload.state === "rate_limited"
        ? {
            ...(rateLimit.resetsAt ? { resets_at: rateLimit.resetsAt } : {}),
            ...(run.rateLimit?.retryAt ? { retry_at: run.rateLimit.retryAt } : {}),
            claim_released: rateLimit.source !== "text",
          }
        : undefined;
      const meta = {
        provider: run.provider,
        model: run.model,
        session_id: run.sessionId,
        name: run.name,
        ...(run.runId ? { run_id: run.runId } : {}),
        ...(original ? { correction_of: original.index, original_text: original.text } : {}),
        ...(earlier ? { follow_up_of: earlier.index, earlier_text: earlier.text } : {}),
        ...(jobs ? { warning: "background_jobs_running", background_jobs: jobs } : {}),
        ...(limited ? { rate_limited: limited } : {}),
      };
      publishTurnEnd(this.config, payload, meta, run.cwd);
      this.maybeCompact(run, payload.turn, payload.state);
      this.bus?.publish({
        type: "turn_end",
        agent_id: payload.agentId,
        name: run.name,
        state: payload.state,
        turn_index: payload.turn.index,
        stop_reason: payload.turn.stopReason,
        // Enough of the reply to decide whether to wake up and act on it.
        preview: payload.turn.text.slice(0, 400),
        error: payload.turn.error,
        ...(jobs ? { warning: "background_jobs_running", background_jobs: jobs } : {}),
        ...(limited ? { rate_limited: limited } : {}),
      });
      if (this.comms) {
        // With the communication contract on, a hub-spawned agent's turn end also goes to the daemon:
        // its bus on the daemon port (/v1/wait, /v1/events), its subscriptions and its session state.
        // An agent the daemon does not know is a 404 (the event is still published there); not fatal.
        void this.sessionClient
          ?.notify({
            event: payload.turn.error ? "failed" : "turn_end",
            session_id: run.id,
            agent_id: run.id,
            last_assistant_message: payload.turn.text.slice(0, 4000),
            ...(payload.turn.error ? { error: String(payload.turn.error) } : {}),
            ...(jobs ? { warning: "background_jobs_running", background_jobs: jobs } : {}),
            ...(limited ? { rate_limited: limited } : {}),
            event_id: `${run.id}:${payload.turn.index}`,
          })
          .catch(() => undefined);
      }
    };

    if (this.comms) {
      run.onTurnStart = () => this.reportTurnStart(run);
      run.onLifecycle = (e) => this.reportLifecycle(run, e.event, e.detail);
    }
    // A message agent_send queued and the hub could not deliver: its sender was told "queued", so it is told this too.
    run.onSendUndelivered = (u) => {
      this.bus?.publish({ type: "queued_send_failed", agent_id: run.id, name: run.name, ...u });
      if (this.sessionClient && this.parentSessionId) {
        void this.sessionClient
          .sendMessage({
            msg_id: `undelivered-${u.send_id}`,
            from_session_id: run.id,
            to_session_id: this.parentSessionId,
            kind: "blocker",
            body:
              `Your message to agent ${run.name ?? run.id} (send ${u.send_id}, queued ${u.queued_at}) was not delivered: ${u.reason}. ` +
              `Nothing of it was sent to the agent. It began: "${u.message_preview.slice(0, 120)}"`,
          })
          .catch(() => undefined);
      }
    };

    // A run still starting (waiting for another hub's mirror, or for its adapter) is stopped by shutdown too.
    this.starting.add(run);
    try {
      await run.start(start);
      if (this.shuttingDown) throw new Error("the hub is shutting down");
    } catch (e) {
      await run.stop().catch(() => undefined);
      releaseLock?.();
      // A tree made for an agent that never started holds nothing worth keeping.
      if (worktree && !opts.worktree) await releaseWorktree(worktree).catch(() => undefined);
      const detail = run.error ?? (e instanceof Error ? e.message : String(e));
      throw new Error(`failed to start provider "${key}": ${detail}`);
    } finally {
      this.starting.delete(run);
    }

    this.agents.set(run.id, run);
    this.reaped.delete(run.id);
    if (releaseLock) {
      this.worktreeLocks.get(run.id)?.();
      this.worktreeLocks.set(run.id, releaseLock);
    }
    persist();
    // What the adapter runs before any work (its CLI, its MCP servers), so the reaper can tell later work apart.
    if (!opts.ephemeral) void run.recordProcessBaseline().catch(() => undefined);
    // A Claude worker runs in its provider's CLAUDE_CONFIG_DIR, else the one this hub's own process has (a hub started by
    // a second-account Claude Code passes its dir on). Recorded as it is, so the account label is the real one and a
    // resume after the hub is gone runs in the same profile (R18-2).
    const claudeDir = isClaudeProvider(key, cfg) ? claudeConfigDir(cfg) : undefined;
    const vendor = vendorOfProvider(key, cfg.env, cfg, claudeDir);
    if (sessionLink && this.sessionClient) {
      const registered = this.sessionClient
        .registerSession({
          session_id: run.id,
          parent_session_id: sessionLink.parentSessionId,
          // The vendor behind a configured provider name ("claude-2" is Claude on a second account): the daemon
          // finds the vendor's channels by it, so a message to this agent after its hub is gone can resume the
          // session through `claude --bg --resume` under the right account instead of finding no resume channel.
          cli_type: `acp-${vendor.vendor}`,
          ...(vendor.account ? { account: vendor.account } : {}),
          provider: run.provider,
          model: run.model ?? null,
          provider_session_id: run.sessionId || null,
          agent_id: run.id,
          name: run.name ?? null,
          run_id: run.runId ?? null,
          cwd: run.cwd,
          worktree_path: run.worktree?.path ?? null,
          // With the contract on, the agent is addressable: the daemon reaches it through the hub's
          // inbox, and `idle` is first-hand (this hub holds the process), not the "active" nobody reported.
          ...(this.inbox
            ? { status: "idle" as const, channel_type: "webhook" as const, channel_endpoint: this.inbox.endpoint }
            : { status: "active" as const, channel_type: "mcp_poll" as const }),
          hub_pid: process.pid,
          host: os.hostname(),
          ...(secret ? { secret } : {}),
          // What this agent can call to answer, so the envelope names a tool it really has.
          channel_endpoint: {
            ...(this.inbox ? this.inbox.endpoint : {}),
            ...(vendor.vendor === "claude" ? { config_dir: claudeDir ? path.resolve(claudeDir) : null } : {}),
            // How this hub answers the agent's permission requests: a resume after the hub is gone passes the vendor's
            // own flags for the same posture (src/channels/resume-posture.ts), since no client is there to ask.
            hub_permission_mode: run.permissionMode,
            // The dispatch's tool allowlist narrows `auto`: a resume must not get the vendor's approve-everything flag.
            ...(run.tools ? { hub_tools: [...run.tools], ...(run.toolsEnforcement ? { hub_tools_enforcement: run.toolsEnforcement.level } : {}) } : {}),
            // chat_mode held the live agent to discussion even under an explicit `auto`: its resume is restricted too.
            ...(opts.configOptions?.collaboration_mode === CHAT_CONFIG_OPTIONS.collaboration_mode ? { hub_chat_mode: true } : {}),
            // Every tool it really has: with the contract on the uplink also carries peer_send, which reaches any
            // agent by name. Without it here the envelope told a worker it had no tool to answer its sender, and
            // it answered its parent instead.
            tools: [...(opts.orchestration ? ["agent_send"] : []), ...(this.inbox ? ["peer_send"] : []), "parent_message"],
          },
        })
        .catch(() => undefined);
      // With the contract on, an agent is addressable by name the moment spawn returns.
      if (this.inbox) await registered;
    }
    return run;
  }

  /**
   * Deliberate removal: the agent is also retired from the store, so it stays gone. An
   * isolated agent's worktree goes with it unless the agent left work in it.
   */
  async remove(ref: string): Promise<{ worktree?: WorktreeRelease }> {
    const run = this.get(ref);
    // A worktree agent's adapter runs in the tree it is about to be removed from: give it time to be gone.
    await run.stop(run.worktree ? { waitMs: 5_000 } : {});
    // Stopped on purpose: whoever watches it is told it is done, before the session row says stopped.
    if (this.comms) await this.reportLifecycle(run, "completed", "stopped");
    this.agents.delete(run.id);
    this.releaseWorktreeLock(run.id);
    this.store.markStopped(run.id);
    if (this.sessionClient) {
      void this.sessionClient.updateSession(run.id, { status: "stopped" }).catch(() => undefined);
    }
    return run.worktree ? { worktree: await releaseWorktree(run.worktree) } : {};
  }

  /** Retire an agent that is only on disk — lost in a restart, so there is no process to stop. */
  async retire(record: AgentRecord): Promise<{ worktree?: WorktreeRelease }> {
    this.store.markStopped(record.agent_id);
    if (this.sessionClient) {
      void this.sessionClient.updateSession(record.agent_id, { status: "stopped" }).catch(() => undefined);
    }
    return record.worktree ? { worktree: await releaseWorktree(record.worktree) } : {};
  }

  /**
   * Process exit. Deliberately leaves the store untouched — these agents were not
   * stopped by anyone, and the next hub process should be able to pick them up.
   * Stops run in parallel, each bounded by stopTimeoutMs, so the whole thing finishes
   * before an MCP client's 2 s grace runs out and it force-kills the hub.
   */
  async shutdown(): Promise<void> {
    this.stopHousekeeping();
    // With the contract on, the daemon is told these agents are gone, so a message to one is
    // reported unreachable instead of being retried at an inbox that no longer exists.
    this.shuttingDown = true;
    const told = this.comms && this.sessionClient ? this.list().map((a) => this.sessionClient!.updateSession(a.id, { status: "stopped" })) : [];
    // A run still starting is stopped too: its start sees the stop and spawns no adapter (src/agent-run.ts).
    await Promise.allSettled([...this.list().map((a) => a.stop()), ...[...this.starting].map((r) => r.stop()), ...told]);
    this.agents.clear();
    for (const id of [...this.worktreeLocks.keys()]) this.releaseWorktreeLock(id);
  }

  /** The live agent this hub holds under exactly this id, if any. */
  held(id: string): AgentRun | undefined {
    return this.agents.get(id);
  }

  /**
   * `held`, but an agent the idle reaper stopped in this process is resumed first: the daemon delivers a message for it
   * to this hub's inbox, and the message must reach the agent with its history, not be refused as "no such agent".
   */
  async heldOrRevive(id: string): Promise<AgentRun | undefined> {
    const live = this.agents.get(id);
    if (live) return live;
    // Reaped here, or by an earlier process of this hub (review F10): the record says so, and nothing holds it.
    this.store.reload();
    const record = this.store.find(id);
    if (!record || record.agent_id !== id) return undefined;
    if (!this.reaped.has(id) && !(record.reaped_at && !record.stopped_at)) return undefined;
    try {
      return await this.resume(record);
    } catch (e) {
      console.error(`[agent-hub] could not resume reaped agent ${id}:`, e instanceof Error ? e.message : String(e));
      return undefined;
    }
  }

  /** The adapter pid this hub runs for an agent now, if any, counting agents still starting. */
  private heldPid(agentId: string): number | undefined {
    const live = this.agents.get(agentId);
    if (live?.adapterPid !== undefined) return live.adapterPid;
    for (const r of this.starting) if (r.id === agentId && r.adapterPid !== undefined) return r.adapterPid;
    return undefined;
  }

  /** End adapters this hub started whose agent it no longer holds, and those of hubs that have exited. */
  async sweepStaleAdapters(): Promise<RecoveryOutcome> {
    const outcome = await this.owners.sweepStale((id) => this.heldPid(id));
    this.lastAdapterSweep = { at: new Date().toISOString(), outcome };
    for (const a of outcome.stopped) {
      console.error(`[agent-hub] ended stale adapter pid ${a.pid} (agent ${a.agent_id}), whose agent no hub holds, with ${a.descendants} descendant process(es)`);
    }
    return outcome;
  }

  /**
   * Whether anyone is blocked on a reply to or from this agent (wait_for_reply), as the daemon knows it. Null when the
   * daemon could not be asked: then the agent is kept, since a stop could cut off a reply someone waits for.
   */
  private async replyWaits(agentId: string): Promise<number | null> {
    if (!this.sessionClient) return 0;
    try {
      return await this.sessionClient.replyWaits(agentId);
    } catch {
      return null;
    }
  }

  /**
   * Stop the adapters of agents idle past `idleReapMs` (the idle-cleanup rule), so they do not hold memory. The agent
   * is not stopped in the agent_stop sense: its record stays, marked with why, so any tool or message that names it
   * resumes it with its history. Never reaped: an agent with a turn running, a parked permission, a caller in
   * agent_wait, a background task to wake it for, a pending wait_for_reply, or keep_alive set. One pass at a time.
   */
  reapIdle(opts: { dryRun?: boolean; now?: number; limitMs?: number; table?: ProcessTable } = {}): Promise<ReapReport> {
    if (this.reapPass && !opts.dryRun) return this.reapPass;
    const pass = this.reapIdleOnce(opts);
    if (opts.dryRun) return pass;
    this.reapPass = pass.finally(() => (this.reapPass = null));
    return this.reapPass;
  }

  private async reapIdleOnce(opts: { dryRun?: boolean; now?: number; limitMs?: number; table?: ProcessTable }): Promise<ReapReport> {
    const limitMs = opts.limitMs ?? this.config.idleReapMs ?? 0;
    const report: ReapReport = { idle_limit_minutes: Math.round(limitMs / 6000) / 10, dry_run: Boolean(opts.dryRun), reaped: [], kept: [] };
    if (limitMs <= 0) return report;
    // keep_alive may have been set by another process (the CLI, a sibling hub).
    this.store.reload();
    // A caller that has just read the process table passes it; otherwise it is read once, when first needed.
    let table: ProcessTable | null | undefined = opts.table;
    for (const run of this.list()) {
      if (run.state === "stopped") continue;
      const now = opts.now ?? Date.now();
      const idleMs = now - Date.parse(run.lastActivityAt);
      if (!(idleMs >= limitMs)) continue;
      const entry: ReapEntry = { agent_id: run.id, ...(run.name ? { name: run.name } : {}), provider: run.provider, idle_minutes: Math.floor(idleMs / 60_000) };
      const kept = (reason: string) => report.kept.push({ ...entry, reason });
      const record = this.store.find(run.id, { includeStopped: true });
      if (!record || record.stopped_at) {
        kept("it has no resumable record (a throwaway session), so stopping it would lose it");
        continue;
      }
      if (record.keep_alive) {
        kept("keep_alive is set");
        continue;
      }
      if (this.resuming.has(run.id)) {
        kept("it is being resumed");
        continue;
      }
      const blocker = run.idleBlocker();
      if (blocker) {
        kept(blocker);
        continue;
      }
      // Review F4: a sub-orchestrator's child hub and its workers are processes under its adapter; a stop would end them.
      const children = run.orchestration ? this.liveChildren(run.id) : 0;
      if (children !== 0) {
        kept(children === null ? "it is a sub-orchestrator and its child hub's agents could not be read" : `it is a sub-orchestrator with ${children} live agent(s) of its own`);
        continue;
      }
      const waits = await this.replyWaits(run.id);
      if (waits === null) {
        kept("the daemon could not be asked whether a reply is awaited (wait_for_reply)");
        continue;
      }
      if (waits > 0) {
        kept(`${waits} wait_for_reply call(s) are waiting on a reply to or from it`);
        continue;
      }
      // Review F3: work a shell left running under the adapter (a background build, a Codex background terminal), which
      // the hub sees in no other way. Read once per pass; unreadable means the hub cannot tell, so it keeps the agent.
      // An adapter that has already exited (a run that failed when it died) has no tree left to look at.
      if (table === undefined && !run.exited) table = await listProcesses(3);
      const bg = run.exited ? [] : table ? run.backgroundProcesses(table) : null;
      if (bg === null) {
        kept(table ? "its process tree has not been recorded yet, so background work cannot be ruled out" : "the process table could not be read, so background work cannot be ruled out");
        continue;
      }
      if (bg.length) {
        kept(`background work is still running under it: ${bg.slice(0, 3).join(", ")}${bg.length > 3 ? ` and ${bg.length - 3} more` : ""}`);
        continue;
      }
      if (opts.dryRun) {
        report.reaped.push(entry);
        continue;
      }
      // The daemon was asked over the network: anything that started in the meantime keeps the agent.
      const late =
        run.idleBlocker() ??
        ((opts.now ?? Date.now()) - Date.parse(run.lastActivityAt) < limitMs ? "it became active" : null) ??
        (this.store.reload(), this.store.find(run.id)?.keep_alive ? "keep_alive is set" : null);
      if (late || this.agents.get(run.id) !== run) {
        kept(late ?? "it was replaced");
        continue;
      }
      await this.reap(run, idleMs, limitMs);
      report.reaped.push(entry);
    }
    return report;
  }

  private async reap(run: AgentRun, idleMs: number, limitMs: number): Promise<void> {
    const minutes = Math.floor(idleMs / 60_000);
    const reason = `idle for ${minutes} minute(s), past the ${Math.round(limitMs / 60_000)} minute limit; its adapter was stopped to free memory`;
    // Out of the live table first, so no tool picks the dying run; a resume meanwhile waits on reapingNow.
    this.agents.delete(run.id);
    this.reaped.add(run.id);
    this.releaseWorktreeLock(run.id);
    const done = (async () => {
      this.store.markReaped(run.id, reason);
      // Nobody is waiting on a reap, so the adapter gets longer to go than a tool call's stop allows.
      await run.stop({ waitMs: 5_000 }).catch(() => undefined);
    })();
    this.reapingNow.set(run.id, done);
    try {
      await done;
    } finally {
      this.reapingNow.delete(run.id);
    }
    console.error(`[agent-hub] reaped ${run.name ?? run.id}: ${reason}. A message or agent_resume brings it back with its history.`);
    // Review F7: an adapter that outlived the stop keeps its ownership record; the sweep ends it.
    if (!run.exited) setTimeout(() => void this.sweepStaleAdapters().catch(() => undefined), 15_000).unref();
    this.bus?.publish({ type: "agent_reaped", agent_id: run.id, name: run.name, idle_minutes: minutes, reason });
    // One notice to the agent's owner: with comms on, the daemon queues it to the session that dispatched the agent.
    if (this.comms) {
      void this.sessionClient
        ?.notify({ event: "reaped", session_id: run.id, agent_id: run.id, error: reason, event_id: `${run.id}:reaped:${Date.now()}` })
        .catch(() => undefined);
    }
  }

  /** The reaper's timer, and the stale adapter sweep's (every ten minutes). Both unref'd: neither keeps the hub up. */
  startHousekeeping(): void {
    this.watchOwned();
    const limit = this.config.idleReapMs ?? 0;
    if (limit > 0 && !this.reapTimer) {
      const every = Math.max(5_000, Math.min(60_000, Math.floor(limit / 4)));
      this.reapTimer = setInterval(() => void this.reapIdle().catch((e) => console.error("[agent-hub] idle reaper failed:", e)), every);
      this.reapTimer.unref();
    }
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => void this.sweepStaleAdapters().catch((e) => console.error("[agent-hub] adapter sweep failed:", e)), 10 * 60_000);
      this.sweepTimer.unref();
    }
  }

  /**
   * The session daemon keeps ownership registrations in memory only (src/policy/owned.ts), so a restart forgets every
   * adapter this hub started. The hub watches the daemon's health: a new pid, or more hook claims for tokens it does not
   * know, and it registers its live adapters again (W3).
   */
  private watchOwned(everyMs = 2000): void {
    const client = this.sessionClient;
    if (!client || !this.config.policyFile || this.ownedTimer) return;
    let pid: number | undefined;
    let unknown = 0;
    const tick = async () => {
      let h;
      try {
        h = await client.health(1500);
      } catch {
        return; // Down: the next answer from a new daemon is a new pid.
      }
      const changed = (pid !== undefined && h.pid !== pid) || (h.owned_unknown ?? 0) > unknown;
      pid = h.pid;
      unknown = h.owned_unknown ?? 0;
      if (changed) await Promise.allSettled(this.list().map((a) => a.registerOwned()));
    };
    this.ownedTimer = setInterval(() => void tick().catch(() => undefined), everyMs);
    this.ownedTimer.unref();
  }

  stopHousekeeping(): void {
    if (this.ownedTimer) clearInterval(this.ownedTimer);
    this.ownedTimer = null;
    if (this.reapTimer) clearInterval(this.reapTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.reapTimer = this.sweepTimer = null;
  }

  private releaseWorktreeLock(agentId: string): void {
    const release = this.worktreeLocks.get(agentId);
    this.worktreeLocks.delete(agentId);
    release?.();
  }

  /**
   * How many agents a sub-orchestrator's child hub has running, from that hub's adapter records (`<stateDir>/nested/
   * <agent_id>/adapters`): a record whose adapter pid is alive counts. Null when the folder exists but cannot be read.
   */
  private liveChildren(agentId: string): number | null {
    const dir = path.join(nestedStateDir(this.config, agentId), "adapters");
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
    }
    let n = 0;
    for (const name of names) {
      const pid = Number(/\.(\d+)\.json$/.exec(name)?.[1]);
      if (!(pid > 0)) continue;
      try {
        process.kill(pid, 0);
        n++;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EPERM") n++;
      }
    }
    return n;
  }

  /** keep_alive on a recorded agent (live or not). False when there is no such record. */
  setKeepAlive(agentId: string, on: boolean): boolean {
    return this.store.setKeepAlive(agentId, on);
  }
}
