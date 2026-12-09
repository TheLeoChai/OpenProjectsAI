// Two slash commands. Neither holds hub logic: status reads the daemon, dispatch hands the work to the hub's own tool.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { call } from './daemon.js'
import { SOURCE_KIND } from './sessions.js'

const ok = (text) => ({ kind: 'success', text })
const err = (text) => ({ kind: 'error', text })

export async function hubStatus(target) {
  const [health, list] = await Promise.all([call(target(), 'GET', '/v1/health', undefined, 4000), call(target(), 'GET', '/v1/sessions', undefined, 4000)])
  if (health.failed || health.status !== 200) return err(`The hub daemon is not reachable (${health.failed ?? `HTTP ${health.status}`}).`)
  const lines = [`Hub daemon up. Sessions: ${health.json?.sessions ?? '?'}. Comms: ${health.json?.comms ? 'on' : 'off'}.`]
  const sessions = list.status === 200 && Array.isArray(list.json?.sessions) ? list.json.sessions : []
  for (const s of sessions.slice(0, 20)) lines.push(`${s.name ?? s.session_id}  ${s.provider ?? s.cli_type ?? ''}  ${s.status ?? ''}`.trimEnd())
  if (list.status !== 200) lines.push('(the session list needs the daemon token)')
  return ok(lines.join('\n'))
}

/** The hub's dispatch is its agent_dispatch tool, so the command asks the model to call it (it is already in this session over MCP). */
export function hubDispatch(agent, rawInput, serverName) {
  const m = /^\s*(\S+)\s+([\s\S]+\S)\s*$/.exec(rawInput)
  if (!m) return err('Usage: /hub-dispatch <provider> <prompt>')
  agent.followup(createUserMessage({
    content: [{ type: 'text', text: `Call the tool mcp__${serverName}__agent_dispatch now with provider "${m[1]}" and this prompt, then report the agent id:\n\n${m[2]}` }],
    source: { kind: SOURCE_KIND },
  }))
  return ok(`Dispatching to ${m[1]} through the hub.`)
}
