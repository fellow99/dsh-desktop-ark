/**
 * `@dsh-ohos/device-control` —— 本机设备操控插件（Host 半边）。
 *
 * 职责：
 *   - 注册「设备连接」面板使用的本机路由（状态/设置、发现端口、授权连接、按会话授权）；
 *   - 注册 6 个结构化 `device_*` Agent 工具；
 *   - 由 `DeviceControl` 实例持有设置、HDC 认证状态、按会话授权和界面快照。
 * 不暴露任意 shell；端口发现只做本机握手识别，不读取凭据。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { HostBridgeError, invoke as invokeHost } from '@dsh-ohos/host-bridge'
import { DeviceControl, validPort, validSessionId } from './controller.js'

export const name = 'device-control-ohos'
export const inject = ['webServer', 'tools']

const MAX_TEXT = 12000
const STATE_BODY_LIMIT = 1024
const AUTH_BODY_LIMIT = 1024
const CONSENT_BODY_LIMIT = 1024
const CONNECTION_BODY_LIMIT = 1024
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::ffff:127.0.0.1', '::1'])

/** 连接设置路由：本机面板读写「本机 Host / 远程 Host」模式。 */
export const CONNECTION_PATH = '/device-control/connection'

/** @param {import('node:http').IncomingMessage} req */
function isLocalRequest(req) {
  const remote = req.socket?.remoteAddress
  if (!remote || !LOOPBACK_ADDRESSES.has(remote)) return false
  const host = String(req.headers.host || '')
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) && !/^\[::1\]:\d+$/.test(host)) return false
  const origin = req.headers.origin
  if (origin !== undefined && origin !== `http://${host}`) return false
  const site = req.headers['sec-fetch-site']
  if (site === 'cross-site' || site === 'same-site') return false
  return true
}

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} body */
function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

/**
 * 读取受限 JSON 对象。
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 */
async function readJsonBody(req, maxBytes) {
  let total = 0
  const chunks = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > maxBytes) return { ok: false, status: 413, error: '请求体过大' }
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim().length === 0) return { ok: true, body: {} }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, status: 400, error: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, error: '请求体必须是对象' }
  }
  return { ok: true, body: parsed }
}

/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
function requireJsonPost(req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: '仅支持 POST' })
    return false
  }
  const essence = String(req.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase()
  if (essence !== 'application/json') {
    sendJson(res, 415, { ok: false, error: 'content-type 必须是 application/json' })
    return false
  }
  return true
}

/** @param {string} text */
function clip(text) {
  const value = String(text ?? '')
  return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}\n…(截断)` : value
}

const toolOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      text: { type: 'string', required: true },
    },
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

const success = (text) => ({ ok: true, text: clip(text) })
const failure = (error) => ({ ok: false, text: `设备操控失败：${error instanceof Error ? error.message : String(error)}` })

/** @param {object} result @param {number} offset @param {number} limit */
function formatNodes(result, offset, limit) {
  const list = Array.isArray(result.nodes) ? result.nodes : []
  const lines = []
  let size = 0
  for (let i = offset; i < Math.min(list.length, offset + limit); i++) {
    const node = list[i]
    const row = `${i + 1}. ${JSON.stringify(String(node.text || node.label || '(无文本)').slice(0, 240))}`
      + ` type=${JSON.stringify(String(node.type || '').slice(0, 120))} id=${JSON.stringify(String(node.id || '').slice(0, 120))}`
      + ` label=${JSON.stringify(String(node.label || '').slice(0, 240))}${node.clickable ? ' [可点击]' : ''} @ ${node.bounds || '无坐标'}`
    if (size + row.length > MAX_TEXT - 500) break
    lines.push(row)
    size += row.length + 1
  }
  const next = offset + lines.length
  const focus = [result.bundle ? `应用=${result.bundle}` : '', result.page ? `页面=${result.page}` : ''].filter((s) => s.length > 0).join(' ')
  return `${focus ? focus + '\n' : ''}界面节点 ${list.length} 个；snapshotId=${result.snapshotId || ''} capturedAt=${result.capturedAt || 0}\n`
    + lines.join('\n') + (next < list.length ? `\n后续节点：使用相同 snapshotId，offset=${next} 继续；界面变化后重新观察。` : '\n已列完。')
}

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {DeviceControl} controller */
function registerRoutes(ctx, controller) {
  const forbidden = (res) => sendJson(res, 403, { ok: false, error: '仅允许本机页面访问' })

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: '/device-control/state',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        forbidden(res)
        return
      }
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: '仅允许本机页面访问' })
        return
      }
      if (req.method === 'GET') {
        const url = new URL(String(req.url || '/'), 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') || undefined
        sendJson(res, 200, controller.state(sessionId))
        return
      }
      if (!requireJsonPost(req, res)) return
      const parsed = await readJsonBody(req, STATE_BODY_LIMIT)
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error })
        return
      }
      try {
        const sessionId = typeof parsed.body.sessionId === 'string' ? parsed.body.sessionId : undefined
        sendJson(res, 200, { ...controller.updateSettings(parsed.body), consent: controller.state(sessionId).consent })
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'device-control: state route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: CONNECTION_PATH,
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        forbidden(res)
        return
      }
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: '仅允许本机页面访问' })
        return
      }
      if (req.method === 'GET') {
        try {
          const reply = await invokeHost('connection.get', {})
          sendJson(res, 200, reply)
        } catch (error) {
          sendJson(res, 502, {
            ok: false,
            code: 'connection-unavailable',
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof HostBridgeError && error.hostError !== undefined ? { detail: error.hostError } : {}),
          })
        }
        return
      }
      if (!requireJsonPost(req, res)) return
      const parsed = await readJsonBody(req, CONNECTION_BODY_LIMIT)
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error })
        return
      }
      const mode = typeof parsed.body.mode === 'string' ? parsed.body.mode : ''
      const remoteUrl = typeof parsed.body.remoteUrl === 'string' ? parsed.body.remoteUrl : ''
      if (mode !== 'local' && mode !== 'remote') {
        sendJson(res, 400, { ok: false, error: 'mode 必须是 local 或 remote' })
        return
      }
      if (mode === 'remote' && remoteUrl.trim() === '') {
        sendJson(res, 400, { ok: false, error: '远程模式需要填写 DSH 地址' })
        return
      }
      try {
        const reply = await invokeHost('connection.set', { mode, remoteUrl })
        sendJson(res, 200, reply)
      } catch (error) {
        sendJson(res, 502, {
          ok: false,
          code: 'connection-save-failed',
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof HostBridgeError && error.hostError !== undefined ? { detail: error.hostError } : {}),
        })
      }
    },
  }), 'device-control: connection route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: '/device-control/auth',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        forbidden(res)
        return
      }
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: '仅允许本机页面访问' })
        return
      }
      if (!requireJsonPost(req, res)) return
      const parsed = await readJsonBody(req, AUTH_BODY_LIMIT)
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error })
        return
      }
      const port = Number(parsed.body.port)
      if (!validPort(port)) {
        sendJson(res, 400, { ok: false, error: '端口范围必须是 1-65535' })
        return
      }
      try {
        const result = await controller.authorize(port)
        sendJson(res, result.ok ? 200 : 502, result)
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'device-control: auth route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: '/device-control/discover',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        forbidden(res)
        return
      }
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: '仅允许本机页面访问' })
        return
      }
      if (!requireJsonPost(req, res)) return
      const parsed = await readJsonBody(req, AUTH_BODY_LIMIT)
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error })
        return
      }
      try {
        const result = await controller.discover()
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, 500, { ok: false, stage: 31, error: error instanceof Error ? error.message : String(error) })
      }
    },
  }), 'device-control: discover route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: '/device-control/consent',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        forbidden(res)
        return
      }
      if (!isLocalRequest(req)) {
        sendJson(res, 403, { ok: false, error: '仅允许本机页面访问' })
        return
      }
      if (!requireJsonPost(req, res)) return
      const parsed = await readJsonBody(req, CONSENT_BODY_LIMIT)
      if (!parsed.ok) {
        sendJson(res, parsed.status, { ok: false, error: parsed.error })
        return
      }
      const sessionId = parsed.body.sessionId
      const enabled = parsed.body.enabled
      if (!validSessionId(sessionId)) {
        sendJson(res, 400, { ok: false, error: '缺少有效的会话标识' })
        return
      }
      if (typeof enabled !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'enabled 必须是布尔值' })
        return
      }
      const result = controller.setConsent(sessionId, enabled)
      sendJson(res, result.ok ? 200 : 409, result)
    },
  }), 'device-control: consent route')
}

/** @param {import('@deepseek-ai/cordis').Context} ctx @param {DeviceControl} controller */
function registerTools(ctx, controller) {
  /**
   * @param {object} exec
   * @returns {string}
   */
  const sessionOf = (exec) => {
    const id = exec?.agent?.session?.id
    return typeof id === 'string' ? id : ''
  }

  ctx.tools.register(defineTool({
    name: 'device_observe',
    description: '重新抓取当前设备界面，返回节点文本、类型、无障碍标签、坐标和快照编号。大界面用返回的 snapshotId 与 offset 翻页，快照有效期30秒；操作或界面变化后重新观察。坐标使用设备物理像素。',
    parameters: {
      snapshotId: { type: 'string', description: '仅翻页时填上一次返回的快照编号；省略则重新抓取界面' },
      offset: { type: 'integer', description: '从第几个节点开始，默认0' },
      limit: { type: 'integer', description: '本页节点上限，默认60，最大100' },
    },
    output: toolOutput,
    async execute(args = {}, exec) {
      try {
        const offset = Number.isSafeInteger(args.offset) && args.offset >= 0 ? args.offset : 0
        const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 60
        const snapshotId = typeof args.snapshotId === 'string' ? args.snapshotId : ''
        if (offset > 0 && !snapshotId) return failure(new Error('翻页需要上一页的 snapshotId'))
        const result = await controller.execute('observe', { snapshotId }, sessionOf(exec))
        if (!result.ok) return failure(result.error || '观察失败')
        return success(formatNodes(result, offset, limit))
      } catch (error) {
        return failure(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_tap',
    description: '点击当前设备界面。优先用 text 按可见文本模糊匹配并点击其中心；也可直接给物理像素坐标 x/y。危险动作（删除/支付/转账/卸载/清空/退出登录）必须先向用户确认。',
    parameters: {
      text: { type: 'string', description: '目标文本（模糊匹配，优先可点击节点）' },
      x: { type: 'integer', description: '物理像素 x（与 text 二选一）' },
      y: { type: 'integer', description: '物理像素 y（与 text 二选一）' },
    },
    output: toolOutput,
    async execute(args = {}, exec) {
      try {
        const result = await controller.execute('tap', {
          text: typeof args.text === 'string' ? args.text : undefined,
          x: Number.isInteger(args.x) ? args.x : undefined,
          y: Number.isInteger(args.y) ? args.y : undefined,
        }, sessionOf(exec))
        if (!result.ok) return failure(result.error || '点击失败')
        const hit = result.hit ? `（命中“${result.hit}” @ ${result.x},${result.y}）` : ''
        return success(`已点击${hit}\n${String(result.output || '').trim()}`)
      } catch (error) {
        return failure(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_swipe',
    description: '在当前设备界面滑动。可用 direction（up/down/left/right），或显式起止物理像素坐标 x1/y1/x2/y2。',
    parameters: {
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: '滑动方向' },
      x1: { type: 'integer', description: '起点 x（显式坐标时必填）' },
      y1: { type: 'integer', description: '起点 y（显式坐标时必填）' },
      x2: { type: 'integer', description: '终点 x（显式坐标时必填）' },
      y2: { type: 'integer', description: '终点 y（显式坐标时必填）' },
    },
    output: toolOutput,
    async execute(args = {}, exec) {
      try {
        const result = await controller.execute('swipe', {
          direction: typeof args.direction === 'string' ? args.direction : undefined,
          x1: Number.isInteger(args.x1) ? args.x1 : undefined,
          y1: Number.isInteger(args.y1) ? args.y1 : undefined,
          x2: Number.isInteger(args.x2) ? args.x2 : undefined,
          y2: Number.isInteger(args.y2) ? args.y2 : undefined,
        }, sessionOf(exec))
        if (!result.ok) return failure(result.error || '滑动失败')
        return success('已滑动\n' + String(result.output || '').trim())
      } catch (error) {
        return failure(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_key',
    description: '在当前设备界面发送系统按键：Back（返回）、Home（回桌面）、Power（电源键）。',
    parameters: {
      name: { type: 'string', required: true, enum: ['Back', 'Home', 'Power'], description: '按键名' },
    },
    output: toolOutput,
    async execute(args, exec) {
      try {
        const result = await controller.execute('key', { name: args.name }, sessionOf(exec))
        if (!result.ok) return failure(result.error || '按键失败')
        return success(`已发送按键 ${args.name}\n${String(result.output || '').trim()}`)
      } catch (error) {
        return failure(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_input',
    description: '向当前获得焦点的输入框输入文本（先 device_tap 聚焦输入框）。不支持引号、分号、竖线、美元符号等组合字符。',
    parameters: {
      text: { type: 'string', required: true, description: '要输入的文本' },
    },
    output: toolOutput,
    async execute(args, exec) {
      try {
        const result = await controller.execute('input', { text: args.text }, sessionOf(exec))
        if (!result.ok) return failure(result.error || '输入失败')
        return success(`已输入文本\n${String(result.output || '').trim()}`)
      } catch (error) {
        return failure(error)
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_launch',
    description: '在当前设备上打开/拉起一个应用：bundle 可填应用显示名（如“高德地图”）或包名，会自动匹配已安装应用并读取主 Ability；ability 可选。不知道包名时直接填显示名，不要猜包名，也不需要先在桌面上找图标。',
    parameters: {
      bundle: { type: 'string', required: true, description: '应用包名（bundleName）或应用显示名（如“高德地图”）' },
      ability: { type: 'string', description: '可选 abilityName；省略时自动读取应用主 Ability' },
    },
    output: toolOutput,
    async execute(args, exec) {
      try {
        const result = await controller.execute('launch', {
          bundle: args.bundle,
          ability: typeof args.ability === 'string' ? args.ability : undefined,
        }, sessionOf(exec))
        if (!result.ok) return failure(result.error || '拉起应用失败')
        const target = result.appName ? `${result.appName}（${result.bundle}）` : (result.bundle || args.bundle)
        return success(`已拉起应用 ${target}\n${String(result.output || '').trim()}`)
      } catch (error) {
        return failure(error)
      }
    },
  }))
}

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const controller = new DeviceControl()
  registerRoutes(ctx, controller)
  registerTools(ctx, controller)
  controller.startAutoReconnect()
  console.log('[dsh-ohos] device-control: registered 6 tools')
}
