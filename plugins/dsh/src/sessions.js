// Registers each top-level dsh session with the hub daemon (so other agents can message it by name) and delivers what the
// daemon sends it. The plugin only dials out: one websocket per session to the daemon's event bus, on the channel the
// daemon already has for this ("ws_monitor": it pushes `session_message` frames to a socket that asked for exactly
// that session). A frame becomes a follow-up user message in the live agent, which wakes an idle session and is
// taken at the next step of a running one. A frame for a session that is not live (closed, not resumed yet) waits
// here until the session is resumed.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { call } from './daemon.js'

export const SOURCE_KIND = 'agent-hub'
const MAX_QUEUED = 100
const MAX_SEEN = 500

/** The text to inject: the daemon's rendering (it marks untrusted senders), else the body. */
export function frameText(frame) {
  if (frame?.type !== 'session_message' || !frame.message) return null
  const text = typeof frame.envelope === 'string' && frame.envelope ? frame.envelope : frame.message.body
  return typeof text === 'string' && text ? text : null
}

export function createSessions(ctx, target, config) {
  const tracked = new Map() // sessionId -> { ws, retry, queue: [{ msgId, text }] }
  const seen = new Set()
  let stopped = false

  const wsUrl = (id) => {
    const t = target()
    return `${t.url.replace(/^http/, 'ws')}/v1/events?session_id=${encodeURIComponent(id)}&token=${encodeURIComponent(t.token)}`
  }

  function deliver(id, msgId, text) {
    const agent = ctx.agents.get(id)
    const entry = tracked.get(id)
    if (!agent) {
      if (entry) {
        entry.queue.push({ msgId, text })
        if (entry.queue.length > MAX_QUEUED) entry.queue.shift() // shortcut: in memory only, the daemon still holds the message record
      }
      return false
    }
    agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: SOURCE_KIND } }))
    if (msgId) void call(target(), 'POST', `/v1/messages/${encodeURIComponent(msgId)}/ack`, {}, 3000)
    return true
  }

  function onFrame(id, data) {
    let frame
    try { frame = JSON.parse(String(data)) } catch { return }
    const text = frameText(frame)
    if (!text || frame.message.to_session_id !== undefined && frame.message.to_session_id !== id) return
    const msgId = frame.message.msg_id
    if (msgId) {
      if (seen.has(msgId)) return
      seen.add(msgId)
      if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value)
    }
    deliver(id, msgId, text)
  }

  function connect(id, entry, attempt = 0) {
    if (stopped) return
    let ws
    try { ws = new WebSocket(wsUrl(id)) } catch { return schedule() }
    entry.ws = ws
    ws.onopen = () => { attempt = 0 }
    ws.onmessage = (m) => onFrame(id, m.data)
    ws.onerror = () => {}
    ws.onclose = () => { entry.ws = null; schedule() }
    function schedule() {
      if (stopped || !tracked.has(id)) return
      // Not unref'd on purpose: teardown clears it, and dsh must not exit while it is owed a reconnect.
      entry.retry = setTimeout(() => connect(id, entry, attempt + 1), Math.min(500 * 2 ** attempt, 10_000))
    }
  }

  return {
    /** Register a live agent and open its socket; its parked messages are delivered. Safe to call again on resume. */
    async track(agent) {
      const header = agent.session?.header
      if (!header?.id || header.origin === 'subagent') return
      const id = String(header.id)
      let entry = tracked.get(id)
      if (!entry) {
        entry = { ws: null, retry: null, queue: [] }
        tracked.set(id, entry)
        connect(id, entry)
      }
      await call(target(), 'POST', '/v1/sessions/register', {
        session_id: id,
        cli_type: 'dsh',
        provider: 'dsh',
        ...(config.name ? { name: config.name } : {}),
        cwd: header.cwd ?? null,
        status: 'idle',
        channel_type: 'ws_monitor',
        host: null,
      }, 4000)
      const parked = entry.queue.splice(0)
      for (const q of parked) deliver(id, q.msgId, q.text)
    },
    /** Test and status hook. */
    queued: (id) => tracked.get(id)?.queue.length ?? 0,
    sockets: () => [...tracked.values()].filter((e) => e.ws?.readyState === 1).length,
    /** Close every socket and tell the daemon the sessions are gone (best effort, 2 s). */
    async stop() {
      stopped = true
      const ids = [...tracked.keys()]
      for (const e of tracked.values()) {
        clearTimeout(e.retry)
        try { e.ws?.close() } catch { /* already closed */ }
      }
      tracked.clear()
      await Promise.allSettled(ids.map((id) => call(target(), 'PATCH', `/v1/sessions/${encodeURIComponent(id)}`, { status: 'stopped' }, 2000)))
    },
  }
}
