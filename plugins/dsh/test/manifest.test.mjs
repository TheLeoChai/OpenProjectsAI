import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as plugin from '../src/index.js'

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

test('entry exports name, inject, Config and apply, and no default', () => {
  assert.equal(plugin.name, 'agent-hub')
  assert.deepEqual(plugin.inject, ['agents'])
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.Config, 'function')
  assert.equal('default' in plugin, false)
})

test('Config defaults', () => {
  const c = plugin.Config({})
  assert.equal(c.policy.timeoutMs, 3000)
  assert.equal(c.policy.cli, 'dsh')
  assert.equal(c.mcp.serverName, 'agent-hub')
})

test('manifest: dsh block, bundle patch, peer range pinned to the tested release line', () => {
  assert.deepEqual(pkg.dsh, { manifestVersion: 1, bundle: { patch: './cordis.patch.yml' } })
  for (const [k, v] of Object.entries(pkg.peerDependencies)) if (k.startsWith('@deepseek-ai/dsh-')) assert.equal(v, '>=0.2.2-rc.5 <0.3.0', k)
  assert.ok(pkg.files.includes('cordis.patch.yml'))
})

test('bundle patch inserts the plugin and the hub MCP entry with a call timeout of at least 600000 ms', () => {
  assert.match(patch, /name: dsh-agent-hub/)
  assert.match(patch, /name: '@deepseek-ai\/dsh-mcp-client'/)
  assert.match(patch, /serverName: agent-hub/)
  assert.ok(Number(/toolCallTimeoutMs: (\d+)/.exec(patch)[1]) >= 600000)
})
