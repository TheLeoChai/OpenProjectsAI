import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_MAX_NESTING_DEPTH, parseDepth } from "./nesting.js";
import { DEFAULT_MESSAGE_FILE_MAX_BYTES } from "./message-file.js";
import { DEFAULT_DAEMON_PORT } from "./session-daemon.js";
import type { HubConfig, ProviderConfig } from "./types.js";
import { processSetup } from "./setup-state.js";
import { hubDir, normalizeEnv } from "./names.js";

const require_ = createRequire(import.meta.url);

/** Idle agents are stopped so they do not hold memory. Half an hour keeps a working session warm. */
export const DEFAULT_IDLE_REAP_MS = 30 * 60_000;
export const DEFAULT_CLEANUP_INTERVAL_MS = 6 * 60 * 60_000;
export const DEFAULT_FILE_RETENTION_DAYS = 14;

/**
 * Resolve an ACP adapter from our own dependency tree so the common case needs no
 * global install, no `npx` round-trip, and no shell (Windows cannot spawn a .cmd
 * directly). Returns null when the package isn't present, so callers can fall back.
 *
 * Keeping adapters as real dependencies also pins the model catalogue: the list an
 * agent advertises comes from the adapter's own vendor SDK, so a stale adapter shows
 * a stale set of models. Bump these when a new model doesn't appear in agent_models.
 */
function bundledAdapter(pkg: string, label: string): ProviderConfig | null {
  try {
    // Through the manifest's `bin`, not a deep import of dist/index.js: claude-agent-acp
    // 0.103 added an `exports` map that hides dist/, so the deep path now throws.
    const manifest = require_.resolve(`${pkg}/package.json`);
    const { bin } = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const rel = typeof bin === "string" ? bin : Object.values(bin ?? {})[0];
    if (!rel) return null;
    return { command: process.execPath, args: [path.resolve(path.dirname(manifest), rel)], label };
  } catch {
    return null;
  }
}

const NPX = process.platform === "win32" ? "npx.cmd" : "npx";

/**
 * Extensions to try per PATH directory, in the order Windows itself would run them.
 *
 * The bare name must come last there. `npm install` lays an extensionless POSIX
 * shell shim down beside the `.cmd` one, and trying the bare name first picked that shim and
 * then failed with ENOENT, because Windows cannot start a shell script. It stays in the list
 * as a last resort, for an extensionless native binary that CreateProcess can in fact run.
 */
function pathExtensions(): string[] {
  if (process.platform !== "win32") return [""];
  const pathext = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean)
    .map((e) => (e.startsWith(".") ? e : `.${e}`).toLowerCase());
  return [...pathext, ""];
}

/**
 * Cursor renamed its CLI binary from `cursor-agent` to `agent`, and both are in the
 * wild. Probe PATH for the specific name first so we never grab an unrelated `agent`
 * off someone's PATH when the real thing is installed under its old name.
 */
export function resolveCursorCommand(pathValue = process.env.PATH ?? ""): string {
  const exts = pathExtensions();
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  for (const name of ["cursor-agent", "agent"]) {
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  // Not installed yet: name it so the failure says something useful.
  return process.platform === "win32" ? "cursor-agent.cmd" : "cursor-agent";
}

/**
 * Probe PATH for the Antigravity CLI binary (`agy`) in PATHEXT order so Windows resolves
 * `agy.exe` or `agy.cmd` directly rather than an extensionless POSIX shim. On Windows, when PATH has none, the
 * installer's own folder (agy/bin/agy.exe under %LOCALAPPDATA%) is used if it is there.
 */
export function resolveAntigravityCommand(pathValue = process.env.PATH ?? "", localAppData = process.env.LOCALAPPDATA): string {
  const exts = pathExtensions();
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, "agy" + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  // Where the Windows installer puts it, which a shell started before the install (or by a service) does not list.
  if (process.platform === "win32" && localAppData) {
    const installed = path.join(localAppData, "agy", "bin", "agy.exe");
    if (fs.existsSync(installed)) return installed;
  }
  return process.platform === "win32" ? "agy.exe" : "agy";
}

/**
 * Probe PATH for the DeepSeek Harness binary (`dsh`), in PATHEXT order so Windows runs `dsh.cmd` (an npm shim) and not
 * the extensionless POSIX shim beside it.
 */
export function resolveDshCommand(pathValue = process.env.PATH ?? ""): string {
  const exts = pathExtensions();
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = path.join(dir, "dsh" + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return process.platform === "win32" ? "dsh.cmd" : "dsh";
}

/**
 * The sandbox a dsh worker runs in. dsh's default `workspace-write` sandbox grants itself write access to the workspace
 * through the Windows ACL, and that grant fails under some folders (`SetNamedSecurityInfoW failed (Win32 5)`, seen under
 * a plain `C:\work` tree): every tool call then fails, and a policy hook run through the same sandbox silently does not
 * run. So on Windows the hub starts dsh with `danger-full-access` unless the caller's environment or the provider entry
 * already names a mode (`DSH_PERMISSION_MODE`: read-only, workspace-write or danger-full-access). Elsewhere dsh keeps
 * its own default. The sandbox is not what stops a dsh agent: the hub's tool-call policy is (docs/reference.md).
 */
export function dshWorkerEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> | undefined {
  if (platform !== "win32" || env.DSH_PERMISSION_MODE) return undefined;
  return { DSH_PERMISSION_MODE: "danger-full-access" };
}

/**
 * The adapter refuses to start when it detects Claude Code's own session markers
 * ("cannot be launched inside another Claude Code session"). Since this server is
 * normally spawned *by* Claude Code, those markers are always inherited — strip them
 * so a Claude agent can be one voice in a panel.
 */
const CLAUDE_SESSION_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
];

function builtinProviders(): Record<string, ProviderConfig> {
  const providers: Record<string, ProviderConfig> = {
    gemini: {
      command: NPX,
      args: ["-y", "@google/gemini-cli", "--experimental-acp"],
      label: "Google Gemini CLI",
    },
    // Google Antigravity CLI speaks ACP natively (`agy acp`), exposing Gemini 4 Argon,
    // Gemini 3.8 Flash, and partner models. Requires `agy` on PATH; authenticate with
    // an interactive `agy` session or `agy acp --login`.
    antigravity: {
      command: resolveAntigravityCommand(),
      args: ["acp"],
      label: "Google Antigravity CLI (Gemini 4 Argon, Gemini 3.8 Flash)",
    },
    // Cursor CLI speaks ACP natively (`cursor-agent acp`), so a Cursor
    // subscription reaches Grok/Composer/etc through the same tools. Requires
    // the cursor-agent binary on PATH; sign in with `cursor-agent login`.
    cursor: {
      command: resolveCursorCommand(),
      args: ["acp"],
      label: "Cursor CLI (Grok, Composer, and the rest of the Cursor pool)",
    },
  };
  // DeepSeek Harness speaks ACP natively (`dsh acp`, the profile named acp). A labs feature: the built-in entry exists only
  // when labs is enabled (an entry named dsh in the config file always works). Models, keys and the plugin come from the
  // dsh home ($DSH_HOME, else ~/.dsh); `node dist/setup.js dsh` installs the hub's plugin and MCP entry there.
  if (processSetup().labs.on) {
    providers.dsh = {
      command: resolveDshCommand(),
      args: ["acp"],
      label: "DeepSeek Harness (dsh acp)",
      ...(dshWorkerEnv() ? { env: dshWorkerEnv() } : {}),
    };
  }

  providers.codex =
    bundledAdapter("@agentclientprotocol/codex-acp", "OpenAI Codex (ChatGPT sub or API key)") ??
    { command: NPX, args: ["-y", "@agentclientprotocol/codex-acp"], label: "OpenAI Codex" };

  // Note the package name: `@zed-industries/claude-code-acp` still exists but has not
  // moved since March and pins an old Agent SDK, so it advertises a stale model list.
  const claudeLabel = "Anthropic Claude (via Claude Agent SDK)";
  providers.claude = bundledAdapter(
    "@agentclientprotocol/claude-agent-acp",
    claudeLabel,
  ) ?? { command: NPX, args: ["-y", "@agentclientprotocol/claude-agent-acp"], label: claudeLabel };
  providers.claude.unsetEnv = CLAUDE_SESSION_MARKERS;

  return providers;
}

export const CONFIG_PATH =
  process.env.AGENT_HUB_CONFIG ?? path.join(hubDir(), "config.json");

export function loadConfig(): HubConfig {
  // OPENPROJECTS_* beats AGENT_HUB_* everywhere below: the old names mirror the new ones (src/names.ts).
  normalizeEnv();
  const stateDir =
    process.env.AGENT_HUB_STATE_DIR ?? path.join(hubDir(), "runs");
  // Set by a parent hub when it spawns this one inside a dispatched agent's session.
  const hubDepth = parseDepth(process.env.AGENT_HUB_DEPTH, 0);

  const base: HubConfig = {
    providers: builtinProviders(),
    defaultProvider: process.env.AGENT_HUB_DEFAULT_PROVIDER ?? "codex",
    permissionMode: (process.env.AGENT_HUB_PERMISSION_MODE as HubConfig["permissionMode"]) ?? "auto",
    onTurnEnd: process.env.AGENT_HUB_ON_TURN_END,
    webhookUrl: process.env.AGENT_HUB_WEBHOOK_URL,
    stateDir,
    maxEvents: Number(process.env.AGENT_HUB_MAX_EVENTS ?? 5000),
    eventsPort: Number(process.env.AGENT_HUB_EVENTS_PORT ?? 8787),
    eventsToken: process.env.AGENT_HUB_EVENTS_TOKEN,
    updateCheck: process.env.AGENT_HUB_UPDATE_CHECK !== "0",
    comms: process.env.AGENT_HUB_COMMS === "1",
    memory: process.env.AGENT_HUB_MEMORY === "1",
    memoryCapture: process.env.AGENT_HUB_MEMORY_CAPTURE,
    memoryCompactTokens: process.env.AGENT_HUB_MEMORY_COMPACT_TOKENS !== undefined ? Number(process.env.AGENT_HUB_MEMORY_COMPACT_TOKENS) : undefined,
    hubDepth,
    maxNestingDepth: parseDepth(
      process.env.AGENT_HUB_MAX_NESTING_DEPTH,
      DEFAULT_MAX_NESTING_DEPTH,
    ),
    structuredRetries: parseDepth(process.env.AGENT_HUB_STRUCTURED_RETRIES, 1),
    stopTimeoutMs: parseDepth(process.env.AGENT_HUB_STOP_TIMEOUT_MS, 500),
    stallAfterMs: parseDepth(process.env.AGENT_HUB_STALL_AFTER_MS, 120_000),
    messageFileMaxBytes: parseDepth(process.env.AGENT_HUB_MESSAGE_FILE_MAX_BYTES, DEFAULT_MESSAGE_FILE_MAX_BYTES),
    idleReapMs: parseDepth(process.env.AGENT_HUB_IDLE_REAP_MS, DEFAULT_IDLE_REAP_MS),
    cleanupIntervalMs: parseDepth(process.env.AGENT_HUB_CLEANUP_INTERVAL_MS, DEFAULT_CLEANUP_INTERVAL_MS),
    fileRetentionDays: parseDepth(process.env.AGENT_HUB_FILE_RETENTION_DAYS, DEFAULT_FILE_RETENTION_DAYS),
    backgroundJobsFollowUp: process.env.AGENT_HUB_BACKGROUND_FOLLOW_UP === "1",
    rateLimitRetry: process.env.AGENT_HUB_RATE_LIMIT_RETRY === "1",
    archiveDir: process.env.AGENT_HUB_ARCHIVE_DIR,
    archiveOnStop:
      process.env.AGENT_HUB_ARCHIVE_ON_STOP !== undefined
        ? process.env.AGENT_HUB_ARCHIVE_ON_STOP === "1"
        : undefined,
    daemonPort:
      process.env.AGENT_HUB_DAEMON_PORT !== undefined
        ? Number(process.env.AGENT_HUB_DAEMON_PORT)
        : undefined,
    daemonUrl: process.env.AGENT_HUB_DAEMON_URL,
    daemonToken: process.env.AGENT_HUB_DAEMON_TOKEN,
    sessionsDbPath: process.env.AGENT_HUB_SESSIONS_DB,
    daemonTokenFile: process.env.AGENT_HUB_DAEMON_TOKEN_FILE,
    clientCli: process.env.AGENT_HUB_CLIENT_CLI,
    parentSessionId: process.env.AGENT_HUB_PARENT_SESSION_ID,
    selfSessionId: process.env.AGENT_HUB_SELF_SESSION_ID,
  };

  if (fs.existsSync(CONFIG_PATH)) {
    // Fail loud: a malformed config is a user error worth surfacing, not swallowing.
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<HubConfig>;
    if (raw.providers) base.providers = { ...base.providers, ...raw.providers };
    if (raw.defaultProvider) base.defaultProvider = raw.defaultProvider;
    if (raw.permissionMode) base.permissionMode = raw.permissionMode;
    if (raw.onTurnEnd !== undefined) base.onTurnEnd = raw.onTurnEnd;
    if (raw.webhookUrl !== undefined) base.webhookUrl = raw.webhookUrl;
    if (raw.stateDir) base.stateDir = raw.stateDir;
    if (raw.maxEvents) base.maxEvents = raw.maxEvents;
    if (raw.eventsPort !== undefined) base.eventsPort = raw.eventsPort;
    if (raw.eventsToken !== undefined) base.eventsToken = raw.eventsToken;
    if (raw.updateCheck !== undefined) base.updateCheck = raw.updateCheck;
    if (raw.comms !== undefined && process.env.AGENT_HUB_COMMS === undefined) {
      // A nested hub's layers are pinned by its parent in the env, so the file does not turn comms on there (src/layer-flags.ts).
      base.comms = process.env.AGENT_HUB_TIERS_PINNED === "1" ? false : raw.comms;
    }
    if (raw.memory !== undefined && process.env.AGENT_HUB_MEMORY === undefined) base.memory = raw.memory === true;
    if (raw.memoryCapture !== undefined && process.env.AGENT_HUB_MEMORY_CAPTURE === undefined) base.memoryCapture = raw.memoryCapture;
    if (raw.memoryCompactTokens !== undefined && process.env.AGENT_HUB_MEMORY_COMPACT_TOKENS === undefined) base.memoryCompactTokens = raw.memoryCompactTokens;
    // Audit round 15, F2: a nested hub keeps the limit its parent passed in OPENPROJECTS_MAX_NESTING_DEPTH; the worker it
    // serves can write this file.
    if (raw.maxNestingDepth !== undefined && process.env.AGENT_HUB_TIERS_PINNED !== "1") base.maxNestingDepth = raw.maxNestingDepth;
    if (raw.structuredRetries !== undefined && process.env.AGENT_HUB_STRUCTURED_RETRIES === undefined) {
      base.structuredRetries = raw.structuredRetries;
    }
    if (raw.stopTimeoutMs !== undefined && process.env.AGENT_HUB_STOP_TIMEOUT_MS === undefined) {
      base.stopTimeoutMs = raw.stopTimeoutMs;
    }
    if (raw.stallAfterMs !== undefined && process.env.AGENT_HUB_STALL_AFTER_MS === undefined) {
      base.stallAfterMs = raw.stallAfterMs;
    }
    if (raw.backgroundJobsFollowUp !== undefined && process.env.AGENT_HUB_BACKGROUND_FOLLOW_UP === undefined) {
      base.backgroundJobsFollowUp = raw.backgroundJobsFollowUp === true;
    }
    if (raw.rateLimitRetry !== undefined && process.env.AGENT_HUB_RATE_LIMIT_RETRY === undefined) {
      base.rateLimitRetry = raw.rateLimitRetry;
    }
    if (raw.messageFileMaxBytes !== undefined && process.env.AGENT_HUB_MESSAGE_FILE_MAX_BYTES === undefined) {
      base.messageFileMaxBytes = raw.messageFileMaxBytes;
    }
    if (typeof raw.idleReapMs === "number" && raw.idleReapMs >= 0 && process.env.AGENT_HUB_IDLE_REAP_MS === undefined) {
      base.idleReapMs = raw.idleReapMs;
    }
    if (typeof raw.cleanupIntervalMs === "number" && raw.cleanupIntervalMs >= 0 && process.env.AGENT_HUB_CLEANUP_INTERVAL_MS === undefined) {
      base.cleanupIntervalMs = raw.cleanupIntervalMs;
    }
    if (typeof raw.fileRetentionDays === "number" && raw.fileRetentionDays >= 0 && process.env.AGENT_HUB_FILE_RETENTION_DAYS === undefined) {
      base.fileRetentionDays = raw.fileRetentionDays;
    }
    if (raw.archiveDir !== undefined && process.env.AGENT_HUB_ARCHIVE_DIR === undefined) {
      base.archiveDir = raw.archiveDir;
    }
    if (raw.archiveOnStop !== undefined && process.env.AGENT_HUB_ARCHIVE_ON_STOP === undefined) {
      base.archiveOnStop = raw.archiveOnStop;
    }
    if (raw.daemonPort !== undefined && process.env.AGENT_HUB_DAEMON_PORT === undefined) {
      base.daemonPort = raw.daemonPort;
    }
    if (raw.sessionsDbPath !== undefined && process.env.AGENT_HUB_SESSIONS_DB === undefined) {
      base.sessionsDbPath = raw.sessionsDbPath;
    }
    if (raw.daemonTokenFile !== undefined && process.env.AGENT_HUB_DAEMON_TOKEN_FILE === undefined) {
      base.daemonTokenFile = raw.daemonTokenFile;
    }
    if (raw.clientCli !== undefined && process.env.AGENT_HUB_CLIENT_CLI === undefined) {
      base.clientCli = raw.clientCli;
    }
  }

  // Resolve defaults after config file merge.
  const hubRoot = hubDir();
  if (!base.sessionsDbPath) base.sessionsDbPath = path.join(hubRoot, "sessions.db");
  if (!base.daemonTokenFile) base.daemonTokenFile = path.join(hubRoot, "daemon.token");
  if (base.archiveOnStop === undefined) base.archiveOnStop = Boolean(base.archiveDir);
  if (base.daemonPort === undefined) {
    base.daemonPort = base.eventsPort > 0 && hubDepth === 0 ? DEFAULT_DAEMON_PORT : 0;
  }

  // A nested hub is configured by its parent through the environment, and the user's
  // config file must not pull it back onto the shared state dir or the bus port that
  // belongs to the top-level hub. See src/nesting.ts for the policy.
  if (hubDepth > 0) {
    if (process.env.AGENT_HUB_STATE_DIR) base.stateDir = process.env.AGENT_HUB_STATE_DIR;
    base.eventsPort = 0;
    base.daemonPort = 0;
    base.updateCheck = false;
  }

  fs.mkdirSync(base.stateDir, { recursive: true });
  return base;
}
