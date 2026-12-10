// Where the hub daemon is and how to talk to it. Same lookup as the hub's own hooks (hooks/claude/lib.mjs):
// explicit config, then OPENPROJECTS_* variables, then the hub home folder.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function readText(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

/** @returns {{ url: string, token: string }} resolved on every call, so a daemon restart with a new port or token is picked up. */
export function daemonTarget(config = {}, env = process.env) {
  // OPENPROJECTS_* first, then the older AGENT_HUB_* name; ~/.openprojects, or ~/.agent-hub while it is the only one.
  env = { ...env }
  for (const k of Object.keys(env)) if (k.startsWith('OPENPROJECTS_') && env[k]) env['AGENT_HUB_' + k.slice(13)] = env[k]
  const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }
  const fresh = path.join(os.homedir(), '.openprojects')
  const old = path.join(os.homedir(), '.agent-hub')
  const home = env.AGENT_HUB_HOME || (!isDir(fresh) && isDir(old) ? old : fresh)
  let port = 8786
  try { port = JSON.parse(readText(path.join(home, 'config.json')) || '{}').daemonPort ?? port } catch { /* default port */ }
  const url = config.daemonUrl || env.AGENT_HUB_DAEMON_URL || `http://127.0.0.1:${env.AGENT_HUB_DAEMON_PORT || port}`
  const tokenFile = config.tokenFile || env.AGENT_HUB_DAEMON_TOKEN_FILE || path.join(home, 'daemon.token')
  const token = env.AGENT_HUB_DAEMON_TOKEN || readText(tokenFile).trim()
  return { url: url.replace(/\/$/, ''), token }
}

/**
 * One daemon request with a hard time box. Never throws: `failed` is 'slow' (timeout) or 'down' (refused, reset),
 * otherwise `status` and `json` hold the answer.
 */
export async function call(target, method, pathname, body, timeoutMs = 4000) {
  try {
    const res = await fetch(`${target.url}${pathname}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${target.token}`, connection: 'close' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let json = null
    try { json = await res.json() } catch { /* no body */ }
    return { status: res.status, json }
  } catch (e) {
    return { failed: e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'slow' : 'down' }
  }
}
