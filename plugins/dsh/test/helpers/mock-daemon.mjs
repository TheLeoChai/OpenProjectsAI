// A fake hub daemon: the routes the plugin uses, with the answers a test sets. Records every request.
import http from 'node:http'
import { WebSocketServer } from 'ws'

export async function startDaemon() {
  const state = {
    requests: [],
    decide: { status: 200, body: { decision: 'allow', reason: '' }, delayMs: 0 },
    sockets: [],
  }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      let body
      try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
      const url = new URL(req.url, 'http://x')
      state.requests.push({ method: req.method, path: url.pathname, body, auth: req.headers.authorization })
      const send = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)) }
      if (url.pathname === '/v1/hooks/decide') {
        const d = typeof state.decide === 'function' ? state.decide(body) : state.decide
        return setTimeout(() => (d.status === 'drop' ? req.socket.destroy() : send(d.status, d.body)), d.delayMs)
      }
      if (url.pathname === '/v1/health') return send(200, { ok: true, sessions: 2, comms: true })
      if (url.pathname === '/v1/sessions' && req.method === 'GET') return send(200, { sessions: [{ session_id: 's1', name: 'worker', provider: 'codex', status: 'idle' }] })
      send(200, { ok: true })
    })
  })
  const wss = new WebSocketServer({ server, path: '/v1/events' })
  wss.on('connection', (ws, req) => {
    const u = new URL(req.url, 'http://x')
    state.sockets.push({ ws, session: u.searchParams.get('session_id'), token: u.searchParams.get('token') })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}`
  return {
    state, url,
    sendFrame: (session, frame) => state.sockets.filter((s) => s.session === session).forEach((s) => s.ws.send(JSON.stringify(frame))),
    async close() {
      for (const s of state.sockets) s.ws.terminate()
      wss.close()
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    },
  }
}

export const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 25)) }
  throw new Error('timed out waiting for condition')
}

