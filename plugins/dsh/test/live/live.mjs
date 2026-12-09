// Live check: the plugin inside a real `dsh acp` process, with a scripted model and a fake hub daemon. Not part of CI:
// it needs a dsh install (DSH_JS, else `npm root -g`/@deepseek-ai/dsh/lib/bin.js) and network for the profile install.
//   node test/live/live.mjs        (from plugins/dsh; everything is created under .live/, which is git-ignored)
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { startDaemon, until } from '../helpers/mock-daemon.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const live = path.join(root, '.live')
const home = path.join(live, 'home')
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-live-ws-'))
const modelLog = path.join(live, 'model.log')
const DSH_JS = process.env.DSH_JS || path.join(spawnSync('npm', ['root', '-g'], { shell: true, encoding: 'utf8' }).stdout.trim(), '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const env = {
  ...process.env, DSH_HOME: home, MOCK_KEY: 'mock-not-real', DSH_TELEMETRY_MODE: 'DISABLED', DSH_TELEMETRY_OTLP_URL: 'http://127.0.0.1:1/x',
  // The workspace is under the temp folder: the default workspace-write sandbox cannot grant ACLs under some other folders on Windows (README).
  DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || 'workspace-write', AGENT_HUB_DAEMON_TOKEN: 'live-token',
  // Optional: HUB_ENTRY=<built hub dist/index.js> also exercises the bundled MCP entry and the readiness wait, with a throwaway hub home.
  ...(process.env.HUB_ENTRY ? { AGENT_HUB_ENTRY: process.env.HUB_ENTRY, AGENT_HUB_HOME: path.join(live, 'hub-home') } : {}),
}
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

fs.rmSync(live, { recursive: true, force: true })
const profile = path.join(home, 'profiles', 'acp')
fs.mkdirSync(profile, { recursive: true })
fs.writeFileSync(path.join(profile, 'cordis.yml'), '[]\n')
fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-acp', private: true, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'] } } }, null, 2))
const model = { providers: { mock: { apiKeyEnv: 'MOCK_KEY', api: 'openai-completions', baseURL: 'http://127.0.0.1:18099/v1', compat: { maxTokensField: 'max_tokens' }, models: [{ id: 'mock-model', contextWindow: 32000, maxTokens: 4000 }] } } }
fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), [
  '- id: llm-pi-ai', '  config: ' + JSON.stringify(model),
  '- id: agent-default-model', '  config: {"provider":"mock","model":"mock-model"}',
  '- id: acp', '  config: {"provider":"mock","model":"mock-model"}',
  // Overrides the plugin entry by id: no readiness wait (this profile has no hub MCP server), a name for the daemon.
  '- id: agent-hub', '  config: {"daemonUrl":"__URL__","mcp":{"readyWaitMs":' + (process.env.READY_WAIT_MS ?? (process.env.HUB_ENTRY ? 15000 : 0)) + '},"notices":{"name":"live-dsh"}}', '',
].join('\n'))

const add = spawnSync(process.execPath, [DSH_JS, 'plugin', '--profile', 'acp', 'add', `file:${root.replaceAll('\\', '/')}`], { env, encoding: 'utf8' })
console.log((add.stdout + add.stderr).split('\n').slice(-6).join('\n'))
if (add.status !== 0) { console.error('plugin add failed'); process.exit(1) }

const daemon = await startDaemon()
const patchFile = path.join(profile, 'cordis.patch.yml')
fs.writeFileSync(patchFile, fs.readFileSync(patchFile, 'utf8').replace('__URL__', daemon.url))
daemon.state.decide = (body) => {
  const cmd = String(body.tool_input?.command ?? '')
  if (/secret/.test(cmd)) return { status: 200, body: { decision: 'deny', reason: 'live: credential files are off limits' } }
  if (/git push/.test(cmd)) return { status: 200, body: { decision: 'ask', reason: 'live: pushing needs approval' } }
  return { status: 200, body: { decision: 'allow' } }
}
const mock = spawn(process.execPath, [path.join(root, 'test', 'live', 'mock-model.mjs')], { env: { ...env, MOCK_LOG: modelLog }, stdio: 'ignore' })

const dsh = spawn(process.execPath, [DSH_JS, '--profile', 'acp'], { env, cwd: ws, stdio: ['pipe', 'pipe', 'pipe'] })
let nextId = 0, buf = ''
const pending = new Map(), notes = [], permissions = []
let answer = 'allow-once'
dsh.stdout.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
    let m; try { m = JSON.parse(line) } catch { continue }
    if (m.method && m.id !== undefined) { permissions.push(m); dsh.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: answer } } }) + '\n') }
    else if (m.method) notes.push(m)
    else if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
})
const rpc = (method, params) => new Promise((res) => { const id = ++nextId; pending.set(id, res); dsh.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') })
const updates = () => notes.filter((n) => n.method === 'session/update').map((n) => n.params.update)
const toolResults = () => updates().filter((u) => u.sessionUpdate === 'tool_call_update').map((u) => JSON.stringify(u))
const modelRequests = () => (fs.existsSync(modelLog) ? fs.readFileSync(modelLog, 'utf8').split('\n').filter(Boolean).length : 0)
const prompt = (sessionId, t) => rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: t }] })

let exitCode = 0
try {
  await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
  const tNew = Date.now()
  const sid = (await rpc('session/new', { cwd: ws, mcpServers: [] })).result.sessionId
  const newMs = Date.now() - tNew
  const reg = await until(() => daemon.state.requests.find((r) => r.path === '/v1/sessions/register'), 20000)
  check('session registered with the daemon over ws_monitor', reg.body.session_id === sid && reg.body.channel_type === 'ws_monitor' && reg.body.name === 'live-dsh', JSON.stringify(reg.body))
  await until(() => daemon.state.sockets.some((s) => s.session === sid), 10000)
  check('event socket opened for the session', true)

  let r = await prompt(sid, 'run [echo]')
  check('allowed command ran', toolResults().some((t) => t.includes('hello-from-mock')) && r.result?.stopReason === 'end_turn')
  if (process.env.HUB_ENTRY) {
    const first = JSON.parse(fs.readFileSync(modelLog, 'utf8').split('\n')[0])
    check('hub MCP tools are in the first model request (readiness wait)', first.tools.some((n) => n.startsWith('mcp__agent-hub__')), `session/new took ${newMs} ms`)
  }
  const dec = daemon.state.requests.filter((x) => x.path === '/v1/hooks/decide')
  check('decide body names the hub tool and the session', dec.at(-1)?.body.tool_name === 'PowerShell' && dec.at(-1)?.body.session_id === sid, JSON.stringify(dec.at(-1)?.body.tool_name))

  const before = toolResults().length
  r = await prompt(sid, 'run [deny]')
  const denied = toolResults().slice(before).some((t) => t.includes('credential files are off limits'))
  check('denied pwsh command is blocked with the hub reason', denied)

  permissions.length = 0
  r = await prompt(sid, 'run [ask]')
  check('ask reaches session/request_permission over ACP', permissions.some((p) => p.method === 'session/request_permission'), `requests: ${permissions.length}`)

  const n0 = modelRequests()
  daemon.sendFrame(sid, { type: 'session_message', message: { msg_id: 'live-1', to_session_id: sid, from_session_id: 'peer', body: 'WAKE-LIVE please report' }, envelope: 'Message from peer: WAKE-LIVE please report' })
  await until(() => modelRequests() > n0, 15000)
  await sleep(500)
  const last = fs.readFileSync(modelLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).at(-1)
  check('wake message delivered into the idle session (a new model turn saw it)', /WAKE-LIVE/.test(last.lastUser), last.lastUser.slice(0, 80))
  check('wake acked to the daemon', daemon.state.requests.some((x) => x.path === '/v1/messages/live-1/ack'))

  const sockets = daemon.state.sockets.length
  await daemon.close()
  const mark = toolResults().length
  r = await prompt(sid, 'run [echo]')
  const down = toolResults().slice(mark).some((t) => t.includes('cannot be reached'))
  check('daemon down: the tool call is denied (fails closed)', down)
  void sockets
} catch (e) {
  console.error('live run error:', e); exitCode = 1
}
const t0 = Date.now()
dsh.stdin.end()
const exited = await Promise.race([new Promise((r) => dsh.on('exit', () => r(true))), sleep(15000).then(() => false)])
check('dsh exits promptly once its client disconnects (socket torn down by ctx.effect)', exited, `${Date.now() - t0} ms`)
if (!exited) dsh.kill()
mock.kill()
await daemon.close().catch(() => {})
fs.rmSync(ws, { recursive: true, force: true })
if (results.some((x) => !x.ok)) exitCode = 1
process.exit(exitCode)



