import { AgentRun, type StartOptions } from "./agent-run.js";
import { publishTurnEnd } from "./hooks.js";
import type { EventBus } from "./events.js";
import type { HubConfig, PermissionMode } from "./types.js";

export interface DispatchOptions {
  provider?: string;
  model?: string;
  cwd?: string;
  name?: string;
  permissionMode?: PermissionMode;
  mcpServers?: unknown[];
  configOptions?: Record<string, string | boolean>;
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

/** Process-wide table of live agent conversations, keyed by agent_id. */
export class AgentRegistry {
  private agents = new Map<string, AgentRun>();

  constructor(
    private config: HubConfig,
    private bus: EventBus | null = null,
  ) {}

  setBus(bus: EventBus | null): void {
    this.bus = bus;
  }

  list(): AgentRun[] {
    return [...this.agents.values()];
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
    throw new Error(`unknown agent "${ref}". Live agents: ${known.join(", ") || "(none)"}`);
  }

  find(ref: string): AgentRun | null {
    try {
      return this.get(ref);
    } catch {
      return null;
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
    const start: StartOptions = {
      provider: key,
      providerConfig: cfg,
      cwd: opts.cwd ?? process.cwd(),
      model: opts.model,
      mcpServers: opts.mcpServers,
      permissionMode: opts.permissionMode ?? this.config.permissionMode,
      maxEvents: this.config.maxEvents,
      name: opts.name,
      configOptions: opts.configOptions,
    };

    const run = new AgentRun(start);
    run.onTurnEnd = (payload) => {
      const meta = {
        provider: run.provider,
        model: run.model,
        session_id: run.sessionId,
        name: run.name,
      };
      publishTurnEnd(this.config, payload, meta);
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
      });
    };

    try {
      await run.start(start);
    } catch (e) {
      await run.stop().catch(() => undefined);
      const detail = run.error ?? (e instanceof Error ? e.message : String(e));
      throw new Error(`failed to start provider "${key}": ${detail}`);
    }

    this.agents.set(run.id, run);
    return run;
  }

  async remove(ref: string): Promise<void> {
    const run = this.get(ref);
    await run.stop();
    this.agents.delete(run.id);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(this.list().map((a) => a.stop()));
    this.agents.clear();
  }
}
