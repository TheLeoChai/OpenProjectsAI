// Shared by the Codex and Antigravity hooks: a small, fail-open client for the session daemon.
// A hook runs inside someone's coding session, so nothing here may throw, hang, or print: when the
// daemon is down, the communication contract is off (its routes answer 404), or the token is
// missing, every call returns null and the hook exits 0 as if it had not been installed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where the daemon is, from the environment the installer or a test sets; defaults match the live layout. */
export function daemonConfig(env = process.env) {
  const url = (env.AGENT_HUB_DAEMON_URL ?? `http://127.0.0.1:${env.AGENT_HUB_DAEMON_PORT ?? 8786}`).replace(/\/$/, "");
  let token = env.AGENT_HUB_DAEMON_TOKEN ?? "";
  if (!token) {
    const file = env.AGENT_HUB_DAEMON_TOKEN_FILE ?? path.join(os.homedir(), ".agent-hub", "daemon.token");
    try {
      token = fs.readFileSync(file, "utf8").trim();
    } catch {
      token = "";
    }
  }
  return { url, token };
}

/**
 * The time a hook gives itself in total, kept under the 15 s the installed hooks.json allows, so a
 * slow daemon can never get the hook killed halfway through its output or its acks.
 */
export const HOOK_BUDGET_MS = 11_000;

/** POST/GET JSON to the daemon. Returns `{ status, json }`, or null when it could not be reached. `deadline` is an epoch ms the call may not run past. */
export async function daemonCall(method, route, body, { timeoutMs = 3000, env = process.env, deadline } = {}) {
  const { url, token } = daemonConfig(env);
  if (!token) return null;
  if (deadline !== undefined) {
    timeoutMs = Math.min(timeoutMs, deadline - Date.now());
    if (timeoutMs <= 0) return null;
  }
  try {
    const res = await fetch(`${url}${route}`, {
      method,
      // `connection: close` so no keep-alive socket holds the hook process open after its last call.
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", connection: "close" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  } catch {
    return null;
  }
}

export function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let text = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (text += d));
    process.stdin.on("end", () => resolve(text));
    process.stdin.on("error", () => resolve(text));
  });
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Hub-spawned agents carry AGENT_HUB_AGENT_ID; anything else a person is typing in. */
export function isAttended(env = process.env) {
  return !env.AGENT_HUB_AGENT_ID;
}
