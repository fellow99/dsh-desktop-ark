import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { authenticate, connectAndAuth, probeHdcPort, runShell } from '../lib/hdc.js'
import { parseListenPorts, scanAndIdentifyHdc } from '../lib/discover.js'
import { findLayoutAttribute, flattenLayout, inputText, key, launch, observe, parseAppLabels, parseBounds, parseMainAbility, resolveInstalledApp, swipe } from '../lib/actions.js'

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

function pbVarint(field, value) {
  return Buffer.concat([varint((field << 3) | 0), varint(value)])
}

function pbBytes(field, buffer) {
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')
  return Buffer.concat([varint((field << 3) | 2), varint(body.length), body])
}

function tlv(tag, value) {
  return Buffer.from(String(tag).padEnd(16, ' ').slice(0, 16) + String(String(value).length).padEnd(16, ' ').slice(0, 16) + value, 'utf8')
}

function encodeHandshake(fields) {
  const parts = []
  if (fields.authType !== undefined) parts.push(pbVarint(2, fields.authType))
  parts.push(pbVarint(3, fields.sessionId ?? 1))
  if (fields.buf) parts.push(pbBytes(5, fields.buf))
  return Buffer.concat(parts)
}

function readVarint(buffer, offset) {
  let result = 0
  let shift = 0
  while (offset < buffer.length) {
    const byte = buffer[offset++]
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [result >>> 0, offset]
    shift += 7
  }
  return [null, offset]
}

function decodeFields(buffer) {
  const out = {}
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
      out[field] = value
    } else if (wireType === 2) {
      let length
      ;[length, offset] = readVarint(buffer, offset)
      if (length === null || offset + length > buffer.length) break
      out[field] = buffer.subarray(offset, offset + length)
      offset += length
    } else {
      break
    }
  }
  return out
}

function makeFrame(channelId, commandFlag, payload) {
  const protect = Buffer.concat([pbVarint(1, channelId), pbVarint(2, commandFlag)])
  const head = Buffer.alloc(11)
  head.write('HW', 0, 'latin1')
  head[4] = 1
  head.writeUInt16BE(protect.length, 5)
  head.writeUInt32BE(payload.length, 7)
  return Buffer.concat([head, protect, payload])
}

/** Fake HDC daemon implementing just enough of the handshake and exec protocol. */
async function startFakeDaemon() {
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    let buffer = Buffer.alloc(0)
    let authed = false
    let publicKey = null
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 11) {
        const headSize = buffer.readUInt16BE(5)
        const dataSize = buffer.readUInt32BE(7)
        const total = 11 + headSize + dataSize
        if (buffer.length < total) return
        const protect = decodeFields(buffer.subarray(11, 11 + headSize))
        const payload = buffer.subarray(11 + headSize, total)
        buffer = buffer.subarray(total)
        if (!authed) {
          const handshake = decodeFields(payload)
          const authType = handshake[2]
          if (authType === 0) {
            socket.write(makeFrame(1, 1, encodeHandshake({ authType: 3 })))
          } else if (authType === 3) {
            const body = handshake[5].toString('utf8')
            const split = body.indexOf('\f')
            publicKey = split >= 0 ? body.slice(split + 1) : body
            socket.write(makeFrame(1, 1, encodeHandshake({ authType: 2, buf: Buffer.from('01234567890123456789') })))
          } else if (authType === 2) {
            const signature = handshake[5].toString('utf8')
            const valid = crypto.verify('sha512', Buffer.from('01234567890123456789'), {
              key: publicKey,
              padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
              saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
            }, Buffer.from(signature, 'base64'))
            if (!valid) {
              socket.write(makeFrame(1, 1, encodeHandshake({ authType: 5, buf: Buffer.from('bad signature') })))
              continue
            }
            authed = true
            socket.write(makeFrame(1, 1, encodeHandshake({ authType: 4, buf: tlv('daemonauthstatus', 'SUCCESS') })))
          }
        } else {
          const channelId = protect[1]
          const commandFlag = protect[2]
          if (commandFlag === 1001) {
            const command = payload.toString('utf8')
            socket.write(makeFrame(channelId, 10, Buffer.from(`ran:${command}`)))
            socket.write(makeFrame(channelId, 2, Buffer.alloc(0)))
          }
        }
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(resolve)
    }),
  }
}

test('HDC handshake authenticates and executes a command', async (t) => {
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hdc-key-'))
  const daemon = await startFakeDaemon()
  t.after(async () => {
    await daemon.close()
    fs.rmSync(keyDir, { recursive: true, force: true })
  })

  const auth = await authenticate(daemon.port, { keyDir, timeoutMs: 5000 })
  assert.equal(auth.ok, true)

  const result = await runShell(daemon.port, 'uitest uiInput keyEvent Back', { keyDir, timeoutMs: 5000, commandTimeoutMs: 5000 })
  assert.equal(result.ok, true)
  assert.equal(result.output, 'ran:uitest uiInput keyEvent Back')
})

test('HDC connection timeout fails cleanly', async () => {
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hdc-key-'))
  const sockets = new Set()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const result = await connectAndAuth(port, { keyDir, timeoutMs: 80 })
  assert.equal(result.ok, false)
  assert.match(result.error, /认证超时/)
  for (const socket of sockets) socket.destroy()
  await new Promise((resolve) => server.close(() => resolve()))
  fs.rmSync(keyDir, { recursive: true, force: true })
})

test('HDC probe identifies a daemon and port parser reads LISTEN rows', async (t) => {
  const daemon = await startFakeDaemon()
  t.after(() => daemon.close())
  assert.equal(await probeHdcPort(daemon.port, { timeoutMs: 1500 }), true)
  const scan = await scanAndIdentifyHdc({
    host: '127.0.0.1',
    minPort: daemon.port,
    maxPort: daemon.port,
    concurrency: 1,
    connectTimeoutMs: 300,
    probeTimeoutMs: 1500,
    budgetMs: 3000,
  })
  assert.equal(scan.port, daemon.port)

  const table = [
    'Proto Recv-Q Send-Q Local Address Foreign Address State',
    'tcp 0 0 0.0.0.0:41497 0.0.0.0:* LISTEN',
    'tcp 0 0 127.0.0.1:3120 0.0.0.0:* LISTEN',
    'tcp6 0 0 [::]:8710 [::]:* LISTEN',
    'tcp 0 0 127.0.0.1:3120 127.0.0.1:50000 ESTABLISHED',
  ].join('\n')
  assert.deepEqual(parseListenPorts(table), [41497, 3120, 8710])
})

test('layout parsing and action input validation', async () => {
  assert.deepEqual(parseBounds('[10,20][30,40]'), { x1: 10, y1: 20, x2: 30, y2: 40, cx: 20, cy: 30 })
  assert.equal(parseBounds('bad'), null)
  assert.equal(parseMainAbility('{"mainAbility": "EntryAbility"}'), 'EntryAbility')
  assert.equal(parseMainAbility('{"mainAbility": "bad ability!"}'), '')
  assert.equal(parseMainAbility('{}'), '')
  const apps = parseAppLabels('[{"bundleName":"com.amap.hmapp","label":"高德地图"},{"bundleName":"com.example.other","label":"高德地图专业版"}]')
  assert.equal(apps.length, 2)
  assert.deepEqual(resolveInstalledApp(apps, '高德地图'), { bundleName: 'com.amap.hmapp', label: '高德地图' })
  assert.match(resolveInstalledApp(apps, '高德').error, /多个应用匹配/)
  assert.match(resolveInstalledApp(apps, 'com.missing.app').error, /未找到应用/)

  const root = {
    attributes: { bundleName: 'com.example', pagePath: 'pages/Index' },
    children: [{
      attributes: { text: '设置', type: 'Button', bounds: '[0,0][100,50]', clickable: 'true' },
      children: [],
    }],
  }
  assert.equal(findLayoutAttribute(root, 'bundleName'), 'com.example')
  const nodes = flattenLayout(root, [])
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0].text, '设置')
  assert.equal(nodes[0].clickable, true)

  const options = { keyDir: '/tmp/not-used', timeoutMs: 10 }
  assert.equal((await key(8710, 'Menu', options)).ok, false)
  assert.equal((await inputText(8710, "a'b", options)).ok, false)
  assert.equal((await launch(8710, 'bad bundle!', undefined, options)).ok, false)
  assert.equal((await swipe(8710, { direction: 'diagonal' }, options)).ok, false)

  const observations = new Map()
  observations.set('old', { port: 1, capturedAt: 0, result: { ok: true, nodes: [] } })
  const stale = await observe(8710, { snapshotId: 'old' }, options, observations)
  assert.equal(stale.ok, false)
  assert.match(stale.error, /过期/)
})
