#!/usr/bin/env node
/**
 * 把 `build/payload-stage/dsh` 打成确定性 `dsh.tar.gz`，并写 `dsh.version`。
 *
 * - 归档内顶层目录固定为 `dsh/`（与运行时 `runRoot` 对齐）；
 * - ustar（非 pax），条目顺序按路径排序 → 同输入同 hash；
 * - 没有 stage 时**跳过**（scaffold 阶段没有真实载荷），保留已有 `dsh.version`。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyFlockShim, applySharpShim, applyAttachmentDurabilityPatch, syncOhosPackages } from './lib/payload-shims.mjs';
import { patchPayloadLogin } from './lib/payload-login.mjs';
import { gzipSync } from 'node:zlib';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const STAGE = join(ROOT, 'build/payload-stage/dsh');
const OUT_DIR = join(ROOT, 'entry/src/main/resources/resfile/dsh-payload');
const ARCHIVE = join(OUT_DIR, 'dsh.tar.gz');

if (!existsSync(STAGE)) {
  console.log('[package-payload] 无 build/payload-stage/dsh → 跳过（scaffold 预期状态）');
  process.exit(0);
}

function fail(message) {
  console.error(`[package-payload] ${message}`);
  process.exit(1);
}

// 物化期垫片必须在归档之前落到 stage 里（S3：flock 单进程替身）。
try {
  // 先同步源码包，再装物化期垫片（顺序不能反：S4 的包装指向 @dsh-ohos/attachment-image）。
  syncOhosPackages(ROOT, STAGE, (line) => console.log(`[package-payload] ${line}`));
  applyFlockShim(STAGE, (line) => console.log(`[package-payload] ${line}`));
  applySharpShim(STAGE, (line) => console.log(`[package-payload] ${line}`));
  applyAttachmentDurabilityPatch(STAGE, (line) => console.log(`[package-payload] ${line}`));
  // 登录：客户端 bundle 的 `{}.DSH_CLIENT_*` 占位必须换成字面量，否则 ui-settings-account
  // 的 start() 直接抛错、点「登录」一个请求都不发（详见 scripts/lib/payload-login.mjs）。
  patchPayloadLogin(STAGE, (line) => console.log(`[package-payload] ${line}`));
  // 204-plugin-git：isomorphic-git 闭包是 `collectGitRuntime()` 的产物，只会由装配链路物化；
  // 归档前在这里断言一次，避免「源码同步把生成物删掉」这类静默退化把没有闭包的包发到设备上。
  const gitNested = join(STAGE, 'node_modules/@dsh-ohos/git/node_modules/isomorphic-git/package.json');
  if (existsSync(join(STAGE, 'node_modules/@dsh-ohos/git/package.json')) && !existsSync(gitNested)) {
    fail(`@dsh-ohos/git 缺少物化的 isomorphic-git 闭包：${gitNested}`
      + '（先跑 node scripts/assemble-payload.mjs --deploy --apply 或 --from <树> --apply）');
  }
  // 201-dsh-market / 110-pnpm-integration：市场或 pnpm 引擎缺一半时，运行期只会「静默没有市场 /
  // 装不了插件」——归档前必须拦住，别把半成品发出去。
  const marketEntry = join(STAGE, 'node_modules/dshmarket/lib/index.js');
  if (existsSync(join(STAGE, 'node_modules/dshmarket/package.json')) && !existsSync(marketEntry)) {
    fail(`dshmarket 缺少 host 入口：${marketEntry}（重跑 assemble-payload --reuse --apply）`);
  }
  const pnpmEngineEntry = join(STAGE, 'node_modules/dsh-market-pnpm/bin/pnpm.cjs');
  if (existsSync(join(STAGE, 'node_modules/dsh-market-pnpm/package.json')) && !existsSync(pnpmEngineEntry)) {
    fail(`pnpm 引擎缺少入口：${pnpmEngineEntry}（重跑 assemble-payload --reuse --apply）`);
  }
} catch (error) {
  fail(`垫片安装失败：${error instanceof Error ? error.message : String(error)}`);
}

/**
 * 把仓库根的 `payload/**`（bootstrap.js、host.js、selfcheck.js、lib、shims、jitless）同步进 HAP 的
 * `resfile/dsh-payload/`。
 *
 * 为什么必须在这里做：设备上 `files/payload/<sha>/` 只有解包出来的 `dsh/`，`bootstrap.js` 与
 * `shims/` 是**直接从 HAP 资源读**的；而本脚本原来只写 `dsh.tar.gz`，导致改过 `payload/shims/*.js`
 * 后资源里还是旧版本 —— 实测踩到：`fs.link` 回退改成 copy 后，设备日志仍打 `fallback -> rename`，
 * 附件上传继续 `ATTACHMENT_WRITE_FAILED`。
 */
const SHIM_SRC = join(ROOT, 'payload');
const PAYLOAD_RESOURCE_ENTRIES = ['bootstrap.js', 'host.js', 'selfcheck.js', 'lib', 'shims', 'jitless'];
let payloadResourceChanges = 0;
function syncPayloadResources() {
  for (const name of PAYLOAD_RESOURCE_ENTRIES) {
    const from = join(SHIM_SRC, name);
    if (!existsSync(from)) continue;
    const to = join(OUT_DIR, name);
    const before = existsSync(to) && statSync(to).isFile() ? statSync(to) : null;
    if (before && statSync(from).isFile()) {
      if (before.size === statSync(from).size && readFileSync(from).equals(readFileSync(to))) continue;
      copyFileSync(from, to);
      payloadResourceChanges += 1;
      continue;
    }
    cpSync(from, to, { recursive: true, force: true });
    payloadResourceChanges += 1;
  }
  console.log(`[package-payload] 资源同步：payload/ → resfile/dsh-payload（${payloadResourceChanges} 项更新）`);
}
try {
  mkdirSync(OUT_DIR, { recursive: true });
  syncPayloadResources();
} catch (error) {
  fail(`资源同步失败：${error instanceof Error ? error.message : String(error)}`);
}

/** 固定 builtAt 用（默认取载荷树最新 mtime，保证重跑同输入同首行）。 */
const builtAtArg = (() => {
  const index = process.argv.indexOf('--built-at');
  return index >= 0 ? process.argv[index + 1] : undefined;
})();

/**
 * 210-profile-carryover 联调用：`DSH_PAYLOAD_STAMP=<x>` 会在载荷根留一个标记文件，使这份归档的
 * sha12 与上一份不同 —— 设备上就能真实走一遍「换载荷 → 沿用旧 profile 的插件」。不设则不写，
 * 保证正常构建仍然可复现（同输入同 hash）。
 */
const stamp = process.env.DSH_PAYLOAD_STAMP;
const stampFile = join(STAGE, 'PAYLOAD-STAMP');
if (typeof stamp === 'string' && stamp !== '') {
  writeFileSync(stampFile, `${stamp}\n`);
  console.log(`[package-payload] stamp ${stamp}（仅联调用，勿提交到发布构建）`);
} else {
  rmSync(stampFile, { force: true });
}

/**
 * profile 的运行期状态不进归档。
 *
 * 设备上的 profile 是「首启即为随包状态」，而开发机上跑过冒烟后会留下：
 * `node_modules`（装过的插件）、`.pnpm-store`（pnpm 内容寻址库，文件名 128 字节，
 * 超出 ustar 单段 100 字节上限，根本编不进非 pax 归档）、`.pnpm-cache`、`.dsh-market`。
 * 这些都必须排除，否则同一份载荷会因「本机装过什么」而不可复现，甚至直接打包失败。
 */
const PROFILE_RUNTIME_STATE = /^profiles\/[^/]+\/(?:node_modules|\.pnpm-store|\.pnpm-cache|\.dsh-market|pnpm-lock\.yaml|pnpm-workspace\.yaml)(?:\/|$)/;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (PROFILE_RUNTIME_STATE.test(relative(STAGE, full).split('\\').join('/'))) continue;
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function pad(buffer, size) {
  const out = Buffer.alloc(size);
  buffer.copy(out, 0, 0, Math.min(buffer.length, size));
  return out;
}

function octal(value, size) {
  const text = value.toString(8).padStart(size - 1, '0');
  return Buffer.from(`${text}\0`, 'ascii');
}

/**
 * ustar 只允许 name ≤100 字节；更长的路径必须用 prefix(155) + name(≤100) 拆分。
 * 无法拆分（>255 字节）时**报错退出**，不静默截断（评审 #7）。
 */
function splitName(name) {
  if (Buffer.byteLength(name) <= 100) {
    return { name, prefix: '' };
  }
  for (let i = name.lastIndexOf('/'); i > 0; i = name.lastIndexOf('/', i - 1)) {
    const prefix = name.slice(0, i);
    const rest = name.slice(i + 1);
    if (Buffer.byteLength(rest) <= 100 && Buffer.byteLength(prefix) <= 155) {
      return { name: rest, prefix };
    }
  }
  throw new Error(`条目名超过 ustar 上限（255 字节）或无法按 '/' 拆分：${name}`);
}

function header(name, prefix, size, mode, type) {
  const block = Buffer.alloc(512, 0);
  pad(Buffer.from(name, 'utf8'), 100).copy(block, 0);
  pad(Buffer.from(prefix, 'utf8'), 155).copy(block, 345);
  octal(mode, 8).copy(block, 100);
  octal(0, 8).copy(block, 108);
  octal(0, 8).copy(block, 116);
  octal(size, 12).copy(block, 124);
  octal(0, 12).copy(block, 136);
  block.write('        ', 148, 8, 'ascii');
  block.write(type, 156, 1, 'ascii');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of block) checksum += byte;
  block.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

const files = walk(STAGE).map((full) => ({
  full,
  name: `dsh/${relative(STAGE, full).split('\\').join('/')}`,
  size: statSync(full).size,
  mtimeMs: statSync(full).mtimeMs,
}));


// 快速跳过（FR-102-016 的可重跑语义）：归档已存在、首行 sha 与归档哈希一致、且归档比载荷树新
// ⇒ 不重打。`--force` 可强制重打。
const newestMtime = files.reduce((max, file) => Math.max(max, file.mtimeMs), 0);
const versionFile = join(OUT_DIR, 'dsh.version');
if (!process.argv.includes('--force') && existsSync(ARCHIVE) && existsSync(versionFile)) {
  const declared = (readFileSync(versionFile, 'utf8').split('\n')[0].trim().split(/\s+/)[0] || '');
  const archiveStat = statSync(ARCHIVE);
  if (archiveStat.mtimeMs >= newestMtime && /^[0-9a-f]{64}$/.test(declared)) {
    const actual = createHash('sha256').update(readFileSync(ARCHIVE)).digest('hex');
    if (actual === declared) {
      console.log(`[package-payload] 归档已是最新（${files.length} files, sha12=${actual.slice(0, 12)}）→ 跳过；--force 可重打`);
      process.exit(0);
    }
  }
}
const chunks = [];
let bytes = 0;
try {
  for (const file of files) {
    const split = splitName(file.name);
    chunks.push(header(split.name, split.prefix, file.size, 0o644, '0'));
    const body = readFileSync(file.full);
    chunks.push(body);
    const padded = Math.ceil(file.size / 512) * 512;
    if (padded > file.size) {
      chunks.push(Buffer.alloc(padded - file.size, 0));
    }
    bytes += body.byteLength;
  }
} catch (error) {
  fail(`无法编码归档：${error.message}`);
}
chunks.push(Buffer.alloc(1024, 0));

const tar = Buffer.concat(chunks);
const gz = gzipSync(tar, { level: 9 });
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(ARCHIVE, gz);

const sha256 = createHash('sha256').update(gz).digest('hex');
// 可复现（FR-102-016）：默认用载荷树的最新 mtime 作为 builtAt，重跑同输入即同首行；
// 需要固定值时用 --built-at <ISO> 覆盖。
// builtAt 用载荷树的最新 mtime（可复现），已在上面算出
const builtAt = builtAtArg ?? new Date(newestMtime || Date.now()).toISOString();
writeFileSync(join(OUT_DIR, 'dsh.version'), `${sha256} ${files.length} ${bytes} ${builtAt}\n`);
console.log(`[package-payload] ${files.length} files, ${bytes} bytes -> ${relative(ROOT, ARCHIVE)} (${gz.byteLength} bytes gz)`);
console.log(`[package-payload] sha256=${sha256} sha12=${sha256.slice(0, 12)}`);
