/**
 * 把 speech-to-text 的 `defaultProvider` 在**用户 profile 的 patch 文件**里改回
 * `ohos-local`（`profiles/ohos/cordis.patch.yml`）。
 *
 * 为什么必须在文件层改：选择项存在 profile 的用户 patch 里，而 settings 服务的
 * `configure()` 会校验「写完之后的有效配置必须等于我写入的值」，只要还有更高优先级的
 * patch 层（上游 `dsh-experimental-voice-input-bundle` 的
 * `defaultProvider: sensevoice-local`）压着，就会抛
 * `Configuration for "speech-to-text" is overridden by a home patch or command-line overlay`
 * ——2026-12-01 真机实证：`configure()` 有时返回成功，但 `snapshot().selection` 依旧是
 * `sensevoice-local`，重启也不变，因为写进去的那份 patch 并不在最上层。
 *
 * `sensevoice-local` 在鸿蒙上永远是 `failed`（要 `sherpa-onnx-node` 原生 .node），
 * 所以本仓库的 bundle 只会用系统离线识别；发现选择被压成别的 provider 就直接改回来。
 *
 * @module @dsh-ohos/speech-to-text/profile-patch
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 目标 provider（见 `index.js` 的 `PROVIDER_ID`）。 */
export const TARGET_PROVIDER = 'ohos-local'

/** 在鸿蒙上不可能 ready 的 provider，出现就视为需要纠正。 */
const BROKEN_PROVIDERS = ['sensevoice-local']

/**
 * 猜 profile 目录：`<payload>/dsh/profiles/ohos`。
 *
 * 宿主没有给我们 profile 路径的环境变量，但 `DSH_PNPM_ENGINE` 指向
 * `<payload>/dsh/node_modules/dsh-market-pnpm/bin/pnpm.cjs`，从它往上退四级即可；
 * 退不出来时再扫 `<files>/payload/<sha12>/dsh/profiles/ohos` 里最新的那个。
 *
 * @returns {string[]} 候选目录（按可信度排序）
 */
export function profileDirCandidates() {
  const out = []
  const engine = process.env.DSH_PNPM_ENGINE ?? ''
  const marker = '/node_modules/'
  const index = engine.indexOf(marker)
  if (index > 0) {
    out.push(join(engine.slice(0, index), 'profiles', 'ohos'))
  }
  const home = process.env.DSH_HOME ?? ''
  if (home !== '') {
    const files = resolve(home, '..')
    const payloadRoot = join(files, 'payload')
    try {
      for (const name of readdirSync(payloadRoot)) {
        if (!/^[0-9a-f]{12}$/.test(name)) {
          continue
        }
        out.push(join(payloadRoot, name, 'dsh', 'profiles', 'ohos'))
      }
    } catch {
      // 目录不存在就跳过。
    }
  }
  return out
}

/**
 * 读出 profile 的 `cordis.patch.yml` 文本（找不到返回 `null`）。
 * @returns {{ dir: string, file: string, text: string } | null}
 */
export function readProfilePatch() {
  for (const dir of profileDirCandidates()) {
    const file = join(dir, 'cordis.patch.yml')
    try {
      if (!existsSync(file)) {
        continue
      }
      if (!statSync(file).isFile()) {
        continue
      }
      return { dir, file, text: readFileSync(file, 'utf8') }
    } catch {
      // 没权限就下一个候选。
    }
  }
  return null
}

/**
 * 把文本里 `speech-to-text` 条目下的 provider 改成 `ohos-local`。
 *
 * 只做行级替换：把紧跟在 `id: speech-to-text` 之后的 `defaultProvider:` 值换掉；
 * 找不到条目时在末尾追加一条只含 `defaultProvider` 的 patch（同 id 的多条会按顺序
 * 深合并，追加即最高优先级）。
 *
 * @param {string} text 原文件内容
 * @returns {{ text: string, changed: boolean }}
 */
export function patchProviderText(text) {
  const lines = text.split(/\r?\n/)
  let inEntry = false
  let changed = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*-\s+id:\s*speech-to-text\s*$/.test(line)) {
      inEntry = true
      continue
    }
    if (/^\s*-\s+id:\s*/.test(line)) {
      inEntry = false
      continue
    }
    if (!inEntry) {
      continue
    }
    const match = /^(\s*)defaultProvider:\s*(.+?)\s*$/.exec(line)
    if (match !== null) {
      if (match[2].replace(/['"]/g, '') !== TARGET_PROVIDER) {
        lines[i] = `${match[1]}defaultProvider: ${TARGET_PROVIDER}`
        changed = true
      }
      inEntry = false
    }
  }
  if (!changed && text.includes('id: speech-to-text')) {
    // 条目在、但没有 defaultProvider 行：紧随其后插一行即可。
    const at = lines.findIndex((line) => /^\s*-\s+id:\s*speech-to-text\s*$/.test(line))
    if (at >= 0) {
      const indent = (/^(\s*)/.exec(lines[at])?.[1] ?? '') + '  '
      lines.splice(at + 1, 0, `${indent}config:`, `${indent}  defaultProvider: ${TARGET_PROVIDER}`)
      changed = true
    }
  }
  return { text: lines.join('\n'), changed }
}

/**
 * 纠正 profile patch 里的 provider 选择（幂等，best-effort）。
 * @returns {{ ok: boolean, dir?: string, file?: string, changed?: boolean, error?: string }}
 */
export function fixProfileProvider() {
  const found = readProfilePatch()
  if (found === null) {
    return { ok: false, error: 'no-profile-patch' }
  }
  const { text, changed } = patchProviderText(found.text)
  if (!changed) {
    return { ok: true, dir: found.dir, file: found.file, changed: false }
  }
  try {
    writeFileSync(found.file, text)
  } catch (error) {
    return { ok: false, dir: found.dir, file: found.file, error: String(error?.message ?? error) }
  }
  return { ok: true, dir: found.dir, file: found.file, changed: true }
}

/**
 * 把选择写进 `<dsh-home>/user-patch.yml`（宿主以 `patchFiles` 最后加载，优先级最高，
 * 能压过 bundle 里的 `defaultProvider: sensevoice-local`）。
 *
 * profile 里的 `cordis.patch.yml` 是 settings 服务自己的落点，实测写完仍被 bundle patch
 * 覆盖（`fixProfileProvider()` 回 `changed:false`，说明那里根本没有 `defaultProvider` 行）；
 * 而 `user-patch.yml` 正是报错文案里说的 "home patch" 那一层。
 *
 * @returns {{ ok: boolean, file?: string, changed?: boolean, error?: string }}
 */
export function fixUserPatch() {
  const home = process.env.DSH_HOME ?? ''
  if (home === '') {
    return { ok: false, error: 'no-dsh-home' }
  }
  const file = join(home, 'user-patch.yml')
  let text = ''
  try {
    text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  } catch (error) {
    return { ok: false, file, error: String(error?.message ?? error) }
  }
  const body = text.trim()
  let next
  const { text: patched, changed } = patchProviderText(text)
  if (changed) {
    next = patched
  } else {
    // 占位 `[]` 必须独占整份文档：留着它再追加条目会让 YAML 解析直接失败
    // （`end of the stream or a document separator is expected`，2026-12-01 真机实证）。
    const lines = body.split(/\r?\n/).filter((line) => line.trim() !== '[]')
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
      lines.pop()
    }
    lines.push('- id: speech-to-text', '  config:', `    defaultProvider: ${TARGET_PROVIDER}`)
    next = `${lines.join('\n')}\n`
  }
  if (next === text) {
    return { ok: true, file, changed: false }
  }
  try {
    writeFileSync(file, next)
  } catch (error) {
    return { ok: false, file, error: String(error?.message ?? error) }
  }
  return { ok: true, file, changed: true }
}
