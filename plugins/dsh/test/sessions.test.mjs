import test from 'node:test'
import assert from 'node:assert/strict'
import { startDaemon, until } from './helpers/mock-daemon.mjs'
import { mount, fakeAgent } from './helpers/mount.mjs'

process.env.AGENT_HUB_DAEMON_TOKEN = 'test-token'
const cfg = (daemon, extra = {}) => ({ daemonUrl: daemon.url, policy: { enabled: false }, commands: { enabled: false }, mcp: { readyWaitMs: 0 }, notices: { name: 'dsh-a' }, ...extra })
const frame = (id, msgId, body, extra = {}) => ({ type: 'session_message', message: { msg_id: msgId, to_session_id: id, from_session_id: 'peer', body }, ...extra })
const textOf = (agent) => agent.followups.map((m) => m.content[0].text)

test('registers the session in the daemon register shape and opens its socket', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    await m.create(a)
    const reg = await until(() => d.state.requests.find((r) => r.path === '/v1/sessions/register'))
    assert.deepEqual(reg.body, { session_id: 's-1', cli_type: 'dsh', provider: 'dsh', name: 'dsh-a', cwd: '/work', status: 'idle', channel_type: 'ws_monitor', host: null })
    await until(() => d.state.sockets.length === 1)
    assert.equal(d.state.sockets[0].session, 's-1')
    assert.equal(d.state.sockets[0].token, 'test-token')
  } finally { await m.dispose(); await d.close() }
})

test('subagent sessions are not registered', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d))
  try {
    await m.create(fakeAgent('child-1', { origin: 'subagent' }))
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(d.state.requests.filter((r) => r.path === '/v1/sessions/register').length, 0)
  } finally { await m.dispose(); await d.close() }
})

test('a wake frame becomes a follow-up in the live session, once, and is acked', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    await m.create(a)
    await until(() => d.state.sockets.length === 1)
    d.sendFrame('s-1', frame('s-1', 'm1', 'hello', { envelope: 'FROM peer: hello' }))
    d.sendFrame('s-1', frame('s-1', 'm1', 'hello', { envelope: 'FROM peer: hello' }))
    await until(() => a.followups.length === 1)
    await new Promise((r) => setTimeout(r, 150))
    assert.deepEqual(textOf(a), ['FROM peer: hello'])
    assert.equal(a.followups[0].source.kind, 'agent-hub')
    await until(() => d.state.requests.some((r) => r.path === '/v1/messages/m1/ack'))
    d.sendFrame('s-1', { type: 'connected' })
    d.sendFrame('s-1', frame('other', 'm2', 'not mine'))
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(a.followups.length, 1)
  } finally { await m.dispose(); await d.close() }
})

test('a closed session queues the message until it is resumed', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    await m.create(a)
    await until(() => d.state.sockets.length === 1)
    m.ctx.agents.live.delete('s-1') // session closed
    d.sendFrame('s-1', frame('s-1', 'm1', 'while closed'))
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(a.followups.length, 0)
    const resumed = fakeAgent('s-1')
    await m.create(resumed)
    await until(() => resumed.followups.length === 1)
    assert.deepEqual(textOf(resumed), ['while closed'])
    assert.equal(d.state.sockets.length, 1, 'the same socket is kept across close and resume')
  } finally { await m.dispose(); await d.close() }
})

test('reconnects after the daemon drops the socket', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    await m.create(a)
    await until(() => d.state.sockets.length === 1)
    d.state.sockets[0].ws.terminate()
    await until(() => d.state.sockets.length === 2, 8000)
    d.sendFrame('s-1', frame('s-1', 'm9', 'after reconnect'))
    await until(() => a.followups.length === 1)
  } finally { await m.dispose(); await d.close() }
})

test('unload closes the sockets and marks the session stopped', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d))
  try {
    await m.create(fakeAgent('s-1'))
    await until(() => d.state.sockets.length === 1)
    await m.dispose()
    await until(() => d.state.sockets[0].ws.readyState === 3)
    await until(() => d.state.requests.some((r) => r.method === 'PATCH' && r.path === '/v1/sessions/s-1' && r.body.status === 'stopped'))
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal(d.state.sockets.length, 1, 'no reconnect after unload')
  } finally { await d.close() }
})

test('the first session waits until the hub tools are listed (readiness wait)', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d, { mcp: { readyWaitMs: 3000 } })); const a = fakeAgent('s-1')
  try {
    setTimeout(() => { m.ctx.tools.names = ['mcp__agent-hub__agent_status'] }, 600)
    const t0 = Date.now()
    await m.create(a)
    const waited = Date.now() - t0
    assert.ok(waited >= 500 && waited < 2500, `waited ${waited} ms`)
  } finally { await m.dispose(); await d.close() }
})
