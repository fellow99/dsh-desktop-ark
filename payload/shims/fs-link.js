'use strict';
/**
 * 平台垫片 S1：`fs.link` 的 EACCES/EPERM/ENOTSUP/EXDEV 回退。
 *
 * 上游用 `link()` 原子发布产物（`EEXIST` 语义）：附件库
 * （`@deepseek-ai/dsh-attachment-local` 的 `publishStagedObject`）先把内容写进
 * `attachments/v1/tmp/<uuid>`，再 `link` 成内容寻址名，**随后 `unlink` 暂存名**。
 * 鸿蒙沙箱拒绝硬链接，因此回退必须保持「两个名字同时存在」的语义。
 *
 * 历史实现用「同目录 rename」，等于把暂存名搬走：紧接着的 `unlink(tmp)` 报
 * `ENOENT`，被上层包成 `ATTACHMENT_WRITE_FAILED`（附件上传必然失败，尽管字节
 * 其实已经落盘）。现改为「`copyFile` + `COPYFILE_EXCL`」：目标已存在时照旧抛
 * `EEXIST`（保留去重语义），源名保留，调用方随后的 `unlink` 正常成功。
 *
 * 标记：DSH_OHOS_SHIM fs.link（`selfcheck` 与 `/_ohos/facts` 依赖它）
 */
const fs = require('node:fs');
const path = require('node:path');

const MARKER = 'DSH_OHOS_SHIM fs.link';
const FALLBACK_CODES = new Set(['EACCES', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK']);

let installed = false;

function canFallback(error) {
  return error !== null && typeof error === 'object' && FALLBACK_CODES.has(error.code);
}

/** 复制一个名字到另一个名字，目标已存在时抛 EEXIST（与 `link` 一致）。 */
function copySyncFallback(existingPath, newPath) {
  fs.copyFileSync(existingPath, newPath, fs.constants.COPYFILE_EXCL);
  try {
    const mode = fs.statSync(existingPath).mode & 0o7777;
    fs.chmodSync(newPath, mode);
  } catch (error) {
    // 权限位只是尽力而为；鸿蒙沙箱里 chmod 可能被忽略，不影响发布语义。
    if (error && error.code === 'ENOSYS') return;
  }
}

function linkSyncFallback(existingPath, newPath, log, marker) {
  try {
    copySyncFallback(existingPath, newPath);
    log(`${marker}: link fallback -> copy (${existingPath} -> ${path.basename(newPath)})`);
  } catch (error) {
    if (error && (error.code === 'EEXIST' || error.code === 'ENOENT')) throw error;
    log(`${marker}: copy fallback failed (${error && error.code}), trying rename`);
    fs.renameSync(existingPath, newPath);
  }
}

function install(log) {
  if (installed) return { marker: MARKER, installed: true, changed: false };
  const originalLink = fs.promises.link;
  const originalLinkSync = fs.linkSync;

  fs.promises.link = async function link(existingPath, newPath) {
    try {
      return await originalLink.call(fs.promises, existingPath, newPath);
    } catch (error) {
      if (!canFallback(error)) throw error;
      return linkSyncFallback(existingPath, newPath, log, `${MARKER}: promise`);
    }
  };

  fs.linkSync = function linkSync(existingPath, newPath) {
    try {
      return originalLinkSync.call(fs, existingPath, newPath);
    } catch (error) {
      if (!canFallback(error)) throw error;
      return linkSyncFallback(existingPath, newPath, log, MARKER);
    }
  };

  installed = true;
  log(`${MARKER} installed`);
  return { marker: MARKER, installed: true, changed: true };
}

module.exports = { install, marker: MARKER, isInstalled: () => installed };
