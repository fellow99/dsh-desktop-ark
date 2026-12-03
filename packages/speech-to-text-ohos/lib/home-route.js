/**
 * 沙箱数据搬迁路由（Host 面）：`POST /_ohos/speech/home-copy`
 *
 * 用途：换 bundleName 前后把 `files/dsh-home`（会话、记忆、工作区）搬出来再搬回去。
 * `dsh-home` 是 `drwx------`（app uid），`hdc shell` 读不到，只能由应用自己复制到
 * `files/home-backup`（644/755），shell 才拉得走。
 *
 * 入参：`{ mode: 'backup' | 'restore', from?: string, to?: string }`
 * 返回：宿主原样透传 `{ ok, files, bytes, from, to, error? }`
 *
 * @module @dsh-ohos/speech-to-text/home-route
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { invoke as invokeHost } from '@dsh-ohos/host-bridge'

/** 路由路径。 */
export const HOME_COPY_PATH = '/_ohos/speech/home-copy'

/**
 * 换包名迁移收尾：把随包导入留下的 `.credentials.yaml` 以 600 权限放回 dsh-home。
 *
 * 为什么不在 ArkTS 侧做：`@ohos.file.fs` 提供不了 chmod，而凭据插件
 * （`@deepseek-ai/dsh-credentials-local`）启动时要求该文件 owner-only，
 * 否则直接判 `startup failed: 1 required plugin did not activate`。
 * 本插件跑在载荷 Node 里，`node:fs.chmodSync` 可用（同一 uid，权限足够）。
 *
 * @returns {string} `restored` / `no-source` / `error:…`
 */
export function restoreCredentialsFromImport() {
  try {
    const home = process.env.DSH_HOME || join(process.env.HOME || '/', 'dsh-home')
    const source = join(home, '..', 'tmp', 'dsh-import', '.credentials.yaml')
    const target = join(home, '.credentials.yaml')
    if (!existsSync(source)) return 'no-source'
    mkdirSync(home, { recursive: true })
    copyFileSync(source, target)
    chmodSync(target, 0o600)
    // 凭据已经落到最终位置，解压出来的中间目录（含凭据副本）不留。
    rmSync(join(home, '..', 'tmp', 'dsh-import'), { recursive: true, force: true })
    return 'restored'
  } catch (error) {
    return 'error:' + String(error?.message ?? error)
  }
}

/** 复制 500MB 量级要几分钟，给足余量。 */
const HOME_COPY_TIMEOUT_MS = 600_000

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
 * 读取请求体里的 JSON。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 注册路由（需要 `webServer` / `connection`）。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function registerHomeCopyRoute(ctx) {
  const connection = ctx.connection
  const rejected = (req, res) => {
    const rejection = connection?.requestRejection?.(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: HOME_COPY_PATH,
        handler: async (req, res) => {
          if (rejected(req, res)) return
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'use POST' } })
            return
          }
          const body = await readJson(req)
          const mode = body.mode === 'restore' ? 'restore' : body.mode === 'import' ? 'import' : 'backup'
          const args = {
            ...(typeof body.from === 'string' ? { from: body.from } : {}),
            ...(typeof body.to === 'string' ? { to: body.to } : {})
          }
          try {
            const capability =
              mode === 'restore' ? 'speech.restoreHome' : mode === 'import' ? 'speech.importRawHome' : 'speech.backupHome'
            const reply = await invokeHost(capability, JSON.stringify(args), {
              timeoutMs: HOME_COPY_TIMEOUT_MS
            })
            const result = typeof reply === 'string' ? JSON.parse(reply) : reply
            sendJson(res, 200, result ?? { ok: false, error: 'empty-reply' })
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        }
      }),
    'speech-to-text-ohos: POST home-copy'
  )
}
