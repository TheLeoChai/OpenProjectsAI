// Shared by the Claude Code hooks (session-start, stop, notification). Plain Node, no build step and
// no imports from dist/, so a hook still runs when the hub is being rebuilt. Every hook is inert
// unless the daemon answers /v1/health with comms:true, and none of them can fail a session: errors are
// swallowed and the exit code is 0.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

/** Opt-in trace for finding out why a hook did nothing: AGENT_HUB_HOOK_LOG=<file> appends one line per step. */
export function trace(hook, message) {
  const file = process.env.AGENT_HUB_HOOK_LOG;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${hook} pid=${process.pid} ${message}\n`);
  } catch {
    // Tracing must never matter.
  }
}

export function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Where the daemon is and the token it wants: hook arguments (baked in by sync-cli-configs), then the environment, then ~/.agent-hub. */
export function daemonTarget() {
  const home = process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub");
  let port = 8786;
  try {
    port = JSON.parse(readText(path.join(home, "config.json")) || "{}").daemonPort ?? 8786;
  } catch {
    // An unreadable config means the default port.
  }
  const url = arg("--url") || process.env.AGENT_HUB_DAEMON_URL || `http://127.0.0.1:${process.env.AGENT_HUB_DAEMON_PORT || port}`;
  const tokenFile = arg("--token-file") || process.env.AGENT_HUB_DAEMON_TOKEN_FILE || path.join(home, "daemon.token");
  const token = process.env.AGENT_HUB_DAEMON_TOKEN || readText(tokenFile).trim();
  return { url: url.replace(/\/$/, ""), token };
}

/** One request to the daemon. Resolves null when it cannot be reached; a hook then does nothing. */
export async function call(target, method, pathname, body, timeoutMs = 4000) {
  try {
    const res = await fetch(`${target.url}${pathname}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${target.token}`, connection: "close" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // No body.
    }
    trace("call", `${method} ${pathname} -> ${res.status}`);
    return { status: res.status, json };
  } catch (e) {
    trace("call", `${method} ${pathname} failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** The communication contract is on in the daemon the hook can reach. */
export async function commsOn(target) {
  // A refused connection (no daemon) answers at once. A timeout means the daemon is busy or the machine is loaded, and a
  // missed Stop hook is a lost turn-end notice, so a slow answer gets a second chance (the hook has 10 s in all).
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(`${target.url}/v1/health`, { headers: { connection: "close" }, signal: AbortSignal.timeout(3000) });
      const on = (await res.json()).comms === true;
      trace("health", `comms=${on}`);
      return on;
    } catch (e) {
      trace("health", `unreachable (attempt ${attempt}): ${e instanceof Error ? e.message : String(e)}`);
      if (!(e instanceof Error) || e.name !== "TimeoutError") return false;
    }
  }
  return false;
}

export async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  try {
    return JSON.parse(s || "{}");
  } catch {
    return {};
  }
}

/** "~/.claude" is "main", "~/.claude-example" is "example": the same rule as src/channels/claude-cli.ts. */
export function accountOf(configDir) {
  if (!configDir) return "main";
  const norm = path.resolve(configDir);
  if (norm === path.resolve(os.homedir(), ".claude")) return "main";
  return path.basename(norm).replace(/^\.claude-?/, "") || "main";
}

/** The daemon-side id of a Claude session: stable, so registering again (a resume, a clear) updates the same row. */
export const daemonSessionId = (claudeSessionId) => `cc-${claudeSessionId}`;

/**
 * Sessions run by the hub's own ACP adapter are registered and reported by the hub, not by hooks. The hub marks every
 * adapter it spawns with AGENT_HUB_OWNED_SESSION=1 (src/agent-run.ts). CLAUDE_CODE_ENTRYPOINT is no test: it is "sdk-ts" or "sdk-cli"
 * in a hand-started `claude -p` too, which must be registered.
 */
export const hubOwned = () => process.env.AGENT_HUB_OWNED_SESSION === "1";

/** The session's name as `claude agents --json` shows it; null when it cannot be read quickly. */
function listedName(claudeSessionId) {
  try {
    const bin = process.env.AGENT_HUB_CLAUDE_BIN || "claude";
    let extra = [];
    try {
      extra = JSON.parse(process.env.AGENT_HUB_CLAUDE_BIN_ARGS || "[]");
    } catch {
      // Ignore a malformed override.
    }
    const r = spawnSync(bin, [...extra, "agents", "--json"], { encoding: "utf8", timeout: 4000, windowsHide: true });
    if (r.status !== 0) return null;
    const hit = JSON.parse(r.stdout).find((e) => e.sessionId === claudeSessionId);
    return hit?.name || null;
  } catch {
    return null;
  }
}

/** The body of POST /v1/sessions/register for a Claude session, from the hook's input and environment. */
export function registrationBody(input, extra = {}) {
  const id = input.session_id;
  const cwd = input.cwd || process.cwd();
  const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET || null;
  const pid = Number(process.env.CLAUDE_PID) || undefined;
  const configDir = process.env.CLAUDE_CONFIG_DIR || null;
  return {
    session_id: daemonSessionId(id),
    cli_type: "claude-code",
    provider: "claude",
    provider_session_id: id,
    name: extra.name ?? listedName(id) ?? `${path.basename(cwd) || "claude"}-${id.slice(0, 4)}`,
    cwd,
    status: "active",
    adapter_pid: pid ?? null,
    host: os.hostname(),
    account: accountOf(configDir),
    human_attended: process.env.CLAUDE_CODE_SESSION_ATTENDED === "1",
    ...(socket
      ? {
          channel_type: "claude_socket",
          channel_endpoint: {
            socket,
            token: process.env.CLAUDE_CODE_MESSAGING_TOKEN || undefined,
            config_dir: configDir,
            // The channel confirms a delivery by finding the message in this file (the socket sends no receipt).
            transcript_path: typeof input.transcript_path === "string" ? input.transcript_path : undefined,
            pid,
            entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT || undefined,
            ...(extra.permission_mode ? { permission_mode: extra.permission_mode } : {}),
          },
        }
      : {}),
  };
}

export async function register(target, input, extra) {
  return call(target, "POST", "/v1/sessions/register", registrationBody(input, extra), 4000);
}

/**
 * Whether the session's transcript already shows message `msgId` (the envelope header `msg_id=<id>`, as a whole token:
 * `abc-1` is not found in `abc-10`): a copy that reached the session by the socket, however late. Reads the last 4 MB.
 */
export function transcriptShows(file, msgId) {
  try {
    const size = fs.statSync(file).size;
    const from = Math.max(0, size - 4 * 1024 * 1024);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      const escaped = msgId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`msg_id=${escaped}(?![\\w-])`).test(buf.toString("utf8"));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Where the channel spills the full text of a message too long for the socket (src/channels/claude-socket.ts: the same name). */
export function spillPath(msgId) {
  const dir = process.env.AGENT_HUB_SPILL_DIR || path.join(process.env.AGENT_HUB_HOME || path.join(os.homedir(), ".agent-hub"), "messages");
  return path.join(dir, `${createHash("sha256").update(msgId).digest("hex").slice(0, 32)}.txt`);
}
