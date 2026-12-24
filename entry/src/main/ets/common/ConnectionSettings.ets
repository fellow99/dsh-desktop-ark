import { common } from '@kit.AbilityKit';
import { fileIo as fs } from '@kit.CoreFileKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BusinessError } from '@kit.BasicServicesKit';

const TAG: string = 'ConnectionSettings';

/** 连接设置变更事件；payload 为 ConnectionSettings 的 JSON。 */
export const CONNECTION_SETTINGS_EVENT: string = 'dsh.ohos.connection.settings';

export type ConnectionMode = 'local' | 'remote';

/** 连接设置：本机模式启动应用自带 DSH，远程模式加载 PC 上的 DSH。 */
export interface ConnectionSettings {
  mode: ConnectionMode;
  remoteUrl: string;
}

export function defaultConnectionSettings(): ConnectionSettings {
  return { mode: 'local', remoteUrl: '' };
}

export function connectionSettingsPath(context: common.UIAbilityContext): string {
  return `${context.filesDir}/runtime/connection-settings.json`;
}

/**
 * 把用户输入整理成远程 DSH 的 origin（`scheme://host[:port]`）。
 *
 * 只保存 origin，剥离路径、查询串和 fragment，避免把登录 token 写进设置文件。
 * 输入不合法时返回空串；调用方需先区分用户是否留空。
 */
export function normalizeRemoteUrl(input: string): string {
  const trimmed: string = input.trim();
  if (trimmed === '') {
    return '';
  }
  const withScheme: string = new RegExp('^[a-zA-Z][a-zA-Z0-9+.-]*://').test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  const match: RegExpExecArray | null =
    new RegExp('^(https?)://([^/?#@\\s]+)(?:[/?#]|$)', 'i').exec(withScheme);
  if (match === null) {
    return '';
  }
  const scheme: string = match[1].toLowerCase();
  const authority: string = match[2];
  const hostMatch: RegExpExecArray | null =
    new RegExp('^(\\[[0-9a-fA-F:]+\\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\\d{1,5}))?$')
      .exec(authority);
  if (hostMatch === null) {
    return '';
  }
  const host: string = hostMatch[1].toLowerCase();
  let port: string = hostMatch[2] ?? '';
  if (port !== '') {
    const portNumber: number = Number(port);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      return '';
    }
    if ((scheme === 'http' && portNumber === 80) || (scheme === 'https' && portNumber === 443)) {
      port = '';
    }
  }
  return port === '' ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** 取 URL 的 origin，用于导航围栏比较。 */
export function originOfUrl(value: string): string {
  const match: RegExpExecArray | null =
    new RegExp('^(https?)://([^/?#@\\s]+)(?:[/?#]|$)', 'i').exec(value.trim());
  if (match === null) {
    return '';
  }
  const scheme: string = match[1].toLowerCase();
  const authority: string = match[2].toLowerCase();
  let host: string = authority;
  let port: string = '';
  const portMatch: RegExpExecArray | null =
    new RegExp('^(\\[[0-9a-fA-F:]+\\]|[^:]+)(?::(\\d{1,5}))?$').exec(authority);
  if (portMatch !== null) {
    host = portMatch[1];
    port = portMatch[2] ?? '';
  }
  if ((scheme === 'http' && port === '80') || (scheme === 'https' && port === '443')) {
    port = '';
  }
  return port === '' ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** 读取连接设置（缺失或损坏时回到本机模式）。 */
export function readConnectionSettings(context: common.UIAbilityContext): ConnectionSettings {
  const path: string = connectionSettingsPath(context);
  try {
    if (!fs.accessSync(path)) {
      return defaultConnectionSettings();
    }
    const text: string = fs.readTextSync(path);
    const raw: Object = JSON.parse(text) as Object;
    if (raw === null || typeof raw !== 'object') {
      return defaultConnectionSettings();
    }
    const source: Record<string, Object> = raw as Record<string, Object>;
    const value: Object | undefined = source['remoteUrl'];
    const url: string = value === undefined || value === null ? '' : normalizeRemoteUrl(String(value));
    const modeValue: Object | undefined = source['mode'];
    const storedMode: string = modeValue === undefined || modeValue === null ? '' : String(modeValue);
    // 旧版设置文件只有 remoteUrl：写了地址就按远程模式恢复。
    const mode: ConnectionMode = url !== '' && (storedMode === 'remote' || storedMode === '') ? 'remote' : 'local';
    return { mode: mode, remoteUrl: url };
  } catch (error) {
    const failed: BusinessError = error as BusinessError;
    hilog.warn(0x0000, TAG, 'read failed: %{public}s', failed.message);
    return defaultConnectionSettings();
  }
}

/** 写连接设置；返回是否成功。 */
export function writeConnectionSettings(context: common.UIAbilityContext, settings: ConnectionSettings): boolean {
  const path: string = connectionSettingsPath(context);
  try {
    const dir: string = `${context.filesDir}/runtime`;
    if (!fs.accessSync(dir)) {
      fs.mkdirSync(dir);
    }
    const file = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
    try {
      fs.writeSync(file.fd, JSON.stringify(settings));
    } finally {
      fs.closeSync(file);
    }
    return true;
  } catch (error) {
    const failed: BusinessError = error as BusinessError;
    hilog.error(0x0000, TAG, 'write failed: %{public}s', failed.message);
    return false;
  }
}
