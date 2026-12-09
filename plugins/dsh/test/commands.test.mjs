import test from 'node:test'
import assert from 'node:assert/strict'
import { startDaemon } from './helpers/mock-daemon.mjs'
import { mount, fakeAgent } from './helpers/mount.mjs'

process.env.AGENT_HUB_DAEMON_TOKEN = 'test-token'
const cfg = (d) => ({ daemonUrl: d.url, policy: { enabled: false }, notices: { enabled: false }, mcp: { readyWaitMs: 0 } })

test('registers /hub-status and /hub-dispatch on the real command registry', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    assert.deepEqual(m.ctx.commands.list(a).map((c) => c.name), ['hub-dispatch', 'hub-status'])
    const status = await m.ctx.commands.find(a, 'hub-status').handler({ agent: a, rawInput: '' })
    assert.equal(status.kind, 'success')
    assert.match(status.text, /Hub daemon up\. Sessions: 2\. Comms: on\./)
    assert.match(status.text, /worker {2}codex {2}idle/)
  } finally { await m.dispose(); await d.close() }
})

test('/hub-dispatch asks the model to call the hub dispatch tool; bad usage is an error', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    const run = (raw) => m.ctx.commands.find(a, 'hub-dispatch').handler({ agent: a, rawInput: raw })
    assert.equal((await run(' ')).kind, 'error')
    assert.equal((await run(' codex')).kind, 'error')
    assert.equal(a.followups.length, 0)
    assert.equal((await run(' codex review the diff')).kind, 'success')
    assert.match(a.followups[0].content[0].text, /mcp__agent-hub__agent_dispatch.*provider "codex"[\s\S]*review the diff/)
  } finally { await m.dispose(); await d.close() }
})

test('/hub-status reports an unreachable daemon', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d)); const a = fakeAgent('s-1')
  try {
    await d.close()
    const r = await m.ctx.commands.find(a, 'hub-status').handler({ agent: a, rawInput: '' })
    assert.equal(r.kind, 'error')
  } finally { await m.dispose() }
})
