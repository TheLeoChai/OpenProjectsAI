// Shared by the Codex and Antigravity hooks: a small, fail-open client for the session daemon.
// A hook runs inside someone's coding session, so nothing here may throw, hang, or print: when the
// daemon is down, the communication contract is off (its routes answer 404), or the token is
// missing, every call returns null and the hook exits 0 as if it had not been installed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { hubDir, normalizeEnv } from "../hub-names.mjs";

/** Where the daemon is, from the environment the installer or a test sets; defaults match the live layout. */
export function daemonConfig(env = process.env) {
  env = { ...env };
  normalizeEnv(env);
  const url = (env.AGENT_HUB_DAEMON_URL ?? `http://127.0.0.1:${env.AGENT_HUB_DAEMON_PORT ?? 8786}`).replace(/\/$/, "");
  let token = env.AGENT_HUB_DAEMON_TOKEN ?? "";
  if (!token) {
    const file = env.AGENT_HUB_DAEMON_TOKEN_FILE ?? path.join(hubDir(), "daemon.token");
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

/** Hub-spawned agents carry OPENPROJECTS_AGENT_ID; anything else a person is typing in. */
export function isAttended(env = process.env) {
  return !env.AGENT_HUB_AGENT_ID;
}

// ---------------------------------------------------------------------------------------------
// The pid of the Codex process that owns the session.
//
// `process.ppid` is the process that started the hook, which under Codex on Windows is a short-lived
// launcher (a shell the hook command goes through), not Codex: it is gone seconds later, and a daemon that
// checks the registered pid then reads a live TUI as stopped. So the hook walks up its ancestors to the
// process that is Codex itself and registers that. Where none is recognised it registers no pid at all, which
// the daemon reads as "unknown" (the message waits for the next turn), never as a dead process.
// ---------------------------------------------------------------------------------------------

/** One process of the chain, nearest first: `{ pid, ppid, name, cmd }`. */
const isCodexProcess = (p) => {
  const name = String(p.name ?? "").toLowerCase().replace(/\.exe$/, "");
  if (name === "codex" || /^codex-(?!hook)/.test(name)) return true;
  // The npm shim runs the CLI under node: `node .../@openai/codex/bin/codex.js`. Not this hook (hook.mjs, notify.mjs).
  const cmd = String(p.cmd ?? "").replace(/\\/g, "/");
  return name === "node" && /\/codex\/|codex\.js/i.test(cmd) && !/hooks\/codex\//i.test(cmd);
};

/** The nearest ancestor (starting at `chain[0]`, the hook's parent) that is Codex itself, or null. */
export function codexOwnerPid(chain) {
  const hit = chain.find(isCodexProcess);
  return hit ? hit.pid : null;
}

/** The hook's ancestors, nearest first, as far as `maxDepth`. One PowerShell start on Windows, one `ps` per hop elsewhere. */
export function ancestorChain(startPid = process.ppid, { maxDepth = 8, run = execFileSync, platform = process.platform } = {}) {
  const chain = [];
  try {
    if (platform === "win32") {
      const script =
        `$p = ${Number(startPid)}; for ($i = 0; $i -lt ${maxDepth}; $i++) { $c = Get-CimInstance Win32_Process -Filter "ProcessId=$p"; if (-not $c) { break }; ` +
        `"$($c.ProcessId)|$($c.ParentProcessId)|$($c.Name)|$($c.CommandLine -replace '[\r\n]+',' ')"; $p = $c.ParentProcessId; if (-not $p) { break } }`;
      const out = run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      for (const line of String(out).split(/\r?\n/)) {
        const [pid, ppid, name, ...cmd] = line.split("|");
        if (Number(pid) > 0) chain.push({ pid: Number(pid), ppid: Number(ppid), name, cmd: cmd.join("|") });
      }
    } else {
      let pid = Number(startPid);
      for (let i = 0; i < maxDepth && pid > 1; i++) {
        const out = String(run("ps", ["-o", "ppid=,comm=,args=", "-p", String(pid)], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })).trim();
        const m = /^(\d+)\s+(\S+)\s*(.*)$/.exec(out);
        if (!m) break;
        chain.push({ pid, ppid: Number(m[1]), name: m[2].split("/").pop(), cmd: m[3] });
        pid = Number(m[1]);
      }
    }
  } catch {
    // Unreadable process table: whatever was read is used.
  }
  return chain;
}

/** The Codex process that owns this hook, or undefined. `OPENPROJECTS_CODEX_PID` overrides (a launcher that knows it). */
export function ownerPid(env = process.env) {
  const given = Number(env.AGENT_HUB_CODEX_PID);
  if (Number.isInteger(given) && given > 0) return given;
  return codexOwnerPid(ancestorChain()) ?? undefined;
}
