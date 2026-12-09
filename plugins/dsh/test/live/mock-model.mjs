// A scripted OpenAI-compatible Chat Completions server for live runs. The last "[tag]" in the conversation picks a
// scenario: one shell tool call, then a final text that repeats the tool result. Every request is appended to MOCK_LOG.
import http from 'node:http'
import fs from 'node:fs'

const PORT = Number(process.env.MOCK_PORT) || 18099
const LOG = process.env.MOCK_LOG
const SCENARIOS = {
  echo: 'echo hello-from-mock',
  deny: 'cat secret.txt',
  ask: 'git push origin main',
  none: null,
}
const text = (c) => (typeof c === 'string' ? c : (c || []).map((p) => p.text || '').join(''))

http.createServer((req, res) => {
  let b = ''
  req.on('data', (d) => { b += d })
  req.on('end', () => {
    if (req.method === 'GET' && req.url.includes('/models')) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model', object: 'model' }] })) }
    if (!req.url.includes('/chat/completions')) { res.statusCode = 404; return res.end('{}') }
    const j = JSON.parse(b || '{}'); const m = j.messages || []
    const tools = (j.tools || []).map((t) => t.function?.name)
    const shell = tools.find((t) => t === 'pwsh' || t === 'bash')
    let tag = 'none'
    for (const x of [...m].reverse()) {
      if (x.role !== 'user') continue
      const f = [...text(x.content).matchAll(/\[(\w+)\]/g)].map((a) => a[1]).find((k) => k in SCENARIOS)
      if (f) { tag = f; break }
    }
    const lastIsTool = m[m.length - 1]?.role === 'tool'
    if (LOG) fs.appendFileSync(LOG, JSON.stringify({ tag, lastIsTool, tools, lastUser: text([...m].reverse().find((x) => x.role === 'user')?.content) }) + '\n')
    const command = SCENARIOS[tag]
    let msg, finish
    if (!lastIsTool && command && shell) {
      msg = { role: 'assistant', content: null, tool_calls: [{ id: `call_${Date.now()}`, type: 'function', function: { name: shell, arguments: JSON.stringify({ command, description: `scenario ${tag}` }) } }] }; finish = 'tool_calls'
    } else {
      msg = { role: 'assistant', content: lastIsTool ? `FINAL: tool result was: ${text(m[m.length - 1].content).slice(0, 300)}` : `FINAL: no tool scripted (${tag}), tools=${tools.join(',')}` }; finish = 'stop'
    }
    const base = { id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: j.model || 'mock-model' }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`)
    send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: msg.tool_calls ? null : '' }, finish_reason: null }] })
    if (msg.tool_calls) {
      const tc = msg.tool_calls[0]; const a = tc.function.arguments; const h = Math.ceil(a.length / 2)
      send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: a.slice(0, h) } }] }, finish_reason: null }] })
      send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: a.slice(h) } }] }, finish_reason: null }] })
    } else for (const w of msg.content.match(/.{1,12}/g)) send({ ...base, choices: [{ index: 0, delta: { content: w }, finish_reason: null }] })
    send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] })
    if (j.stream_options?.include_usage) send({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
    res.end('data: [DONE]\n\n')
  })
}).listen(PORT, '127.0.0.1')
