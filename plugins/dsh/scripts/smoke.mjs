// Loads the entry the way a published package would be loaded, and fails if the contract dsh needs is missing.
import * as plugin from '../src/index.js'
for (const k of ['name', 'inject', 'Config', 'apply']) if (!(k in plugin)) throw new Error(`entry does not export ${k}`)
if ('default' in plugin) throw new Error('entry must not have a default export')
console.log('smoke ok')
