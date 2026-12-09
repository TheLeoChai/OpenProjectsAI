// Runs the suite and, because a test that leaks a socket would otherwise hang CI, kills it after a deadline.
import { spawn } from 'node:child_process'
const p = spawn(process.execPath, ['--test', '--test-timeout=60000', '--test-force-exit', 'test/*.test.mjs'], { stdio: 'inherit' })
const t = setTimeout(() => { console.error('test run exceeded 5 minutes'); p.kill() }, 300_000)
p.on('exit', (code) => { clearTimeout(t); process.exit(code ?? 1) })

