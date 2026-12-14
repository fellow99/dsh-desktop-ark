'use strict'
const fs = require('node:fs')
exports.name = 'capture-entry'
exports.apply = function apply(ctx) {
  const outPath = process.env.DSH_CAPTURE_ENTRY
  if (!outPath) return
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.on('webserver/entry-url', (_url, entries) => {
      for (const entry of entries) {
        if (entry.open && entry.url && entry.url.includes('token=')) {
          try { fs.writeFileSync(outPath, JSON.stringify({ url: entry.url })) } catch { /* 回落 */ }
        }
      }
    })
  })
}
