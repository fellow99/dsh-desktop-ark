#!/usr/bin/env node
/**
 * 真机取证小工具：通过 Node inspector（`INSPECT_PORT`）在载荷进程内求值一段表达式。
 *
 *   node scripts/cdp-eval.mjs --port 19229 --expr "Object.keys(globalThis).length"
 *   node scripts/cdp-eval.mjs --port 19229 --file probe.js --await
 *
 * 只做一件事：`Runtime.evaluate`，等 `awaitPromise`，把结果原样打到 stdout。
 * 为什么需要它：真机上 `hdc fport` 转发的是**进程内 Node 的 inspector**，比 CDP
 * （WebView）稳，且能直接摸到宿主注册的路由与 `fetch` 全局，适合验“某个 HTTP 路由到底通不通”。
 */
import { readFileSync } from 'node:fs'

function parseArgs(argv) {
  const out = { port: 19229, expr: '', file: '', awaitPromise: true, timeoutMs: 60000 }
  for (let i = 2; i < argv.length; i += 1) {
    const key = argv[i]
    const next = argv[i + 1]
    if (key === '--port') { out.port = Number(next); i += 1 } else if (key === '--expr') { out.expr = next; i += 1 } else if (key === '--file') { out.file = next; i += 1 } else if (key === '--no-await') { out.awaitPromise = false } else if (key === '--timeout') { out.timeoutMs = Number(next); i += 1 }
  }
  return out
}

const args = parseArgs(process.argv)
const expression = args.file === '' ? args.expr : readFileSync(args.file, 'utf8')
if (expression === '') {
  console.error('[cdp-eval] 需要 --expr 或 --file')
  process.exit(2)
}

async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  return await response.json()
}

function openSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    socket.addEventListener('open', () => resolve(socket))
    socket.addEventListener('error', (event) => reject(new Error(`inspector socket 失败：${String(event?.message ?? event)}`)))
  })
}

let nextId = 1
const pending = new Map()
function send(socket, method, params) {
  const id = nextId
  nextId += 1
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
}

const targets = await listTargets(args.port)
if (targets.length === 0) {
  console.error('[cdp-eval] inspector 里没有可用 target')
  process.exit(1)
}
const target = targets.find((item) => item.type === 'node') ?? targets[0]
const socket = await openSocket(target.webSocketDebuggerUrl)
socket.addEventListener('message', (event) => {
  const message = JSON.parse(event.data)
  if (message.id === undefined) return
  const entry = pending.get(message.id)
  if (entry === undefined) return
  pending.delete(message.id)
  if (message.error !== undefined) entry.reject(new Error(`${message.error.message} (${message.error.code})`))
  else entry.resolve(message.result)
})

await send(socket, 'Runtime.enable', {})
const timer = setTimeout(() => {
  console.error(`[cdp-eval] 超时（${args.timeoutMs} ms）`)
  process.exit(1)
}, args.timeoutMs)
const result = await send(socket, 'Runtime.evaluate', {
  expression,
  awaitPromise: args.awaitPromise,
  returnByValue: true,
  timeout: args.timeoutMs,
})
clearTimeout(timer)
socket.close()

if (result.exceptionDetails !== undefined) {
  console.error('[cdp-eval] 表达式抛异常：')
  console.error(JSON.stringify(result.exceptionDetails, null, 2))
  process.exit(1)
}
const value = result.result?.value
if (typeof value === 'string') console.log(value)
else console.log(JSON.stringify(value, null, 2))
