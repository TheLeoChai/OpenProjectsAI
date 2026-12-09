// The hub's policy on every dsh tool call. The daemon decides (POST /v1/hooks/decide); this file only names the tool the
// way the hub's evaluator knows it and turns the verdict into a dsh PreToolDecision. It FAILS CLOSED: any answer that is not
// a clear allow, ask or deny from the daemon is a deny. The Claude hooks bridge is not used (its exit-2 block does not work
// on Windows, see README).
import { call } from './daemon.js'

/** dsh tool name to the name the hub's evaluator (src/policy/evaluate.ts) classifies. mcp__<server>__<tool> passes through. */
const HUB_NAME = {
  pwsh: 'PowerShell',
  bash: 'Bash',
  edit: 'Edit',
  write: 'Write',
  read: 'Read',
  glob: 'Glob',
  grep: 'Grep',
  web_fetch: 'WebFetch',
  subagent: 'Task',
  subagent_fork: 'Task',
}

export function hubToolName(name) {
  return HUB_NAME[name] ?? name
}

const deny = (reason) => ({ kind: 'deny', reason: `agent-hub policy: ${reason}` })

/**
 * @param {() => { url: string, token: string }} target
 * @param {{ timeoutMs: number, cli: string }} opts
 */
export function createPolicy(target, opts) {
  // A daemon that predates cli "dsh" answers 400; the Claude name set is the same, so it is asked as "claude" from then on.
  let cli = opts.cli
  return async function preExecute(exec, next) {
    try {
      const header = exec.agent?.session?.header
      const input = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
      const ask = (c) => call(target(), 'POST', '/v1/hooks/decide', {
        cli: c,
        session_id: header?.id ?? null,
        tool_name: hubToolName(exec.name),
        tool_input: input,
        cwd: input.workdir ?? header?.cwd ?? null,
        hub_owned: process.env.AGENT_HUB_OWNED_SESSION === '1',
        mode: process.env.AGENT_HUB_DSH_MODE ?? null,
      }, opts.timeoutMs)
      let res = await ask(cli)
      if (res.status === 400 && cli === 'dsh') {
        cli = 'claude'
        res = await ask(cli)
      }
      if (res.failed === 'slow') return deny(`the hub did not answer within ${opts.timeoutMs / 1000} s`)
      if (res.failed) return deny('the hub cannot be reached')
      if (res.status !== 200 || typeof res.json?.decision !== 'string') {
        return deny(`the hub could not decide (HTTP ${res.status}${res.json?.error ? `: ${String(res.json.error).slice(0, 160)}` : ''})`)
      }
      const reason = res.json.reason ? String(res.json.reason) : undefined
      switch (res.json.decision) {
        case 'allow': return await next()
        case 'ask': return { kind: 'ask', reason: `agent-hub policy: ${reason ?? 'approval needed'}` }
        case 'deny': return deny(reason ?? 'denied')
        default: return deny(`unknown verdict "${String(res.json.decision).slice(0, 40)}"`)
      }
    } catch (e) {
      return deny(`policy check failed (${e instanceof Error ? e.message : String(e)})`)
    }
  }
}
