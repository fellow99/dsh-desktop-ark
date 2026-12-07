/**
 * 目录权限探测路由（Host 面）：`POST /_ohos/speech/perm-probe`
 *
 * 存在理由：用户问「能不能靠改源码申请『文档/下载』目录权限，由系统赋权」。
 * 这个问题不能靠读 SDK 定义回答（定义说 user_grant/normal 可申请），必须看真机
 * 的三件事：① 申请时系统给不给弹窗、`authResults` 是多少；② 授权后 POSIX 路径
 * 是否真能 `readdir`；③ 授权后是否真能写。
 *
 * 本插件跑在载荷 Node 里（与 App 同 uid / 同应用沙箱域），所以这里的 `node:fs`
 * 结果就是 DSH 工具实际会看到的结果。
 *
 * 入参：`{}`（可选 `{ request: false }` 跳过申请，只做检查与探测）
 * 返回：`{ ok, perms: [...], checks: {before, after}, fs: [...], write: [...], candidates }`
 *
 * @module @dsh-ohos/speech-to-text/perm-route
 */

import { readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { invoke as invokeHost } from '@dsh-ohos/host-bridge'

/** 路由路径。 */
export const PERM_PROBE_PATH = '/_ohos/speech/perm-probe'

/** 关心的两项目录权限。 */
const DIR_PERMS = [
  'ohos.permission.READ_WRITE_DOCUMENTS_DIRECTORY',
  'ohos.permission.READ_WRITE_DOWNLOAD_DIRECTORY'
]

/** 真机上出现过的候选目录（路径形态因系统版本而异，全部试一遍）。 */
const CANDIDATES = [
  '/storage/Users/currentUser/Documents',
  '/storage/Users/currentUser/Download',
  '/storage/media/100/local/files/Docs/Documents',
  '/storage/media/100/local/files/Docs/Download',
  '/storage/media/100/local/files/Documents',
  '/storage/media/100/local/files/Download',
  '/mnt/data/external/100/Documents',
  '/storage/cloud/100/files/Documents'
]

/** 一项权限的检查结果（`perm.check`）。 */
async function checkPerm(name) {
  try {
    const reply = await invokeHost('perm.check', JSON.stringify({ name }), { timeoutMs: 10_000 })
    const parsed = typeof reply === 'string' ? JSON.parse(reply) : reply
    return parsed?.granted === true
  } catch (error) {
    return 'error:' + String(error?.message ?? error)
  }
}

/** 逐项检查。 */
async function checkAll() {
  const out = {}
  for (const name of DIR_PERMS) out[name] = await checkPerm(name)
  return out
}

/** 单个路径的 stat + readdir。 */
function probePath(path) {
  const row = { path }
  try {
    row.kind = statSync(path).isDirectory() ? 'dir' : 'file'
  } catch (error) {
    row.kind = 'ERR:' + (error?.code ?? error?.message ?? 'unknown')
  }
  try {
    row.entries = readdirSync(path).length
  } catch (error) {
    row.entries = 'ERR:' + (error?.code ?? error?.message ?? 'unknown')
  }
  return row
}

/** 往目录里写一个试探文件，成功即删除。 */
function probeWrite(path) {
  const target = path + '/.dsh-perm-probe-' + Date.now() + '.txt'
  try {
    writeFileSync(target, 'probe')
    const size = statSync(target).size
    unlinkSync(target)
    return { path, ok: true, size }
  } catch (error) {
    return { path, ok: false, error: (error?.code ?? '') + ' ' + (error?.message ?? '') }
  }
}

/**
 * 发送 JSON。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * 注册路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function registerPermProbeRoute(ctx) {
  const connection = ctx.connection
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: PERM_PROBE_PATH,
        handler: async (req, res) => {
          const rejection = connection?.requestRejection?.(req)
          if (rejection !== undefined) {
            res.statusCode = rejection
            res.end()
            return
          }
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'use POST' })
            return
          }
          const result = { ok: true, candidates: CANDIDATES }
          try {
            result.checks = { before: await checkAll() }
            let requestReply = null
            try {
              const reply = await invokeHost(
                'perm.request',
                JSON.stringify({ names: DIR_PERMS }),
                { timeoutMs: 120_000 }
              )
              requestReply = typeof reply === 'string' ? JSON.parse(reply) : reply
            } catch (error) {
              requestReply = { error: String(error?.message ?? error) }
            }
            result.request = requestReply
            result.checks.after = await checkAll()
            result.fs = CANDIDATES.map(probePath)
            result.write = CANDIDATES.filter((p) => {
              try {
                return statSync(p).isDirectory()
              } catch {
                return false
              }
            }).map(probeWrite)
          } catch (error) {
            result.ok = false
            result.error = String(error?.message ?? error)
          }
          sendJson(res, 200, result)
        }
      }),
    'speech-to-text-ohos: POST perm-probe'
  )
}
