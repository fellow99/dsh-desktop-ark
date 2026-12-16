/**
 * 结构化设备动作：observe / tap / swipe / key / input / launch。
 * 每个动作都只拼装固定前缀的 uitest/aa 命令，不暴露任意 shell。
 */
import crypto from 'node:crypto'
import { runShell } from './hdc.js'

const ALLOWED_KEYS = new Set(['Back', 'Home', 'Power'])
const OBSERVATION_TTL_MS = 30000
const OBSERVATION_LIMIT = 8

/** @param {string} bounds */
export function parseBounds(bounds) {
  const match = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(String(bounds || ''))
  if (match === null) return null
  const x1 = Number(match[1])
  const y1 = Number(match[2])
  const x2 = Number(match[3])
  const y2 = Number(match[4])
  return { x1, y1, x2, y2, cx: Math.floor((x1 + x2) / 2), cy: Math.floor((y1 + y2) / 2) }
}

/**
 * 从 `bm dump -n <bundle>` 输出中读取应用的主 Ability。
 * @param {string} text
 */
export function parseMainAbility(text) {
  const match = /"mainAbility"\s*:\s*"([^"]+)"/.exec(String(text || ''))
  if (match === null) return ''
  const value = match[1]
  return /^[A-Za-z][A-Za-z0-9_.]*$/.test(value) ? value : ''
}

/**
 * 解析 `bm dump -l -a` 的已安装应用标签列表。
 * @param {string} text
 */
export function parseAppLabels(text) {
  try {
    const list = JSON.parse(text)
    if (!Array.isArray(list)) return []
    return list
      .filter((item) => item !== null && typeof item === 'object'
        && typeof item.bundleName === 'string' && typeof item.label === 'string')
      .map((item) => ({ bundleName: item.bundleName, label: item.label.trim() }))
      .filter((item) => item.bundleName.length > 0 && item.label.length > 0)
  } catch {
    return []
  }
}

/**
 * 按包名或显示名查找已安装应用。
 * @param {Array<{ bundleName: string, label: string }>} apps
 * @param {string} query
 */
export function resolveInstalledApp(apps, query) {
  const wanted = String(query || '').trim()
  if (wanted.length === 0) return { error: 'bundle 为空' }
  const lower = wanted.toLowerCase()
  const exact = apps.find((app) => app.bundleName === wanted || app.label === wanted)
  if (exact !== undefined) return exact
  const fuzzy = apps.filter((app) => app.label.toLowerCase().includes(lower) || lower.includes(app.label.toLowerCase()))
  if (fuzzy.length === 1) return fuzzy[0]
  if (fuzzy.length > 1) {
    const names = fuzzy.slice(0, 5).map((app) => `${app.label}（${app.bundleName}）`).join('、')
    return { error: `多个应用匹配“${wanted}”：${names}。请提供更完整的应用名或包名` }
  }
  return { error: `未找到应用“${wanted}”。请直接传入应用显示名（例如“高德地图”）或已安装包名，不要猜测包名` }
}

/** @param {unknown} node @param {string} key */
export function findLayoutAttribute(node, key) {
  if (node === null || typeof node !== 'object') return ''
  const attributes = node.attributes && typeof node.attributes === 'object' ? node.attributes : {}
  if (typeof attributes[key] === 'string' && attributes[key].length > 0) return attributes[key]
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    const found = findLayoutAttribute(child, key)
    if (found.length > 0) return found
  }
  return ''
}

/** @param {unknown} node @param {Array<object>} out */
export function flattenLayout(node, out) {
  if (node === null || typeof node !== 'object') return out
  const attributes = node.attributes && typeof node.attributes === 'object' ? node.attributes : {}
  const text = typeof attributes.text === 'string' ? attributes.text : ''
  const label = [attributes.accessibilityText, attributes.description, attributes.contentDescription, attributes['content-desc']]
    .find((value) => typeof value === 'string' && value.length > 0) || ''
  if (text.length > 0 || attributes.type || attributes.accessibilityId || label) {
    out.push({
      text,
      label,
      type: typeof attributes.type === 'string' ? attributes.type : '',
      id: typeof attributes.accessibilityId === 'string' ? attributes.accessibilityId : '',
      bounds: typeof attributes.bounds === 'string' ? attributes.bounds : '',
      clickable: String(attributes.clickable).toLowerCase() === 'true',
    })
  }
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) flattenLayout(child, out)
  return out
}

/**
 * 读取当前界面布局树（可见节点）。
 * @param {number} port
 * @param {{ snapshotId?: string }} params
 * @param {{ keyDir: string, timeoutMs?: number, commandTimeoutMs?: number }} options
 * @param {Map<string, { port: number, capturedAt: number, result: object }>} observations
 */
export async function observe(port, params, options, observations) {
  const now = Date.now()
  for (const [id, entry] of observations) {
    if (now - entry.capturedAt > OBSERVATION_TTL_MS) observations.delete(id)
  }
  if (params.snapshotId) {
    const entry = observations.get(params.snapshotId)
    if (!entry || entry.port !== port) return { ok: false, error: '界面快照已过期，请重新读取第一页' }
    return entry.result
  }
  const snapshotId = crypto.randomBytes(16).toString('hex')
  const layoutPath = `/data/local/tmp/dsh_ohos_layout_${snapshotId}.json`
  const cat = await runShell(port,
    `uitest dumpLayout -p ${layoutPath} > /dev/null && toybox cat ${layoutPath}; toybox rm -f ${layoutPath}`, options)
  if (!cat.ok) return cat
  let root
  try {
    root = JSON.parse(cat.output)
  } catch (error) {
    return { ok: false, error: `布局 JSON 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  const nodes = flattenLayout(root, []).filter((node) => node.text.length > 0 || node.clickable || node.id.length > 0 || node.label.length > 0 || node.type.length > 0)
  const capturedAt = Date.now()
  const bundle = findLayoutAttribute(root, 'bundleName')
  const page = findLayoutAttribute(root, 'pagePath')
  const result = { ok: true, bundle, page, nodes, snapshotId, capturedAt }
  if (observations.size >= OBSERVATION_LIMIT) observations.delete(observations.keys().next().value)
  observations.set(snapshotId, { port, capturedAt, result })
  return result
}

/**
 * 点击：优先按坐标；否则按文本模糊匹配可点击节点的中心。
 * @param {number} port
 * @param {{ x?: number, y?: number, text?: string }} target
 * @param {{ keyDir: string, timeoutMs?: number, commandTimeoutMs?: number }} options
 * @param {Map<string, object>} observations
 */
export async function tap(port, target, options, observations) {
  if (Number.isInteger(target.x) && Number.isInteger(target.y)) {
    return runShell(port, `uitest uiInput click ${target.x} ${target.y}`, options)
  }
  const wanted = typeof target.text === 'string' ? target.text.trim() : ''
  if (wanted.length === 0) return { ok: false, error: '缺少 text 或坐标' }
  const observation = await observe(port, {}, options, observations)
  if (!observation.ok) return observation
  const matches = observation.nodes.filter((node) => node.text.includes(wanted))
  const hit = matches.find((node) => node.clickable) || matches[0]
  if (!hit) return { ok: false, error: `未找到文本：${wanted}` }
  const bounds = parseBounds(hit.bounds)
  if (bounds === null) return { ok: false, error: '目标节点没有坐标' }
  const result = await runShell(port, `uitest uiInput click ${bounds.cx} ${bounds.cy}`, options)
  return { ...result, hit: hit.text, x: bounds.cx, y: bounds.cy }
}

/**
 * 滑动：方向式（up/down/left/right）或显式起止坐标。
 * @param {number} port
 * @param {{ x1?: number, y1?: number, x2?: number, y2?: number, direction?: string }} params
 * @param {{ keyDir: string, timeoutMs?: number, commandTimeoutMs?: number }} options
 */
export async function swipe(port, params, options) {
  // 与 DSHM 参考实现一致：方向滑动使用默认屏幕尺寸的固定比例。
  const screenWidth = 1280
  const screenHeight = 2832
  let x1
  let y1
  let x2
  let y2
  if ([params.x1, params.y1, params.x2, params.y2].every((v) => Number.isInteger(v))) {
    ({ x1, y1, x2, y2 } = params)
  } else {
    const cx = Math.floor(screenWidth / 2)
    const cy = Math.floor(screenHeight / 2)
    const dx = Math.floor(screenWidth / 4)
    const dy = Math.floor(screenHeight / 5)
    const direction = String(params.direction || '').toLowerCase()
    if (direction === 'up') { x1 = cx; y1 = cy + dy; x2 = cx; y2 = cy - dy } else if (direction === 'down') { x1 = cx; y1 = cy - dy; x2 = cx; y2 = cy + dy } else if (direction === 'left') { x1 = cx + dx; y1 = cy; x2 = cx - dx; y2 = cy } else if (direction === 'right') { x1 = cx - dx; y1 = cy; x2 = cx + dx; y2 = cy } else return { ok: false, error: 'direction 必须是 up/down/left/right' }
  }
  return runShell(port, `uitest uiInput swipe ${x1} ${y1} ${x2} ${y2}`, options)
}

/** @param {number} port @param {string} name @param {object} options */
export async function key(port, name, options) {
  if (!ALLOWED_KEYS.has(name)) return { ok: false, error: 'key 只允许 Back/Home/Power' }
  return runShell(port, `uitest uiInput keyEvent ${name}`, options)
}

/** @param {number} port @param {string} text @param {object} options */
export async function inputText(port, text, options) {
  const value = String(text || '')
  if (value.length === 0) return { ok: false, error: '文本为空' }
  if (/['"`;&|$<>]/.test(value)) return { ok: false, error: '文本含不支持的字符' }
  return runShell(port, `uitest uiInput text '${value}'`, options)
}

/** @param {number} port @param {string} bundleName @param {string|undefined} abilityName @param {object} options */
export async function launch(port, bundleName, abilityName, options) {
  if (abilityName !== undefined && !/^[A-Za-z][A-Za-z0-9_.]*$/.test(String(abilityName))) {
    return { ok: false, error: 'abilityName 非法' }
  }
  const query = String(bundleName || '').trim()
  if (query.length === 0 || query.length > 128) return { ok: false, error: '应用名为空或过长' }
  const labels = await runShell(port, 'bm dump -l -a', options)
  if (!labels.ok) return labels
  const app = resolveInstalledApp(parseAppLabels(labels.output), query)
  if (app.error !== undefined) return { ok: false, error: app.error }
  if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(app.bundleName)) return { ok: false, error: 'bundleName 非法' }
  let ability = abilityName
  if (ability === undefined) {
    const dump = await runShell(port, `bm dump -n ${app.bundleName}`, options)
    if (!dump.ok) return dump
    ability = parseMainAbility(dump.output)
    if (ability === '') {
      return { ok: false, error: `无法确定应用 ${app.bundleName} 的默认入口，请显式提供 ability` }
    }
  }
  const result = await runShell(port, `aa start -b ${app.bundleName} -a ${ability}`, options)
  if (result.ok && /error:|failed to start ability/i.test(String(result.output || ''))) {
    return { ok: false, output: result.output, error: String(result.output).trim() }
  }
  return { ...result, bundle: app.bundleName, appName: app.label }
}
