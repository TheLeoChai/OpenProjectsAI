import { AgentRun, type StartOptions } from "./agent-run.js";
import { publishTurnEnd } from "./hooks.js";
import type { HubConfig, PermissionMode } from "./types.js";

export interface DispatchOptions {
  prompt: string;
  provider?: string;
  model?: string;
  cwd?: string;
  name?: string;
  permissionMode?: PermissionMode;
  mcpServers?: unknown[];
}

/** Process-wide table of live agent conversations, keyed by agent_id. */
export class AgentRegistry {
  private agents = new Map<string, AgentRun>();

  constructor(private config: HubConfig) {}

  list(): AgentRun[] {
    return [...this.agents.values()];
  }

  /** Accepts a full agent_id or any unambiguous prefix (>= 6 chars). */
  get(agentId: string): AgentRun {
    const exact = this.agents.get(agentId);
    if (exact) return exact;
    if (agentId.length >= 6) {
      const matches = this.list().filter((a) => a.id.startsWith(agentId));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) throw new Error(`agent id prefix "${agentId}" is ambiguous`);
    }
    throw new Error(
      `unknown agent_id "${agentId}". Live agents: ${this.list().map((a) => a.id).join(", ") || "(none)"}`,
    );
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
    };

    const run = new AgentRun(start);
    run.onTurnEnd = (payload) =>
      publishTurnEnd(this.config, payload, {
        provider: run.provider,
        model: run.model,
        session_id: run.sessionId,
        name: run.name,
      });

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

  async remove(agentId: string): Promise<void> {
    const run = this.get(agentId);
    await run.stop();
    this.agents.delete(run.id);
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(this.list().map((a) => a.stop()));
    this.agents.clear();
  }
}
