// Entry. No default export: dsh's loader folds one and loses `inject` (the reference plugin's postmortem).
import z from '@deepseek-ai/schemastery'
import { daemonTarget } from './daemon.js'
import { createPolicy } from './policy.js'
import { createSessions } from './sessions.js'
import { hubStatus, hubDispatch } from './commands.js'

export const name = 'agent-hub'
export const inject = ['agents']

export const Config = z.object({
  daemonUrl: z.string().default('').description('Daemon base URL; empty reads AGENT_HUB_DAEMON_URL or the hub config.'),
  tokenFile: z.string().default('').description('Daemon token file; empty reads AGENT_HUB_DAEMON_TOKEN_FILE or the hub home.'),
  policy: z.object({
    enabled: z.boolean().default(true),
    timeoutMs: z.number().default(3000),
    cli: z.string().default('dsh'),
  }).default({}),
  notices: z.object({
    enabled: z.boolean().default(true),
    name: z.string().default('').description('Name other agents use to message this session.'),
  }).default({}),
  commands: z.object({ enabled: z.boolean().default(true) }).default({}),
  mcp: z.object({
    serverName: z.string().default('openprojects'),
    readyWaitMs: z.number().default(10_000).description('Hold a new session up to this long until the hub tools are listed; 0 turns it off.'),
  }).default({}),
})

export function apply(ctx, config = {}) {
  const c = Config(config)
  const target = () => daemonTarget(c)

  if (c.policy.enabled) ctx.on('tools/pre-execute', createPolicy(target, c.policy))

  const sessions = c.notices.enabled ? createSessions(ctx, target, c.notices) : null
  const prefix = `mcp__${c.mcp.serverName}__`
  ctx.on('agent/created', async ({ agent }) => {
    // The hub's tools connect 5 to 7 s after the session starts, and a model that starts sooner does not see them.
    // Listeners are awaited before the agent takes input, so waiting here closes the gap.
    const tools = ctx.get('tools')
    if (c.mcp.readyWaitMs > 0 && tools) {
      const until = Date.now() + c.mcp.readyWaitMs
      while (Date.now() < until && !tools.schemas(agent).some((t) => t.name?.startsWith(prefix) || t.name?.startsWith('mcp__agent-hub__'))) await new Promise((r) => setTimeout(r, 250))
    }
    if (sessions) void sessions.track(agent).catch(() => {})
  })
  if (sessions) ctx.effect(function* () { yield async () => { await sessions.stop() } }, 'agent-hub.sessions')

  if (c.commands.enabled) {
    ctx.inject(['commands'], (inner) => {
      const reg = (cmd) => inner.commands.register(cmd)
      reg({ name: 'hub-status', description: 'Show the agent hub daemon and its sessions', handler: () => hubStatus(target) })
      reg({ name: 'hub-dispatch', description: 'Start a hub agent: /hub-dispatch <provider> <prompt>', handler: (inv) => hubDispatch(inv.agent, inv.rawInput, c.mcp.serverName) })
    })
  }
}
