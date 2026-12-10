import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HubConfig, PermissionMode } from "./types.js";
import { pinnedSetupEnv } from "./setup-state.js";
import { SERVER_NAME, withBothNames } from "./names.js";

/**
 * Nested orchestration policy.
 *
 * A dispatched agent gets no agent-hub tools by default: it is a worker, and handing
 * every worker the ability to spawn more workers turns one dispatch into an unbounded
 * process tree. But a *sub-orchestrator* — one agent that runs its own builders and
 * reviewers — is a real use, so it is available on request: `agent_dispatch(...,
 * orchestration: true)` exposes this server to the child as an MCP server named
 * `openprojects`, and the child sees the full tool set (agent_dispatch, agent_ask, ...).
 *
 * The limits that make that safe:
 *   - **Opt-in per dispatch.** Never implicit.
 *   - **Depth-capped** (`maxNestingDepth`, default 1). A nested hub refuses to nest
 *     further instead of silently handing out tools that would recurse.
 *   - **Isolated state.** The child hub gets its own state dir under
 *     `<stateDir>/nested/<agent_id>`, so a child can neither see nor resume, steer or
 *     stop its parent's or its siblings' agents.
 *   - **No event bus.** The wake-up channel belongs to the human's orchestrator; a
 *     nested hub would only fight it for the port. The child blocks with agent_wait.
 *   - **Needs a permission mode that can approve tool calls.** Under `deny` the child
 *     would see the tools and have every call refused, which reads as a broken hub.
 */

/** ACP stdio McpServer entry. Adapters detect stdio by the *absence* of a `type` field. */
export interface StdioMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

/** The name the child sees this server under, and the tool prefix it gets there. */
export const ORCHESTRATION_SERVER_NAME = SERVER_NAME;

/** Lightweight uplink server injected into every spawned subagent for parent messaging. */
export const UPLINK_SERVER_NAME = `${SERVER_NAME}-uplink`;

export const DEFAULT_MAX_NESTING_DEPTH = 1;

/** Depth settings arrive as env strings; garbage must not read as "no limit". */
export function parseDepth(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * This hub's own entry point, to be re-spawned inside the child session. Compiled
 * builds sit next to `index.js`; `npm run dev` runs the sources through tsx, where the
 * entry is whatever started this process and `execArgv` carries the loader for it.
 */
function hubEntryPoint(): string {
  const compiled = fileURLToPath(new URL("index.js", import.meta.url));
  if (fs.existsSync(compiled)) return compiled;
  return process.argv[1] ?? compiled;
}

/** Where a child hub keeps its own agents.json and turn files. */
export function nestedStateDir(config: HubConfig, agentId: string): string {
  return path.join(config.stateDir, "nested", agentId);
}

/**
 * Why this dispatch may not carry orchestration tools, or null when it may. The text
 * is returned to the caller verbatim: a parent that asked for a sub-orchestrator must
 * learn that it did not get one, and what to do instead.
 */
export function orchestrationRefusal(
  config: HubConfig,
  permissionMode: PermissionMode,
): string | null {
  if (config.hubDepth >= config.maxNestingDepth) {
    return (
      `this agent-hub is itself nested at depth ${config.hubDepth} and maxNestingDepth is ` +
      `${config.maxNestingDepth}, so agents it dispatches cannot orchestrate in turn. Dispatch the ` +
      `agent you need from here instead, or raise AGENT_HUB_MAX_NESTING_DEPTH on the top-level hub.`
    );
  }
  if (permissionMode === "deny") {
    return (
      `orchestration needs permission_mode "auto" or "ask": under "deny" the child would see ` +
      `agent_dispatch/agent_ask and have every call refused. Pass permission_mode: "auto" ` +
      `(or allow_tools: true for agent_ask), and drop chat_mode, which implies "deny".`
    );
  }
  return null;
}

export interface SessionLinkEnv {
  daemonUrl: string;
  daemonToken: string;
  parentSessionId: string;
  selfSessionId: string;
  clientCli?: string;
  /** The communication contract is on: the child gets the tools that use it (agent_send `to`, peer_send). */
  comms?: boolean;
  /** What the uplink authenticates with instead of the daemon token: this session's own secret (contract on). */
  uplinkToken?: string;
}

/**
 * The MCP server entry that gives a child session this hub's tools. Spawned fresh
 * inside the child rather than shared with this process: MCP stdio is one client per
 * server, and the child's own state stays in its own directory.
 */
export function hubMcpServer(
  config: HubConfig,
  agentId: string,
  sessionLink?: SessionLinkEnv,
): StdioMcpServer {
  const env: Record<string, string> = {
    AGENT_HUB_DEPTH: String(config.hubDepth + 1),
    AGENT_HUB_MAX_NESTING_DEPTH: String(config.maxNestingDepth),
    AGENT_HUB_STATE_DIR: nestedStateDir(config, agentId),
    AGENT_HUB_DEFAULT_PROVIDER: config.defaultProvider,
    // The bus and the npm check belong to the top-level hub; a nested one would only
    // take a second port and a second round-trip to the registry.
    AGENT_HUB_EVENTS_PORT: "0",
    AGENT_HUB_DAEMON_PORT: "0",
    AGENT_HUB_UPDATE_CHECK: "0",
  };
  if (process.env.AGENT_HUB_CONFIG) env.AGENT_HUB_CONFIG = process.env.AGENT_HUB_CONFIG;
  // Audit round 15, F2: the nested hub gets this hub's setup steps, pinned. It does not read them from the config
  // file, which the worker it serves can write.
  Object.assign(env, pinnedSetupEnv());
  if (sessionLink) {
    env.AGENT_HUB_DAEMON_URL = sessionLink.daemonUrl;
    env.AGENT_HUB_DAEMON_TOKEN = sessionLink.daemonToken;
    env.AGENT_HUB_PARENT_SESSION_ID = sessionLink.parentSessionId;
    env.AGENT_HUB_SELF_SESSION_ID = sessionLink.selfSessionId;
    if (sessionLink.clientCli) env.AGENT_HUB_CLIENT_CLI = sessionLink.clientCli;
    if (sessionLink.comms) env.AGENT_HUB_COMMS = "1";
  }

  return {
    name: ORCHESTRATION_SERVER_NAME,
    command: process.execPath,
    args: [...process.execArgv, hubEntryPoint()],
    env: Object.entries(withBothNames(env)).map(([name, value]) => ({ name, value })),
  };
}

/**
 * Lightweight uplink MCP server injected into every spawned subagent so it can message
 * its parent session (`parent_message`, `parent_inbox`, `session_whoami`) without
 * gaining the power to spawn more agents.
 */
export function uplinkMcpServer(link: SessionLinkEnv): StdioMcpServer {
  const env: Record<string, string> = {
    AGENT_HUB_MODE: "uplink",
    AGENT_HUB_DAEMON_URL: link.daemonUrl,
    AGENT_HUB_DAEMON_TOKEN: link.uplinkToken ?? link.daemonToken,
    AGENT_HUB_PARENT_SESSION_ID: link.parentSessionId,
    AGENT_HUB_SELF_SESSION_ID: link.selfSessionId,
    ...(link.comms ? { AGENT_HUB_COMMS: "1" } : {}),
  };
  return {
    name: UPLINK_SERVER_NAME,
    command: process.execPath,
    args: [...process.execArgv, hubEntryPoint()],
    env: Object.entries(withBothNames(env)).map(([name, value]) => ({ name, value })),
  };
}
