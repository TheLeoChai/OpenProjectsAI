import test from 'node:test'
import assert from 'node:assert/strict'
import { startDaemon } from './helpers/mock-daemon.mjs'
import { mount } from './helpers/mount.mjs'
import { hubToolName } from '../src/policy.js'

process.env.AGENT_HUB_DAEMON_TOKEN = 'test-token'
const cfg = (daemon, extra = {}) => ({ daemonUrl: daemon.url, notices: { enabled: false }, commands: { enabled: false }, mcp: { readyWaitMs: 0 }, ...extra })

test('maps dsh tool names to the hub names and passes mcp names through', () => {
  const cases = { pwsh: 'PowerShell', bash: 'Bash', edit: 'Edit', write: 'Write', read: 'Read', subagent: 'Task', subagent_fork: 'Task', mcp__hub__agent_stop: 'mcp__hub__agent_stop', glob: 'Glob' }
  for (const [from, to] of Object.entries(cases)) assert.equal(hubToolName(from), to)
})

test('allow runs the tool; the body carries cli, mapped name, input, session and cwd', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d))
  try {
    const r = await m.preExecute('pwsh', { command: 'Get-Date', description: 'x' })
    assert.deepEqual(r, { kind: 'allow' })
    const req = d.state.requests.find((x) => x.path === '/v1/hooks/decide')
    assert.equal(req.auth, 'Bearer test-token')
    assert.deepEqual({ ...req.body, hub_owned: undefined, mode: undefined }, { cli: 'dsh', session_id: 'sess-1', tool_name: 'PowerShell', tool_input: { command: 'Get-Date', description: 'x' }, cwd: '/work', hub_owned: undefined, mode: undefined })
  } finally { await m.dispose(); await d.close() }
})

test('deny and ask carry the daemon reason', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d))
  try {
    d.state.decide.body = { decision: 'deny', reason: 'no credentials' }
    assert.deepEqual(await m.preExecute('pwsh', { command: 'cat x' }), { kind: 'deny', reason: 'agent-hub policy: no credentials' })
    d.state.decide.body = { decision: 'ask', reason: 'push needs approval' }
    assert.deepEqual(await m.preExecute('pwsh', { command: 'git push' }), { kind: 'ask', reason: 'agent-hub policy: push needs approval' })
  } finally { await m.dispose(); await d.close() }
})

test('fails closed: daemon down, slow, 500, 404, 401, bad body, unknown verdict', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d, { policy: { timeoutMs: 300 } }))
  const denied = async () => { const r = await m.preExecute('read', { file_path: 'a' }); assert.equal(r.kind, 'deny', JSON.stringify(r)); return r }
  try {
    d.state.decide.delayMs = 1500
    assert.match((await denied()).reason, /did not answer/)
    d.state.decide.delayMs = 0
    for (const status of [500, 404, 401]) { d.state.decide.status = status; d.state.decide.body = { error: 'boom' }; assert.match((await denied()).reason, new RegExp(`HTTP ${status}`)) }
    d.state.decide.status = 200; d.state.decide.body = { nothing: true }; await denied()
    d.state.decide.body = { decision: 'maybe' }; assert.match((await denied()).reason, /unknown verdict/)
    d.state.decide.status = 'drop'; assert.match((await denied()).reason, /cannot be reached/)
    await d.close()
    assert.match((await denied()).reason, /cannot be reached/)
  } finally { await m.dispose() }
})

test('a daemon that does not know cli "dsh" (400) is asked again as "claude"', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d))
  try {
    d.state.decide = (body) => (body.cli === 'dsh' ? { status: 400, body: { error: 'cli must be claude' } } : { status: 200, body: { decision: 'allow' } })
    assert.deepEqual(await m.preExecute('bash', { command: 'ls' }), { kind: 'allow' })
    assert.deepEqual(d.state.requests.filter((x) => x.path === '/v1/hooks/decide').map((x) => x.body.cli), ['dsh', 'claude'])
  } finally { await m.dispose(); await d.close() }
})

test('policy.enabled false registers no handler', async () => {
  const d = await startDaemon(); const m = await mount(cfg(d, { policy: { enabled: false } }))
  try { assert.deepEqual(await m.preExecute('pwsh', { command: 'x' }), { kind: 'allow' }); assert.equal(d.state.requests.length, 0) }
  finally { await m.dispose(); await d.close() }
})

