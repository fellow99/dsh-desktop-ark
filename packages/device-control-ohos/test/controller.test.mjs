import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DeviceControl, validPort, validSessionId } from '../lib/controller.js'

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-device-control-'))
}

test('validPort and validSessionId validate boundaries', () => {
  assert.equal(validPort(1), true)
  assert.equal(validPort(65535), true)
  assert.equal(validPort(0), false)
  assert.equal(validPort(65536), false)
  assert.equal(validPort(1.5), false)
  assert.equal(validSessionId('abc'), true)
  assert.equal(validSessionId(''), false)
  assert.equal(validSessionId('x'.repeat(257)), false)
})

test('settings persist and invalid updates do not corrupt state', () => {
  const home = tempHome()
  const control = new DeviceControl({ home })
  assert.equal(control.state().draftPort, 0)
  assert.equal(control.state().autoReconnect, false)

  const updated = control.updateSettings({ draftPort: 8710, autoReconnect: true })
  assert.equal(updated.draftPort, 8710)
  assert.equal(updated.autoReconnect, true)

  const reloaded = new DeviceControl({ home })
  assert.equal(reloaded.state().draftPort, 8710)
  assert.equal(reloaded.state().autoReconnect, true)

  assert.throws(() => reloaded.updateSettings('bad'), /请求体必须是对象/)
  assert.throws(() => reloaded.updateSettings(null), /请求体必须是对象/)
})

test('consent is required and scoped to the calling session', async () => {
  const control = new DeviceControl({ home: tempHome() })
  const denied = control.setConsent('session-a', true)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /授权连接/)

  control.authenticatedPort = 8710
  const enabled = control.setConsent('session-a', true)
  assert.equal(enabled.ok, true)
  assert.equal(control.state('session-a').consent, true)
  assert.equal(control.state('session-b').consent, false)
  assert.equal(control.denyReason('session-a'), null)
  assert.match(control.denyReason('session-b'), /授权操作/)
  assert.match(control.denyReason(''), /授权操作/)

  const other = await control.execute('key', { name: 'Back' }, 'session-b')
  assert.equal(other.ok, false)
  assert.match(other.error, /授权操作/)
  const own = await control.execute('unknown', {}, 'session-a')
  assert.equal(own.ok, false)
  assert.equal(own.error, 'unknown action')

  assert.equal(control.setConsent('session-a', false).consent, false)
  assert.match(control.denyReason('session-a'), /授权操作/)
})

test('authorize rejects invalid ports without touching the network', async () => {
  const control = new DeviceControl({ home: tempHome() })
  const result = await control.authorize(70000)
  assert.equal(result.ok, false)
  assert.equal(result.stage, 'input')
})
