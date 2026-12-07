import type { PromptSource } from "./message-file.js";
import type { ProviderDescriptor } from "./providers/descriptor.js";

export type AgentState =
  | "starting"
  | "idle"
  | "running"
  | "awaiting_permission"
  | "completed"
  | "failed"
  | "stopped";

export interface TranscriptEvent {
  seq: number;
  ts: string;
  turn: number;
  /** ACP sessionUpdate discriminator, or a hub-generated kind. */
  kind: string;
  /** Human-readable one-line rendering. */
  text?: string;
  /** Raw ACP payload, kept for `include_raw` consumers. */
  raw?: unknown;
}

export interface Turn {
  index: number;
  prompt: string;
  startedAt: string;
  endedAt?: string;
  stopReason?: string;
  /** Concatenated agent_message_chunk text for this turn. */
  text: string;
  /** Concatenated agent_thought_chunk text for this turn. */
  thought: string;
  toolCalls: { id: string; title: string; kind?: string; status?: string }[];
  usage?: Record<string, unknown>;
  error?: string;
  /** This turn was asked for output matching a JSON Schema (output_schema). */
  structuredRequested?: boolean;
  /** The parsed, validated object, once the exchange has settled. */
  structured?: unknown;
  /** Why no valid object was obtained, once retries ran out. */
  structuredError?: string[];
  /** Set on a hub-sent correction turn: the index of the turn whose output it corrects. */
  correctionOf?: number;
  /** The message body came from a file (message_file / prompt_file). */
  promptSource?: PromptSource;
  /** The agent started this turn itself, for example when its background task finished (`prompt` says why). */
  selfStarted?: boolean;
}

export interface PendingPermission {
  requestId: string;
  toolCall: unknown;
  options: { optionId: string; name: string; kind: string }[];
  resolve: (optionId: string | null) => void;
}

export type PermissionMode = "auto" | "deny" | "ask";

export interface ProviderConfig {
  /** Executable to spawn. */
  command: string;
  args: string[];
  env?: Record<string, string>;
  /**
   * Inherited environment variables to remove before spawning. Needed for adapters
   * that refuse to run inside another agent's session by sniffing for its markers.
   */
  unsetEnv?: string[];
  /** Human label shown in listings. */
  label?: string;
  /**
   * What this provider can do for each operation of the communication contract. Optional: the
   * hub has a descriptor for each shipped provider and a generic ACP one, and this replaces it
   * (a new CLI needs no code). Read only while `comms` is on.
   */
  capabilities?: ProviderDescriptor;
}

export interface HubConfig {
  providers: Record<string, ProviderConfig>;
  defaultProvider: string;
  permissionMode: PermissionMode;
  /** Shell command run when a turn ends. Receives AGENT_HUB_* env vars. */
  onTurnEnd?: string;
  /** URL POSTed with the turn summary when a turn ends. */
  webhookUrl?: string;
  /** Where run state + turn markers are written. */
  stateDir: string;
  /** Max transcript events retained in memory per agent. */
  maxEvents: number;
  /** Port for the local wake-up event bus. 0 disables it. */
  eventsPort: number;
  /**
   * The communication contract (docs/design/comms-contract.md): report each provider's
   * capability descriptor under `capabilities` and let `capabilities` blocks in provider
   * entries take effect. Off by default, so the hub behaves as it always has. The delivery
   * daemon reads the same AGENT_HUB_COMMS variable.
   */
  comms?: boolean;
  /**
   * Hub memory (not built yet). On, the hub refuses to start an agent whose model has a context window under 1M tokens
   * (example's example 4). AGENT_HUB_MEMORY=1 or `memory: true` in the config file; the env var wins.
   */
  memory?: boolean;
  /** Optional bearer token for the event bus. */
  eventsToken?: string;
  /** Check npm for newer provider adapters at startup. Off means never phone home. */
  updateCheck: boolean;
  /** Install newer adapters automatically at startup. Off by default. */
  autoUpdate: boolean;
  /** 0 for a hub started by a human's MCP client, 1 for one running inside a dispatched agent. */
  hubDepth: number;
  /** How deep dispatched agents may orchestrate agents of their own. 0 forbids it. */
  maxNestingDepth: number;
  /** Correction turns sent when a reply does not match its output_schema. Default 1. */
  structuredRetries?: number;
  /**
   * How long stopping an agent waits for its adapter to close the session, and then to exit
   * after SIGTERM, before it is killed outright. Default 500. Shutdown has to finish inside
   * the 2 s an MCP client gives a server before force-killing it. Windows has neither
   * step: its tree kill is immediate (see AgentRun.stop), and only bounds the wait on taskkill.
   */
  stopTimeoutMs?: number;
  /**
   * How long a running turn may go without any adapter output before agent_status and
   * agent_wait report it as stalled. Default 120000. A hint only: nothing is cancelled.
   */
  stallAfterMs?: number;
  /**
   * How long a live agent may sit idle (no turn, no adapter output) before the hub stops its adapter to free memory.
   * The agent stays resumable: a message or agent_resume brings it back with its history. Default 30 minutes; 0 turns
   * the reaper off. AGENT_HUB_IDLE_REAP_MS or `idleReapMs` in the config file.
   */
  idleReapMs?: number;
  /**
   * How often the daemon runs file cleanup (worktrees, mirrors, temp files, old turn logs). Default 6 hours; 0 runs it
   * only at daemon start. AGENT_HUB_CLEANUP_INTERVAL_MS or `cleanupIntervalMs`.
   */
  cleanupIntervalMs?: number;
  /**
   * Days a file the hub made is kept after it was last used before cleanup may remove it: turn logs of stopped agents,
   * unused profile mirrors, resume configs, spilled messages. Default 14. AGENT_HUB_FILE_RETENTION_DAYS or
   * `fileRetentionDays`.
   */
  fileRetentionDays?: number;
  /** Largest file message_file / prompt_file will send. Default 256 KiB. */
  messageFileMaxBytes?: number;
  /** Archive root (e.g. example\example) for offloaded runs and worktrees. */
  archiveDir?: string;
  /** Offload stopped runs/worktrees to archiveDir on agent_stop / hub shutdown. */
  archiveOnStop?: boolean;
  /** Port for the singleton cross-CLI SessionDaemon. 0 disables it. */
  daemonPort?: number;
  /** Explicit daemon URL (set by a parent hub for nested hubs / uplink servers). */
  daemonUrl?: string;
  /** Explicit daemon bearer token (set by a parent hub for nested hubs / uplink servers). */
  daemonToken?: string;
  /** SQLite path for the cross-CLI session registry. */
  sessionsDbPath?: string;
  /** Token file path for the singleton daemon. */
  daemonTokenFile?: string;
  /** Calling CLI identifier (e.g. claude-code, codex, antigravity, cursor, opencode). */
  clientCli?: string;
  /** Parent session id when this hub runs inside a spawned subagent. */
  parentSessionId?: string;
  /** Pre-assigned session id for this hub process in the session registry. */
  selfSessionId?: string;
}
