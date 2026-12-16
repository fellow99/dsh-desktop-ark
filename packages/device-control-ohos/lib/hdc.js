/**
 * HDC 无线调试线协议（纯 JS）：帧头 + PayloadProtect + SessionHandShake。
 *
 * 与 `dshm-ref/hostcore/app/dshm-device-control.cjs` 的认证流程一致：
 *   AUTH_NONE → AUTH_PUBLICKEY → AUTH_SIGNATURE（RSA-PSS/SHA-512）→ AUTH_OK。
 * 私钥只落应用沙箱，不写日志、不返回网页。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const HANDSHAKE_CMD = 1
const AUTH_NONE = 0
const AUTH_SIGNATURE = 2
const AUTH_PUBLICKEY = 3
const AUTH_OK = 4
const AUTH_FAIL = 5
const FRAME_HEADER_SIZE = 11
const VERSION = 'Ver: 3.0.0b'
export const DEFAULT_AUTH_TIMEOUT_MS = 30000

/** @param {number} value */
function varint(value) {
  const out = []
  let v = value >>> 0
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  out.push(v)
  return Buffer.from(out)
}

/** @param {number} field @param {number} wireType */
function pbKey(field, wireType) {
  return varint(((field << 3) | wireType) >>> 0)
}

/** @param {number} field @param {number} value */
function pbVarint(field, value) {
  return Buffer.concat([pbKey(field, 0), varint(value)])
}

/** @param {number} field @param {Buffer|string} buffer */
function pbBytes(field, buffer) {
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')
  return Buffer.concat([pbKey(field, 2), varint(body.length), body])
}

/**
 * @param {{ banner?: string, authType: number, sessionId: number, connectKey?: string, buf?: Buffer, version?: string }} fields
 */
function encodeHandshake(fields) {
  const parts = []
  if (fields.banner) parts.push(pbBytes(1, fields.banner))
  parts.push(pbVarint(2, fields.authType))
  parts.push(pbVarint(3, fields.sessionId >>> 0))
  if (fields.connectKey) parts.push(pbBytes(4, fields.connectKey))
  if (fields.buf && fields.buf.length > 0) parts.push(pbBytes(5, fields.buf))
  if (fields.version) parts.push(pbBytes(6, fields.version))
  return Buffer.concat(parts)
}

/** @param {number} channelId @param {number} commandFlag */
function encodeProtect(channelId, commandFlag) {
  return Buffer.concat([
    pbVarint(1, channelId),
    pbVarint(2, commandFlag),
    pbVarint(3, 0),
    pbVarint(4, 9),
  ])
}

/** @param {number} channelId @param {number} commandFlag @param {Buffer} payload */
function makeFrame(channelId, commandFlag, payload) {
  const protect = encodeProtect(channelId, commandFlag)
  const head = Buffer.alloc(FRAME_HEADER_SIZE)
  head.write('HW', 0, 'latin1')
  head[2] = 0
  head[3] = 0
  head[4] = 1
  head.writeUInt16BE(protect.length, 5)
  head.writeUInt32BE(payload.length, 7)
  return Buffer.concat([head, protect, payload])
}

/** @param {string} tagText @param {string} value */
function tlv(tagText, value) {
  const tag = String(tagText).padEnd(16, ' ').slice(0, 16)
  const len = String(String(value).length).padEnd(16, ' ').slice(0, 16)
  return Buffer.from(tag + len + value, 'utf8')
}

/** @param {Buffer} buffer @param {number} offset */
function readVarint(buffer, offset) {
  let result = 0
  let shift = 0
  while (offset < buffer.length) {
    const byte = buffer[offset++]
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [result >>> 0, offset]
    shift += 7
    if (shift > 35) return [null, offset]
  }
  return [null, offset]
}

/** @param {Buffer} buffer */
function decodeHandshake(buffer) {
  const out = { banner: '', authType: 0, sessionId: 0, connectKey: '', buf: Buffer.alloc(0), version: '' }
  let offset = 0
  while (offset < buffer.length) {
    let key
    ;[key, offset] = readVarint(buffer, offset)
    if (key === null) break
    const field = key >>> 3
    const wireType = key & 7
    if (wireType === 0) {
      let value
      ;[value, offset] = readVarint(buffer, offset)
      if (field === 2) out.authType = value
      else if (field === 3) out.sessionId = value
    } else if (wireType === 2) {
      let length
      ;[length, offset] = readVarint(buffer, offset)
      if (length === null || offset + length > buffer.length) break
      const value = buffer.subarray(offset, offset + length)
      offset += length
      if (field === 1) out.banner = value.toString('utf8')
      else if (field === 4) out.connectKey = value.toString('utf8')
      else if (field === 5) out.buf = Buffer.from(value)
      else if (field === 6) out.version = value.toString('utf8')
    } else {
      break
    }
  }
  return out
}

/** @param {Buffer} buffer */
function decodeProtect(buffer) {
  const out = { channelId: 0, commandFlag: 0, checkSum: 0, vCode: 0 }
  let offset = 0
  while (offset < buffer.length) {
    let key
    ;[key, offset] = readVarint(buffer, offset)
    if (key === null) break
    const field = key >>> 3
    const wireType = key & 7
    if (wireType === 0) {
      let value
      ;[value, offset] = readVarint(buffer, offset)
      if (field === 1) out.channelId = value
      else if (field === 2) out.commandFlag = value
      else if (field === 3) out.checkSum = value
      else if (field === 4) out.vCode = value
    } else {
      break
    }
  }
  return out
}

/** @param {string} keyDir */
export function ensureKeyPair(keyDir) {
  const privatePath = path.join(keyDir, 'private.pem')
  const publicPath = path.join(keyDir, 'public.pem')
  try {
    const publicKey = fs.readFileSync(publicPath, 'utf8')
    const privateKey = fs.readFileSync(privatePath, 'utf8')
    if (publicKey.includes('BEGIN PUBLIC KEY') && privateKey.includes('BEGIN PRIVATE KEY')) {
      return { publicKey, privateKey }
    }
  } catch (error) {
    // 首次运行或文件不完整（如进程被杀）时重新生成；原因见下方 generateKeyPairSync。
    void error
  }
  const pair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(keyDir, 0o700)
  } catch (error) {
    // 个别挂载点不支持 chmod；权限仍受应用沙箱约束。
    void error
  }
  fs.writeFileSync(privatePath, pair.privateKey, { mode: 0o600 })
  fs.writeFileSync(publicPath, pair.publicKey, { mode: 0o644 })
  try {
    fs.chmodSync(privatePath, 0o600)
  } catch (error) {
    // 个别挂载点不支持 chmod；文件权限由应用沙箱兜底。
    void error
  }
  return pair
}

/** @param {string} privateKey @param {Buffer} token */
function signToken(privateKey, token) {
  // daemon 用 RSA_PKCS1_PSS_PADDING + SHA512 + SALTLEN_DIGEST 校验。
  return crypto.sign('sha512', token, {
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
    saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
  }).toString('base64')
}

/** @param {Buffer} buffer */
export function parseTlvMap(buffer) {
  const text = buffer.toString('latin1')
  const map = new Map()
  let offset = 0
  while (offset + 32 <= text.length) {
    const tag = text.slice(offset, offset + 16).trim()
    const len = Number.parseInt(text.slice(offset + 16, offset + 32).trim(), 10)
    offset += 32
    if (!Number.isFinite(len) || len < 0 || offset + len > text.length) break
    map.set(tag, Buffer.from(text.slice(offset, offset + len), 'latin1'))
    offset += len
  }
  return map
}

/**
 * 对一个候选端口做最小 HDC 握手探测：只发 AUTH_NONE 握手帧，看回帧头是否为 “HW”。
 * 不涉及认证、不写密钥、不发命令。
 * @param {number} port
 * @param {{ host?: string, timeoutMs?: number }} [options]
 */
export function probeHdcPort(port, options) {
  const opts = options || {}
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 900
  const host = opts.host || '127.0.0.1'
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
    const sessionId = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff
    timer = setTimeout(() => finish(false), timeoutMs)
    try {
      socket = net.connect({ host, port }, () => {
        const handshake = encodeHandshake({
          banner: 'OHOS HDC',
          authType: AUTH_NONE,
          sessionId,
          connectKey: `dsh-discover:${port}`,
          buf: tlv('authtype', '1'),
          version: VERSION,
        })
        try {
          socket.write(makeFrame(1, HANDSHAKE_CMD, handshake))
        } catch (error) {
          // 写入失败说明连接已不可用。
          void error
          finish(false)
        }
      })
      socket.on('data', (chunk) => finish(chunk.length >= 2 && chunk.subarray(0, 2).toString('latin1') === 'HW'))
      socket.on('error', () => finish(false))
      socket.on('close', () => finish(false))
    } catch (error) {
      void error
      finish(false)
    }
  })
}

/**
 * 连接并完成认证；成功返回可继续 exec 的 connection。
 * AUTH_OK 只有 daemonauthstatus=SUCCESS 才算最终成功；DAEMON_UNAUTH 是等待用户确认的中间通知。
 * @param {number} port
 * @param {{ keyDir: string, host?: string, timeoutMs?: number }} options
 */
export function connectAndAuth(port, options) {
  const opts = options || {}
  const keyDir = opts.keyDir
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_AUTH_TIMEOUT_MS
  const keyPair = ensureKeyPair(keyDir)
  const hostname = os.hostname() || 'dsh-ohos'
  const sessionId = crypto.randomBytes(4).readUInt32BE(0) & 0x7fffffff
  const channelId = 1

  return new Promise((resolve) => {
    let settled = false
    let authed = false
    let closed = false
    let stage = 'connect'
    let buffer = Buffer.alloc(0)
    let frameHandler = null
    let socket = null
    let timer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      closed = true
      if (timer !== null) clearTimeout(timer)
      try {
        if (socket) socket.destroy()
      } catch (error) {
        // socket 可能已关闭；忽略销毁失败。
        void error
      }
      resolve(result)
    }
    const connection = {
      /** @param {Buffer|string} command @param {number} [execTimeoutMs] */
      exec(command, execTimeoutMs) {
        return new Promise((execResolve) => {
          if (closed || socket === null) {
            execResolve({ ok: false, error: '会话已关闭' })
            return
          }
          const cmdChannel = 2
          let output = ''
          let done = false
          const execTimer = setTimeout(() => {
            if (done) return
            done = true
            frameHandler = null
            execResolve({ ok: false, error: '命令执行超时', output })
          }, Number.isFinite(execTimeoutMs) ? execTimeoutMs : DEFAULT_AUTH_TIMEOUT_MS)
          frameHandler = (protect, payload) => {
            if (protect.channelId !== cmdChannel) return
            if (protect.commandFlag === 10) {
              output += payload.toString('utf8')
            } else if (protect.commandFlag === 2) {
              if (done) return
              done = true
              clearTimeout(execTimer)
              frameHandler = null
              execResolve({ ok: true, output })
            }
          }
          const data = Buffer.isBuffer(command) ? command : Buffer.from(String(command), 'utf8')
          socket.write(makeFrame(cmdChannel, 1001, data))
        })
      },
      close() {
        if (closed) {
          try {
            if (socket) socket.destroy()
          } catch (error) {
            // socket 已销毁；忽略二次关闭失败。
            void error
          }
          return
        }
        closed = true
        settled = true
        if (timer !== null) clearTimeout(timer)
        try {
          if (socket) socket.destroy()
        } catch (error) {
          // socket 可能已关闭；忽略销毁失败。
          void error
        }
      },
    }

    socket = net.connect({ host: opts.host || '127.0.0.1', port }, () => {
      stage = 'handshake'
      const handshake = encodeHandshake({
        banner: 'OHOS HDC',
        authType: AUTH_NONE,
        sessionId,
        connectKey: `dsh-ohos:${port}`,
        buf: tlv('authtype', '1'),
        version: VERSION,
      })
      socket.write(makeFrame(channelId, HANDSHAKE_CMD, handshake))
    })
    timer = setTimeout(() => {
      finish({ ok: false, stage, error: '认证超时：请确认已在手机上允许调试' })
    }, timeoutMs)

    const sendHandshake = (authType, payload) => {
      const handshake = encodeHandshake({
        banner: 'OHOS HDC',
        authType,
        sessionId,
        connectKey: `dsh-ohos:${port}`,
        buf: payload,
        version: VERSION,
      })
      socket.write(makeFrame(channelId, HANDSHAKE_CMD, handshake))
    }

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= FRAME_HEADER_SIZE) {
        if (buffer.subarray(0, 2).toString('latin1') !== 'HW') {
          finish({ ok: false, stage, error: 'hdc 帧头不匹配' })
          return
        }
        const headSize = buffer.readUInt16BE(5)
        const dataSize = buffer.readUInt32BE(7)
        const total = FRAME_HEADER_SIZE + headSize + dataSize
        if (buffer.length < total) return
        const protect = decodeProtect(buffer.subarray(FRAME_HEADER_SIZE, FRAME_HEADER_SIZE + headSize))
        const payload = buffer.subarray(FRAME_HEADER_SIZE + headSize, total)
        buffer = buffer.subarray(total)
        if (authed) {
          if (frameHandler) frameHandler(protect, payload)
          continue
        }
        // 认证阶段只看握手命令；通道关闭/状态帧一律忽略。
        if (protect.commandFlag !== HANDSHAKE_CMD) continue
        const handshake = decodeHandshake(payload)
        if (handshake.authType === AUTH_PUBLICKEY) {
          stage = 'publickey'
          const body = Buffer.concat([
            Buffer.from(hostname, 'utf8'),
            Buffer.from('\f', 'utf8'),
            Buffer.from(keyPair.publicKey, 'utf8'),
          ])
          sendHandshake(AUTH_PUBLICKEY, body)
        } else if (handshake.authType === AUTH_SIGNATURE) {
          stage = 'signature'
          const signature = signToken(keyPair.privateKey, handshake.buf)
          sendHandshake(AUTH_SIGNATURE, Buffer.from(signature, 'utf8'))
        } else if (handshake.authType === AUTH_OK) {
          const status = parseTlvMap(handshake.buf).get('daemonauthstatus')
          const statusText = status ? status.toString('utf8') : ''
          if (statusText === 'SUCCESS') {
            authed = true
            stage = 'ok'
            if (timer !== null) clearTimeout(timer)
            timer = null
            if (settled) return
            settled = true
            resolve({ ok: true, stage: 'ok', connection })
          } else {
            // DAEMON_UNAUTH：等待用户点“允许”，继续等 SIGNATURE。
            stage = 'waiting-user'
          }
        } else if (handshake.authType === AUTH_FAIL) {
          const message = handshake.buf.toString('utf8').trim()
          finish({ ok: false, stage: 'auth', error: message || '设备未授权' })
          return
        }
      }
    })
    socket.on('error', (error) => {
      finish({ ok: false, stage, error: `连接失败：${error.code || error.message}` })
    })
    socket.on('close', () => {
      if (authed) {
        closed = true
        return
      }
      finish({ ok: false, stage, error: '连接被对端关闭（未完成认证）' })
    })
  })
}

/** @param {number} port @param {{ keyDir: string, timeoutMs?: number }} options */
export async function authenticate(port, options) {
  const result = await connectAndAuth(port, options)
  if (result.ok) {
    result.connection.close()
    return { ok: true, stage: 'ok' }
  }
  return result
}

/** @param {number} port @param {string} command @param {{ keyDir: string, timeoutMs?: number, commandTimeoutMs?: number }} options */
export async function runShell(port, command, options) {
  const result = await connectAndAuth(port, options)
  if (!result.ok) return result
  try {
    return await result.connection.exec(command, options.commandTimeoutMs)
  } finally {
    result.connection.close()
  }
}
