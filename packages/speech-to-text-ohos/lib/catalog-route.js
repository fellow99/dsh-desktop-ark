/**
 * 识别服务清单（Host 面）：`GET /_ohos/speech/catalog`
 *
 * 为什么需要：输入框旁边的麦克风是 DSH 自带「语音输入」插件的入口，它把
 * `readiness.connected && provider.preparation.phase === 'ready'` 当作可用条件；
 * 一旦 profile 里记住的 `defaultProvider` 指向一个永远处于 `unprepared` 的服务
 * （例如需要下载模型的 sensevoice，在鸿蒙上跑不起来），点麦克风只会弹
 * 「语音识别尚未就绪」。这条路由把宿主侧的 `snapshot()` 原样吐出来，方便排查
 * 究竟是「选错了服务」还是「服务没注册」。
 *
 * @module @dsh-ohos/speech-to-text/catalog-route
 */

import { fixProfileProvider, profileDirCandidates, readProfilePatch } from './profile-patch.js'

/** 路由路径（GET 读、POST 可带 `{ providerId, language }` 直接改选择）。 */
export const CATALOG_PATH = '/_ohos/speech/catalog'

/**
 * 读取请求体 JSON（空体当 `null`）。
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<unknown>}
 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve(null)
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => resolve(null))
  })
}

/**
 * 注册路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @returns {void}
 */
export function registerCatalogRoute(ctx) {
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: CATALOG_PATH,
        handler: async (req, res) => {
          const send = (status, body) => {
            const payload = JSON.stringify(body)
            res.statusCode = status
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('content-length', String(Buffer.byteLength(payload)))
            res.end(payload)
          }
          const service = ctx.get('speechToText')
          if (service === undefined) {
            send(200, { ok: false, error: { code: 'no-service', message: 'speechToText is not available' } })
            return
          }
          const body = req.method === 'POST' ? await readJsonBody(req) : null
          // `{ action: 'profile-patch' }`：读 / 修 profile 的 `cordis.patch.yml`。
          // `{ action: 'fix-profile' }` 会尝试把它改回 `ohos-local` 并回显结果。
          if (body !== null && typeof body.action === 'string') {
            const found = readProfilePatch()
            if (found === null) {
              send(200, { ok: false, error: { code: 'no-profile-patch', message: 'cordis.patch.yml not found' }, candidates: profileDirCandidates() })
              return
            }
            if (body.action === 'fix-profile') {
              send(200, { ok: true, fix: fixProfileProvider(), file: found.file, before: found.text.slice(0, 4000) })
              return
            }
            send(200, { ok: true, dir: found.dir, file: found.file, text: found.text.slice(0, 8000) })
            return
          }
          if (req.method === 'POST') {
            const patch = {}
            if (body !== null && typeof body.providerId === 'string') patch.providerId = body.providerId
            if (body !== null && typeof body.language === 'string') patch.language = body.language
            try {
              await service.configure(patch)
            } catch (error) {
              send(200, { ok: false, error: { code: 'configure-failed', message: String(error?.message ?? error) } })
              return
            }
          } else if (req.method !== 'GET') {
            send(405, { ok: false, error: { code: 'method-not-allowed', message: 'use GET or POST' } })
            return
          }
          try {
            send(200, { ok: true, catalog: service.snapshot() })
          } catch (error) {
            send(200, { ok: false, error: { code: 'snapshot-failed', message: String(error?.message ?? error) } })
          }
        },
      }),
    'speech-to-text-ohos: GET/POST catalog',
  )
}
