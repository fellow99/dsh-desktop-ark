/**
 * 本机 HDC 调试端点发现。
 *
 * 与应用沙箱约束一致：`/proc/net/tcp` 不可读、toybox netstat 往往只输出表头，
 * 因此先尝试系统参数与 netstat 快路径，再对回环/本机 IPv4 做端口扫描，
 * 用最小 HDC 握手（回帧头 “HW”）区分真正的 hdcd 与其他监听服务。
 */
import { spawn } from 'node:child_process'
import net from 'node:net'
import os from 'node:os'
import { probeHdcPort } from './hdc.js'

const MIN_SCAN_PORT = 1024
const MAX_SCAN_PORT = 65535
const DEFAULT_CONCURRENCY = 512
const DEFAULT_CONNECT_TIMEOUT_MS = 80
const DEFAULT_PROBE_TIMEOUT_MS = 900
const DEFAULT_BUDGET_MS = 22000

/** @param {number} timeoutMs */
function readListenTable(timeoutMs) {
  const candidates = [
    { file: '/bin/toybox', args: ['netstat', '-lnt'] },
    { file: '/system/bin/toybox', args: ['netstat', '-lnt'] },
    { file: 'toybox', args: ['netstat', '-lnt'] },
  ]
  return new Promise((resolve) => {
    let index = 0
    const attempt = () => {
      if (index >= candidates.length) {
        resolve('')
        return
      }
      const item = candidates[index++]
      let output = ''
      let settled = false
      let child
      try {
        child = spawn(item.file, item.args, { stdio: ['ignore', 'pipe', 'ignore'] })
      } catch (error) {
        // 可执行文件不存在或不允许执行时换下一个候选。
        void error
        attempt()
        return
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          child.kill('SIGKILL')
        } catch (error) {
          // 进程可能已退出；忽略终止失败。
          void error
        }
        attempt()
      }, timeoutMs)
      child.on('error', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        attempt()
      })
      child.stdout.on('data', (chunk) => {
        if (output.length < 65536) output += chunk.toString('utf8')
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code === 0 && output.length > 0) resolve(output)
        else attempt()
      })
    }
    attempt()
  })
}

/** @param {number} timeoutMs */
function readSystemHdcPort(timeoutMs) {
  const candidates = [
    { file: '/system/bin/param', args: ['get', 'persist.hdc.port'] },
    { file: '/bin/param', args: ['get', 'persist.hdc.port'] },
    { file: 'param', args: ['get', 'persist.hdc.port'] },
  ]
  return new Promise((resolve) => {
    let index = 0
    const attempt = () => {
      if (index >= candidates.length) {
        resolve(0)
        return
      }
      const item = candidates[index++]
      let output = ''
      let settled = false
      let child
      try {
        child = spawn(item.file, item.args, { stdio: ['ignore', 'pipe', 'ignore'] })
      } catch (error) {
        // 可执行文件不存在或不允许执行时换下一个候选。
        void error
        attempt()
        return
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try {
          child.kill('SIGKILL')
        } catch (error) {
          // 进程可能已退出；忽略终止失败。
          void error
        }
        attempt()
      }, timeoutMs)
      child.stdout.on('data', (chunk) => {
        if (output.length < 4096) output += chunk.toString('utf8')
      })
      child.on('error', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        attempt()
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const match = /(?:^|\s)(\d{1,5})(?:\s|$)/.exec(output.trim())
        const value = match === null ? 0 : Number(match[1])
        if (code === 0 && Number.isInteger(value) && value >= 1 && value <= 65535) resolve(value)
        else attempt()
      })
    }
    attempt()
  })
}

/**
 * 从 netstat 文本解析 LISTEN 端口。
 * @param {string} text
 */
export function parseListenPorts(text) {
  const seen = new Set()
  const ports = []
  const re = /\btcp6?\s+\d+\s+\d+\s+(\S+)\s+\S+\s+LISTEN\b/gi
  let match
  while ((match = re.exec(text)) !== null) {
    const local = match[1]
    const colon = local.lastIndexOf(':')
    if (colon <= 0) continue
    const value = Number(local.slice(colon + 1))
    if (!Number.isInteger(value) || value < 1 || value > 65535 || seen.has(value)) continue
    seen.add(value)
    ports.push(value)
  }
  return ports
}

/**
 * 本机非回环 IPv4 地址（最多 3 个），用于 hdcd 只绑定 Wi-Fi 网卡的兜底扫描。
 */
export function localIpv4Addresses() {
  const list = []
  try {
    const ifaces = os.networkInterfaces()
    for (const name of Object.keys(ifaces)) {
      const entries = ifaces[name] || []
      for (const info of entries) {
        if (!info || info.internal) continue
        if (info.family === 'IPv4' || info.family === 4) list.push(info.address)
      }
    }
  } catch (error) {
    // 获取网卡列表失败时退回仅扫描回环。
    void error
  }
  return Array.from(new Set(list)).slice(0, 3)
}

/** @param {number} port @param {{ host?: string, timeoutMs?: number }} options */
function probePort(port, options) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
  const host = options.host || '127.0.0.1'
  return new Promise((resolve) => {
    let settled = false
    let socket = null
    let timer = null
    const finish = (ok) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      try {
        if (socket !== null) socket.destroy()
      } catch (error) {
        // socket 已关闭；忽略销毁失败。
        void error
      }
      resolve(ok)
    }
    timer = setTimeout(() => finish(false), timeoutMs)
    try {
      socket = net.connect({ host, port })
      socket.on('connect', () => finish(true))
      socket.on('error', () => finish(false))
    } catch (error) {
      void error
      finish(false)
    }
  })
}

/**
 * 扫描端口并用 HDC 握手识别调试端点。
 * @param {{ host?: string, minPort?: number, maxPort?: number, concurrency?: number, connectTimeoutMs?: number, probeTimeoutMs?: number, budgetMs?: number }} [options]
 */
export function scanAndIdentifyHdc(options = {}) {
  const host = options.host || '127.0.0.1'
  const minPort = Number.isFinite(options.minPort) ? options.minPort : MIN_SCAN_PORT
  const maxPort = Number.isFinite(options.maxPort) ? options.maxPort : MAX_SCAN_PORT
  const concurrency = Number.isFinite(options.concurrency) ? options.concurrency : DEFAULT_CONCURRENCY
  const connectTimeoutMs = Number.isFinite(options.connectTimeoutMs) ? options.connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
  const probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) ? options.probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_BUDGET_MS
  const openPorts = []
  return new Promise((resolve) => {
    let finished = false
    let next = maxPort
    let active = 0
    let pendingProbes = 0
    let scanned = 0
    let candidates = 0
    const finish = (port) => {
      if (finished) return
      finished = true
      clearTimeout(budget)
      resolve({ port, scanned, candidates, openPorts })
    }
    const budget = setTimeout(() => finish(0), budgetMs)
    const pump = () => {
      while (!finished && active < concurrency && next >= minPort) {
        const port = next--
        active += 1
        scanned += 1
        probePort(port, { host, timeoutMs: connectTimeoutMs }).then((ok) => {
          active -= 1
          if (ok) {
            candidates += 1
            if (openPorts.length < 8) openPorts.push(port)
            pendingProbes += 1
            void probeHdcPort(port, { host, timeoutMs: probeTimeoutMs }).then((hit) => {
              pendingProbes -= 1
              if (hit) finish(port)
              else if (!finished && next < minPort && active === 0 && pendingProbes === 0) finish(0)
            })
          }
          if (!finished) {
            if (next < minPort && active === 0 && pendingProbes === 0) finish(0)
            else pump()
          }
        })
      }
    }
    pump()
  })
}

/**
 * 自动发现本机 HDC 调试端口。返回值中 stage 30 表示找到，31 表示失败。
 * @param {{ paramTimeoutMs?: number, tableTimeoutMs?: number, probeTimeoutMs?: number, connectTimeoutMs?: number, concurrency?: number, budgetMs?: number, minPort?: number, maxPort?: number }} [options]
 */
export async function discoverHdcPort(options = {}) {
  const probeTimeoutMs = Number.isFinite(options.probeTimeoutMs) ? options.probeTimeoutMs : DEFAULT_PROBE_TIMEOUT_MS
  const declared = await readSystemHdcPort(Number.isFinite(options.paramTimeoutMs) ? options.paramTimeoutMs : 1200)
  if (declared > 0 && await probeHdcPort(declared, { timeoutMs: probeTimeoutMs })) {
    return { ok: true, port: declared, stage: 30, via: 'param' }
  }
  const table = await readListenTable(Number.isFinite(options.tableTimeoutMs) ? options.tableTimeoutMs : 1500)
  const ports = parseListenPorts(table)
  for (const port of ports) {
    if (await probeHdcPort(port, { timeoutMs: probeTimeoutMs })) {
      return { ok: true, port, stage: 30, via: 'netstat', candidates: ports.length }
    }
  }
  const scan = await scanAndIdentifyHdc({ ...options, host: '127.0.0.1' })
  if (scan.port > 0) {
    return { ok: true, port: scan.port, stage: 30, via: 'loopback', candidates: scan.candidates, scanned: scan.scanned }
  }
  const localIps = localIpv4Addresses()
  for (const host of localIps) {
    const scanLocal = await scanAndIdentifyHdc({ ...options, host })
    if (scanLocal.port > 0) {
      return { ok: true, port: scanLocal.port, stage: 30, via: 'local-ip', candidates: scanLocal.candidates, scanned: scanLocal.scanned }
    }
  }
  return {
    ok: false,
    stage: 31,
    error: '未找到本机调试端口，请确认系统调试已开启后重试。',
    scanned: scan.scanned,
    candidates: scan.candidates,
    openPorts: scan.openPorts,
    triedLocalIps: localIps.length,
  }
}
