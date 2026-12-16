/**
 * 设备操控状态所有者：设置持久化、HDC 认证、按会话授权和动作分发。
 * 每个插件实例持有一份状态，不依赖模块级单例。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { authenticate, DEFAULT_AUTH_TIMEOUT_MS } from './hdc.js'
import { discoverHdcPort } from './discover.js'
import { inputText, key, launch, observe, swipe, tap } from './actions.js'

const DEFAULT_COMMAND_TIMEOUT_MS = 30000
const AUTO_RECONNECT_TIMEOUT_MS = 10000

/** @param {unknown} value */
export function validPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535
}

/** @param {unknown} sessionId */
export function validSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256
}

export class DeviceControl {
  /**
   * @param {{ home?: string, authTimeoutMs?: number, commandTimeoutMs?: number }} [options]
   */
  constructor(options = {}) {
    const home = typeof options.home === 'string' && options.home.length > 0
      ? options.home
      : process.env.DSH_HOME || process.env.DSH_OHOS_HOME || process.env.HOME || os.homedir()
    const dataDir = path.join(home, 'device-control')
    this.keyDir = path.join(dataDir, 'hdc')
    this.portFile = path.join(dataDir, 'port')
    this.settingsFile = path.join(dataDir, 'settings.json')
    this.authTimeoutMs = Number.isFinite(options.authTimeoutMs) ? options.authTimeoutMs : DEFAULT_AUTH_TIMEOUT_MS
    this.commandTimeoutMs = Number.isFinite(options.commandTimeoutMs)
      ? options.commandTimeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS
    this.settings = this.#loadSettings()
    this.observations = new Map()
    this.consentSessions = new Set()
    this.authenticatedPort = 0
    this.reconnecting = false
    this.discovering = false
    this.authEpoch = 0
  }

  #loadSettings() {
    const fallback = { draftPort: 0, autoReconnect: false }
    try {
      const saved = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'))
      return {
        draftPort: Number.isInteger(saved.draftPort) && saved.draftPort >= 0 && saved.draftPort <= 65535
          ? saved.draftPort
          : 0,
        autoReconnect: saved.autoReconnect === true,
      }
    } catch (error) {
      // 首次运行（无文件）或文件损坏时回到默认设置；端口与密钥随后可由用户重新建立。
      void error
      return fallback
    }
  }

  #saveSettings() {
    fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true })
    const temp = `${this.settingsFile}.tmp`
    fs.writeFileSync(temp, JSON.stringify(this.settings), { mode: 0o600 })
    fs.renameSync(temp, this.settingsFile)
  }

  /** @param {number} port */
  #rememberPort(port) {
    try {
      fs.mkdirSync(path.dirname(this.portFile), { recursive: true })
      fs.writeFileSync(this.portFile, String(port), { mode: 0o600 })
    } catch (error) {
      console.warn('[dsh-ohos] device-control: 端口缓存写入失败:', error)
    }
  }

  savedPort() {
    try {
      const value = Number(fs.readFileSync(this.portFile, 'utf8').trim())
      return validPort(value) ? value : 0
    } catch (error) {
      // 未授权过端口时文件不存在（ENOENT），返回 0。
      void error
      return 0
    }
  }

  /** @param {string} [sessionId] */
  state(sessionId) {
    return {
      ok: true,
      ...this.settings,
      port: this.savedPort(),
      authenticated: this.authenticatedPort > 0,
      reconnecting: this.reconnecting,
      consent: validSessionId(sessionId) ? this.consentSessions.has(sessionId) : false,
    }
  }

  /**
   * 更新设置并持久化；保存失败时回滚内存状态。
   * @param {unknown} patch
   */
  updateSettings(patch) {
    if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('请求体必须是对象')
    }
    const body = patch
    const next = { ...this.settings }
    if (typeof body.autoReconnect === 'boolean') next.autoReconnect = body.autoReconnect
    if (Number.isInteger(body.draftPort) && body.draftPort >= 0 && body.draftPort <= 65535) {
      next.draftPort = body.draftPort
    }
    const prior = this.settings
    this.settings = next
    try {
      this.#saveSettings()
    } catch (error) {
      this.settings = prior
      throw new Error(`连接设置保存失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (prior.autoReconnect && !this.settings.autoReconnect) this.authEpoch += 1
    return this.state()
  }

  /** @param {number} port */
  #setAuthenticated(port) {
    this.consentSessions.clear()
    this.authenticatedPort = port
    this.#rememberPort(port)
    this.settings = { ...this.settings, draftPort: port }
    try {
      this.#saveSettings()
    } catch (error) {
      console.warn('[dsh-ohos] device-control: 认证成功后保存端口失败:', error)
    }
  }

  /**
   * 查找本机 HDC 调试端口；一次只允许一个扫描。
   */
  async discover() {
    if (this.discovering) {
      return { ok: false, stage: 31, error: '正在查找本机调试端口，请稍候。' }
    }
    this.discovering = true
    try {
      const result = await discoverHdcPort()
      if (result.ok && validPort(result.port)) {
        this.settings = { ...this.settings, draftPort: result.port }
        try {
          this.#saveSettings()
        } catch (error) {
          console.warn('[dsh-ohos] device-control: 保存发现的端口失败:', error)
        }
      }
      return result
    } finally {
      this.discovering = false
    }
  }

  /**
   * 完成系统无线调试授权；成功后会清空旧会话的“授权操作”。
   * @param {number} port
   */
  async authorize(port) {
    if (!validPort(port)) return { ok: false, stage: 'input', error: '端口范围必须是 1-65535' }
    this.authEpoch += 1
    const result = await authenticate(port, { keyDir: this.keyDir, timeoutMs: this.authTimeoutMs })
    if (result.ok) {
      this.#setAuthenticated(port)
      return { ok: true, stage: 'ok' }
    }
    return result
  }

  /**
   * 启动时按用户保存的设置尝试自动重连。
   */
  startAutoReconnect() {
    if (!this.settings.autoReconnect) return
    const saved = this.savedPort()
    const bootPort = saved > 0 ? saved : this.settings.draftPort
    if (!validPort(bootPort)) return
    this.reconnecting = true
    const revision = this.authEpoch
    void authenticate(bootPort, { keyDir: this.keyDir, timeoutMs: AUTO_RECONNECT_TIMEOUT_MS }).then((result) => {
      if (revision === this.authEpoch && this.settings.autoReconnect && result.ok) {
        this.#setAuthenticated(bootPort)
      }
    }).catch((error) => {
      console.warn('[dsh-ohos] device-control: 自动重连失败:', error)
    }).finally(() => {
      this.reconnecting = false
    })
  }

  /**
   * 按会话开启或关闭“授权操作”。必须先完成“授权连接”。
   * @param {string} sessionId
   * @param {boolean} enabled
   */
  setConsent(sessionId, enabled) {
    if (!validSessionId(sessionId)) return { ok: false, error: '缺少有效的会话标识' }
    if (enabled) {
      if (this.authenticatedPort === 0) return { ok: false, error: '请先完成「授权连接」' }
      this.consentSessions.add(sessionId)
    } else {
      this.consentSessions.delete(sessionId)
    }
    return { ok: true, consent: this.consentSessions.has(sessionId) }
  }

  /**
   * 工具执行前的授权检查；通过返回 null，否则返回可行动的错误文案。
   * @param {string} sessionId
   */
  denyReason(sessionId) {
    if (this.authenticatedPort === 0) return '请先在「设备连接」面板完成「授权连接」'
    if (!validSessionId(sessionId) || !this.consentSessions.has(sessionId)) {
      return '请在「设备连接」面板开启当前对话的「授权操作」'
    }
    return null
  }

  /**
   * 执行结构化动作；只有当前会话已授权且已连接时才允许。
   * @param {string} action
   * @param {Record<string, unknown>} params
   * @param {string} sessionId
   */
  async execute(action, params, sessionId) {
    const denied = this.denyReason(sessionId)
    if (denied !== null) return { ok: false, error: denied }
    const port = this.authenticatedPort
    const options = { keyDir: this.keyDir, timeoutMs: this.authTimeoutMs, commandTimeoutMs: this.commandTimeoutMs }
    let result
    switch (action) {
      case 'observe':
        result = await observe(port, { snapshotId: typeof params.snapshotId === 'string' ? params.snapshotId : '' }, options, this.observations)
        break
      case 'tap':
        result = await tap(port, params, options, this.observations)
        break
      case 'swipe':
        result = await swipe(port, params, options)
        break
      case 'key':
        result = await key(port, String(params.name ?? ''), options)
        break
      case 'input':
        result = await inputText(port, String(params.text ?? ''), options)
        break
      case 'launch':
        result = await launch(port, String(params.bundle ?? ''), typeof params.ability === 'string' ? params.ability : undefined, options)
        break
      default:
        result = { ok: false, error: 'unknown action' }
    }
    if (result.ok) this.#rememberPort(port)
    return result
  }
}
