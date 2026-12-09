// The plugin on a real cordis Context with the real dsh command registry. `agents` is a small stand-in (the real registry
// needs the whole session stack); the tool pipeline is driven by the same waterfall dsh's executor uses.
import { Context, Service } from '@deepseek-ai/cordis'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import * as plugin from '../../src/index.js'

class Agents extends Service {
  live = new Map()
  constructor(ctx) { super(ctx, 'agents') }
  get(id) { return this.live.get(id) }
}
class Tools extends Service {
  names = []
  constructor(ctx) { super(ctx, 'tools') }
  schemas() { return this.names.map((name) => ({ name })) }
}

export function fakeAgent(id, extra = {}) {
  const followups = []
  return { followups, session: { header: { id, cwd: '/work', ...extra } }, followup: (m) => followups.push(m) }
}

export async function mount(config) {
  const ctx = new Context()
  await ctx.plugin(CommandRuntime)
  ctx.plugin(Agents)
  ctx.plugin(Tools)
  const fiber = ctx.plugin(plugin, config)
  await new Promise((r) => setTimeout(r, 50))
  const preExecute = (name, args, agent = fakeAgent('sess-1')) =>
    ctx.waterfall('tools/pre-execute', { name, arguments: args, agent, callId: 'c1' }, async () => ({ kind: 'allow' }))
  const create = async (agent) => {
    ctx.agents.live.set(agent.session.header.id, agent)
    await ctx.serial('agent/created', { agent, source: { kind: 'new' } })
  }
  return { ctx, fiber, preExecute, create, dispose: () => ctx.fiber.dispose() }
}

