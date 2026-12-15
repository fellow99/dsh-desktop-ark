'use strict'
const fs = require('node:fs')
exports.name = 'capture-entry'
exports.apply = function apply(ctx) {
  const outPath = process.env.DSH_CAPTURE_ENTRY
  if (!outPath) return
  try {
    // 事件是 service-scoped（web-app 用 ctx.emit(ctx.webServer, 'webserver/entry-url', ...) 发出），
    // 订阅必须经 ctx.inject(['webServer']) 挂在 webServer 服务的 ctx 上；app 级 ctx.on 收不到。
    // emit 时机（announceReady，loader settled 后）可能晚于 host.js 的轮询窗口，故双写保险。
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.on('webserver/entry-url', (_url, entries) => {
        for (const entry of entries) {
          if (entry.open && entry.url && entry.url.includes('token=')) {
            try { fs.writeFileSync(outPath, JSON.stringify({ url: entry.url })) } catch { /* 回落 */ }
          }
        }
      })
    })
  } catch { /* 注册失败：host.js 轮询兜底 */ }
}
