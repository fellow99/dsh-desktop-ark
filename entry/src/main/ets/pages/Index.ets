import { abilityAccessCtrl, common, Permissions } from '@kit.AbilityKit';
import { display } from '@kit.ArkUI';
import { BusinessError, emitter } from '@kit.BasicServicesKit';
import { webview } from '@kit.ArkWeb';
import { hilog } from '@kit.PerformanceAnalysisKit';
import BuildProfile from 'BuildProfile';
import { Constants } from '../common/Constants';
import { DshRuntime, LaunchPhase, LaunchSnapshot } from '../app/DshRuntime';
import { Probe } from '../app/Probe';
import { HostCapabilities, PlayResult } from '../host/HostCapabilities';
import {
  ConnectionMode,
  ConnectionSettings,
  CONNECTION_SETTINGS_EVENT,
  normalizeRemoteUrl,
  originOfUrl,
  readConnectionSettings,
  writeConnectionSettings
} from '../common/ConnectionSettings';
import {
  CloudVoiceSettings,
  defaultVoiceSettings,
  deriveTtsBase,
  captionLabel,
  duplexLabel,
  micLabel,
  pauseLabel,
  pauseSilenceMs,
  readVoiceSettings,
  recognizerLabel,
  voiceLabel,
  VoiceSettings,
  writeVoiceSettings
} from '../host/VoiceSettings';

/**
 * 页面侧外观探针：DSH 客户端把「浅色/深色/跟随系统」解析后写在
 * `documentElement.dataset.dsThemeSource`（light/dark/system）；
 * `system` 时再看 `prefers-color-scheme`。返回 `1` = 深色。
 */
const THEME_PROBE_SCRIPT: string = `(function() {
  try {
    const root = document.documentElement;
    const pref = String((root.dataset && root.dataset.dsThemeSource) || 'system');
    if (pref === 'dark') { return '1'; }
    if (pref === 'light') { return '0'; }
    const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    return media !== null && media.matches ? '1' : '0';
  } catch (error) {
    return '0';
  }
})()`;
/** 页面里读回来的会话状态（buildReadScript 的返回结构）。*/
interface PageReplyState {
  state?: string;
  reply?: string;
  items?: number;
}

/** `speech.captionSnapshot` 的快照（流式字幕）。*/
interface CaptionSnapshot {
  active?: boolean;
  text?: string;
  final?: string;
  interim?: string;
  rms?: number;
  peak?: number;
  voicedMs?: number;
  silenceMs?: number;
  sessions?: number;
  error?: string;
}

/** `speech.captionStop` 的返回：累计文本。*/
interface CaptionStopReply {
  ok?: boolean;
  text?: string;
  sessions?: number;
}

/** `speech.captionTake` 的返回：这一句的文本（取走后 VAD 从零开始）。*/
interface CaptionTakeReply {
  ok?: boolean;
  text?: string;
}

/** `speech.captionStart` 的入参：`aec` 为 true 时用通话采集源（系统回声消除）。*/
interface DuplexStartArgs {
  aec?: boolean;
  /** 停顿档（quick/normal/patient），决定能量门多久判「一句说完」。*/
  pause?: string;
}

/** 发送结果：`ok` 表示已受理，`baseline`/`items` 用来判断「回复是不是这一轮的」。*/
interface SendBaseline {
  ok: boolean;
  baseline: string;
  items: number;
}

/** 等回复期间用户又说了话：`followup` 非空表示有新的一句要追加。*/
interface ReplyOrFollowup {
  reply: string;
  followup: string;
}

/** `/_ohos/speech/cloud-asr` 的返回结构。*/
interface CloudRecognizeReply {
  ok?: boolean;
  text?: string;
  engine?: string;
  provider?: string;
  credential?: string;
  error?: CloudRecognizeError;
}

/** 云端识别的失败原因。*/
interface CloudRecognizeError {
  code?: string;
  message?: string;
}

/** 云端合成任务在页面里的状态。*/
interface CloudTtsState {
  state?: string;
  url?: string;
  /** 合成好的文件名（`tts-xxxx.wav`），落在 `<files>/runtime/` 下，供宿主直接播放。**/
  id?: string;
  error?: string;
  /** 失败码（如 speech/no-speakable-text），面板据此决定是报错还是静默跳过。 */
  code?: string;
}

/** 页面音频的播放状态。*/
interface SpeakPlaybackState {
  done?: boolean;
  error?: string;
}

/** 输入框（Lexical）的当前文本，用来确认「写进去了没有」。*/
interface ComposerText {
  text?: string;
  missing?: boolean;
}


/**
 * 单页外壳：ArkWeb 承载 dsh Web UI；启动期间叠加加。错误视图。
 *
 * 页面来源是本。HTTP（`http://127.0.0.1:<port>/`），不是 `file://`、也不是 `data:`。
 */
@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private runtime: DshRuntime = DshRuntime.get();
  private attached: boolean = false;
  private historyCleared: boolean = false;
  private bootEnded: boolean = false;
  private pendingUrl: string = '';
  // 页面加载尝试次数：加载失败会带着这个计数重试（最多 10 次），用于扛住
  // 「Host 刚 ready、监听还没接上连接」的窗口期。
  private loadAttempts: number = 0;

  @State phase: string = LaunchPhase.IDLE;
  @State statusText: string = '正在启动…';
  @State detail: string = '';
  @State showOverlay: boolean = true;
  @State remoteMode: boolean = false;
  private remoteOrigin: string = '';
  private localUrl: string = '';
  @State connectionVisible: boolean = false;
  @State connectionMode: string = 'local';
  @State connectionUrl: string = '';
  @State connectionNote: string = '';
  private connectionListenerRegistered: boolean = false;

  // 半双工通话（A 方案）：点「说话」录 6 。。识别 。送进当前会话 。等回。。朗读。
  @State callVisible: boolean = false;
  @State callState: string = 'idle';
  @State callStatus: string = '点「说话」，说完自动发送';
  @State callTranscript: string = '';
  @State callReply: string = '';
  /** 云端语音（识别/朗读）失败原因；非空就常驻显示，方便真机上直接看到错误码。 */
  @State callCloudNote: string = '';
  /** 这一轮用的是哪路麦克风（蓝牙麦/手机麦）+ 时长峰值：常驻到下一轮开始，用户要能看清楚。 */
  @State callSource: string = '';
  // 每轮通话一个序号：点「挂断」就自增，让还在等待中的旧轮次在下一个 await 之后自行退出。
  // 用户要求「挂断要随时能按，不用等朗读念完」，所以按钮不再按状态禁用，靠这个序号收尾。
  private callTurnId: number = 0;

  /**
   * 通话入口只在「会话页」出现。
   *
   * 之前只在浮层盖住右上角时才藏，结果切到设置/插件/其它菜单页照样挡着人家按钮
   * （用户明确要求：菜单页不要出现聊天气泡）。这里按页面结构判定：
   *   · 首页（有「选择工作区」「标准模式」按钮）⇒ 不显示；
   *   · 有消息流（flowItem）或会话里的「发送消息」按钮 ⇒ 显示；
   *   · 其余页面（设置、插件、关于等）⇒ 不显示。
   */
  @State callEntryShown: boolean = false;
  private chromeTimer: number = -1;
  private chromeProbeId: number = 0;

  /**
   * 当前外观是不是深色（跟随 DSH 设置里的「外观：浅色/深色/跟随系统」）。
   *
   * 页面自己不去猜系统主题：外观设置属于 DSH 客户端，最终解析结果是
   * `document.documentElement.dataset.dsThemeSource`（light/dark/system），
   * 取到 system 时再问一次 `prefers-color-scheme`。原生浮层只消费这个结论，
   * 所以用户改设置/系统切夜间，通话入口会自动换成深色版图标。
   */
  @State darkAppearance: boolean = false;
  private themeTimer: number = -1;
  private themeProbeId: number = 0;

  /**
   * 通话玻璃球的位置（vp，相对右上角锚点的偏移：x 负值往左、y 负值往下）。
   *
   * 用户反馈：放在标题栏那一行会压住「对话 / 轨迹 / ⋯」，往输入框里塞又挡发送按钮。
   * 现在默认落在右上角标题栏下方，并且可以在**上半屏**范围内拖动 ——
   * 每个人对"碍不碍事"的判断不同，交给手指决定；下沿卡在半屏，不会跑到输入框上。
   * overlayW/overlayH 由外层容器 onAreaChange 填，用来把球夹在屏幕内。
   */
  @State ballOffsetX: number = 0;
  @State ballOffsetY: number = 0;
  private ballStartX: number = 0;
  private ballStartY: number = 0;
  private ballPlaced: boolean = false;
  // 手指按下点（px）与诊断计数：真机上 offsetX/offsetY 的正负与单位不可靠，
  // 用「手指绝对位移」算，另把次数/原始值写进页面便于核对。
  private ballFingerX: number = 0;
  private ballFingerY: number = 0;
  private ballFingerValid: boolean = false;
  private ballGestureCount: number = 0;
  private lastRawY: number = 0;
  private ballDragging: boolean = false;
  @State overlayW: number = 0;
  @State overlayH: number = 0;
  /**
   * 屏幕尺寸（vp）。onAreaChange 上报的高度偶尔是「内容区」而不是整屏（真机上只有 ~260vp），
   * 会让球的拖动范围缩到屏幕最上面 1/5；这里用 display 拿一份权威值做兜底。
   */
  private screenW: number = 0;
  private screenH: number = 0;

  /**
   * 语音设置：识别方式（自动/云端/DeepSeek 账号/系统离线）、停顿档位、朗读来源。
   *
   * 数据与 Node 侧 `<files>/runtime/voice-settings.json` 同源 —— 面板保存后，
   * 云端识别路由与云端朗读路由读到的就是同一份，不需要额外同步协议。
   */
  @State settingsVisible: boolean = false;
  @State settingsNote: string = '';
  @State vtRecognizer: string = 'auto';
  @State vtPause: string = 'normal';
  @State vtVoice: string = 'system';
  @State vtMic: string = 'auto';
  @State vtCaption: string = 'off';
  /** 通话模式：on = 全双工连续通话（麦克风一直开、朗读可被打断）。*/
  @State vtDuplex: string = 'off';
  /** 设置里是否开了全双工（面板按钮/提示据此切换文案）。*/
  @State duplexOn: boolean = false;
  @State vtKey: string = '';
  @State vtAsrBase: string = '';
  @State vtAsrModel: string = '';
  @State vtTtsBase: string = '';
  @State vtTtsModel: string = '';
  @State vtTtsVoice: string = '';

  aboutToAppear(): void {
    // 调试通道：debug 构建开。ArkWeb 远程调试（CDP），release 关闭。
    if (BuildProfile.DEBUG) {
      try {
        webview.WebviewController.setWebDebuggingAccess(true);
      } catch (error) {
        // 平台不支持时忽略：只影响调试，不影响功能。
      }
    }
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    // 整屏尺寸（vp）：球的可拖动范围要按屏幕算，不能只信 onAreaChange 上报的内容区高度。
    try {
      const screen = display.getDefaultDisplaySync();
      this.screenW = px2vp(screen.width);
      this.screenH = px2vp(screen.height);
    } catch (error) {
      this.screenW = 0;
      this.screenH = 0;
    }
    // 通话模式（全双工）决定面板按钮文案：启动时先读一次，后面保存设置时再更新。
    try {
      this.duplexOn = readVoiceSettings(context).duplex === 'on';
    } catch (error) {
      this.duplexOn = false;
    }
    this.listenConnectionSettings();
    const connection: ConnectionSettings = readConnectionSettings(context);
    this.connectionMode = connection.mode;
    this.connectionUrl = connection.remoteUrl;
    if (connection.mode === 'remote' && connection.remoteUrl !== '') {
      this.applyRemoteMode(connection.remoteUrl);
      return;
    }
    this.startLocalHost(context);
  }

  aboutToDisappear(): void {
    if (this.connectionListenerRegistered) {
      try {
        emitter.off(CONNECTION_SETTINGS_EVENT);
      } catch (error) {
        const failed: BusinessError = error as BusinessError;
        hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, '注销连接设置事件失败：%{public}s', failed.message);
      }
      this.connectionListenerRegistered = false;
    }
    if (this.chromeTimer !== -1) {
      clearInterval(this.chromeTimer);
      this.chromeTimer = -1;
    }
    if (this.themeTimer !== -1) {
      clearInterval(this.themeTimer);
      this.themeTimer = -1;
    }
  }

  private listenConnectionSettings(): void {
    if (this.connectionListenerRegistered) {
      return;
    }
    try {
      emitter.on(CONNECTION_SETTINGS_EVENT, (event: emitter.EventData): void => {
        this.onConnectionSettingsChanged(event);
      });
      this.connectionListenerRegistered = true;
    } catch (error) {
      const failed: BusinessError = error as BusinessError;
      hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, '监听连接设置事件失败：%{public}s', failed.message);
    }
  }

  private onConnectionSettingsChanged(event: emitter.EventData): void {
    const data: Record<string, Object> | undefined = event.data;
    if (data === undefined) {
      return;
    }
    const raw: Object | undefined = data['payload'];
    if (raw === undefined || raw === null) {
      return;
    }
    let settings: ConnectionSettings;
    try {
      settings = JSON.parse(String(raw)) as ConnectionSettings;
    } catch (error) {
      hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, '连接设置事件解析失败：%{public}s',
        error instanceof Error ? error.message : String(error));
      return;
    }
    const mode: ConnectionMode = settings.mode === 'remote' ? 'remote' : 'local';
    const url: string = normalizeRemoteUrl(settings.remoteUrl ?? '');
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    this.connectionMode = mode;
    this.connectionUrl = url;
    this.connectionNote = '';
    if (mode === 'remote' && url !== '') {
      this.applyRemoteMode(url);
      return;
    }
    this.connectionVisible = false;
    if (!this.remoteMode && this.runtime.isLaunched()) {
      return;
    }
    this.startLocalHost(context);
  }

  /** 只清 127.0.0.1 的 Cookie，保留远程 DSH 的登录 Cookie。 */
  private clearLocalCookies(): void {
    const localOrigin: string = 'http://127.0.0.1/';
    try {
      const raw: string = webview.WebCookieManager.fetchCookieSync(localOrigin);
      if (raw === '') {
        return;
      }
      const parts: string[] = raw.split(';');
      for (let i = 0; i < parts.length; i++) {
        const pair: string = parts[i].trim();
        const eq: number = pair.indexOf('=');
        if (eq <= 0) {
          continue;
        }
        const name: string = pair.substring(0, eq).trim();
        if (name === '') {
          continue;
        }
        try {
          webview.WebCookieManager.configCookieSync(localOrigin,
            `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`);
        } catch (error) {
          hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, '清本机 Cookie 失败：%{public}s',
            error instanceof Error ? error.message : String(error));
        }
      }
    } catch (error) {
      // 没有 127.0.0.1 的 Cookie 时 fetch 会抛 17100002，按无需清理处理。
      hilog.debug(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, '读取本机 Cookie 失败：%{public}s',
        error instanceof Error ? error.message : String(error));
    }
  }

  private startLocalHost(context: common.UIAbilityContext): void {
    this.remoteMode = false;
    this.remoteOrigin = '';
    this.pendingUrl = '';
    this.phase = LaunchPhase.IDLE;
    this.statusText = '正在启动…';
    this.detail = '';
    this.showOverlay = true;
    this.loadAttempts = 0;
    this.historyCleared = false;
    this.callVisible = false;
    this.callEntryShown = false;
    this.settingsVisible = false;
    this.connectionVisible = false;
    this.clearLocalCookies();
    // 首次换包名迁移要先把随包的 dsh-home 解出来，否则宿主会读到半套数据直接启动失败。
    HostCapabilities.awaitHomeImport(context).then((): void => {
      this.runtime.launch(context, (snapshot: LaunchSnapshot): void => {
        this.onLocalSnapshot(snapshot);
      });
    });
  }

  private onLocalSnapshot(snapshot: LaunchSnapshot): void {
    if (snapshot.url !== '') {
      this.localUrl = snapshot.url;
    }
    if (this.remoteMode) {
      // 本机 Host 在后台启动完成时不要把远程页面顶掉，切回本机时直接复用。
      return;
    }
    this.phase = snapshot.phase;
    this.statusText = snapshot.message;
    this.detail = snapshot.detail;
    if (snapshot.url !== '') {
      this.pendingUrl = snapshot.url;
      this.showOverlay = false;
      this.loadPending();
    } else if (snapshot.phase === LaunchPhase.FAILED) {
      this.showOverlay = true;
    }
  }

  private applyRemoteMode(url: string): void {
    this.remoteMode = true;
    this.remoteOrigin = originOfUrl(url);
    this.pendingUrl = url;
    this.loadAttempts = 0;
    this.historyCleared = false;
    this.phase = LaunchPhase.PROBING;
    this.statusText = '正在连接远程 DSH…';
    this.detail = '';
    this.showOverlay = true;
    this.callVisible = false;
    this.callEntryShown = false;
    this.settingsVisible = false;
    this.connectionVisible = false;
    if (this.attached) {
      this.loadPending();
    }
  }

  private openConnectionSettings(): void {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    if (this.callVisible) {
      this.callTurnId++;
      this.callVisible = false;
      this.callState = 'idle';
      this.callStatus = '点「说话」，说完自动发送';
      HostCapabilities.stopSpeakForCall(context);
      HostCapabilities.stopCaptionForCall();
    }
    const settings: ConnectionSettings = readConnectionSettings(context);
    this.connectionMode = settings.mode;
    this.connectionUrl = settings.remoteUrl;
    this.connectionNote = '';
    this.connectionVisible = true;
    this.settingsVisible = false;
  }

  private saveConnectionSettings(): void {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const mode: ConnectionMode = this.connectionMode === 'remote' ? 'remote' : 'local';
    const url: string = normalizeRemoteUrl(this.connectionUrl);
    if (mode === 'remote' && url === '') {
      this.connectionNote = '请输入有效的远程地址，例如 http://192.168.1.13:6025';
      return;
    }
    const settings: ConnectionSettings = { mode: mode, remoteUrl: url };
    if (!writeConnectionSettings(context, settings)) {
      this.connectionNote = '保存失败：写不进运行目录，检查存储权限';
      return;
    }
    this.connectionUrl = url;
    this.connectionMode = mode;
    this.connectionVisible = false;
    if (mode === 'remote') {
      this.applyRemoteMode(url);
    } else {
      this.startLocalHost(context);
    }
  }

  private loadPending(): void {
    if (!this.attached || this.pendingUrl === '') {
      return;
    }
    const url: string = this.pendingUrl;
    this.loadAttempts++;
    const attempt: number = this.loadAttempts;
    if (this.remoteMode) {
      // 远程地址由用户填写，可能是 Tailscale/HTTPS；不做本机探活，避免探活请求卡住时
      // 遮罩一直盖在 Web 上。页面自己的失败由 onErrorReceive 处理。
      this.showOverlay = false;
      try {
        this.controller.loadUrl(url);
      } catch (error) {
        const message: string = error instanceof Error ? error.message : String(error);
        this.detail = `loadUrl 失败：${message}`;
        this.showOverlay = true;
      }
      return;
    }
    // 加载前先探活：Host 刚写 ready.json 时监听可能还没开始接受连接，这时直接 loadUrl
    // 会落到 ArkWeb 的 arkweb-error 错误页（整页白屏，而且不会自己恢复——真机上出现过）。
    // 等它真能连上（HEAD 通）再加载，最多等 2 秒。
    Probe.waitFor(url, 8, 250).then((alive: boolean): void => {
      if (attempt !== this.loadAttempts) {
        // 期间又发起了新的加载，交给最新那一次。
        return;
      }
      if (!alive) {
        console.warn(`[DSH_DESKTOP_ARK] 探活未通过，仍然尝试加载：${url}`);
      }
      try {
        if (this.remoteMode) {
          this.showOverlay = false;
        }
        this.controller.loadUrl(url);
      } catch (error) {
        const message: string = error instanceof Error ? error.message : String(error);
        this.detail = `loadUrl 失败：${message}`;
        this.showOverlay = true;
      }
    });
  }

  private openExternal(url: string): void {
    if (!url.startsWith('https://')) {
      return;
    }
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    context.openLink(url).catch((error: BusinessError): void => {
      this.detail = `外部打开失败：${error.message}`;
    });
  }

  private exitApp(): void {
    if (this.runtime.isLaunched()) {
      this.runtime.shutdown('user-exit');
    }
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    context.terminateSelf().catch((error: BusinessError): void => {
      this.detail = `退出失败：${error.message}`;
    });
  }

  /**
   * 113-system-back：把系统返回转发。Web UI seam（`window.__dshSystemBack`，由
   * `@dsh-ohos/back` 。webserver/index-inject 注入）。seam 未就。页面未加载时静默降级
   * （记录日志，不做任何事）——返回键。`onBackPress` 统一消费，永不退出应用。
   */
  private dispatchSystemBack(): void {
    try {
      this.controller.runJavaScript('(window.__dshSystemBack ? window.__dshSystemBack() : false)')
        .then((result: string): void => {
          hilog.info(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, 'systemBack seam result: %{public}s', result);
        })
        .catch((error: BusinessError): void => {
          hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, 'systemBack runJavaScript failed: %{public}s', error.message);
        });
    } catch (error) {
      const message: string = error instanceof Error ? error.message : String(error);
      hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, 'systemBack dispatch error: %{public}s', message);
    }
  }

  /**
   * 113-system-back：系统返回一律消费（return true）——设置页/抽屉/弹窗。seam 关闭。
   * 首页/会话页无操作；应用永不因返回键退出。
   */
  onBackPress(): boolean {
    this.dispatchSystemBack();
    return true;
  }

  /**
   * 申请麦克风权限（`ohos.permission.MICROPHONE`）。
   *
   * ArkWeb 。`getUserMedia` 需要应用本身已获得该权限；用户第一次点录音时这里弹系统
   * 授权框，授权后页面上再点一次「重新录音」即可。已授权时不再弹窗。
   */
  private ensureMicrophonePermission(): void {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    if (!context) {
      return;
    }
    const manager: abilityAccessCtrl.AtManager = abilityAccessCtrl.createAtManager();
    manager.requestPermissionsFromUser(context, ['ohos.permission.MICROPHONE'] as Permissions[])
      .then((result: Object): void => {
        hilog.info(Constants.HILOG_DOMAIN, Constants.HILOG_TAG,
          'microphone auth results: %{public}s', JSON.stringify(result));
      })
      .catch((error: BusinessError): void => {
        hilog.warn(Constants.HILOG_DOMAIN, Constants.HILOG_TAG,
          'microphone request failed: %{public}d %{public}s', error.code, error.message);
      });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve: () => void) => {
      setTimeout(() => {
        resolve();
      }, ms);
    });
  }

  /**
   * 在页面里求值一。JS（ArkWeb `runJavaScript` 包成 Promise）。
   *
   * 注意：`runJavaScript` 返回的是**结果值的 JSON 文本**——脚。`return 'sent'` 拿到的是
   * `"sent"`（带引号）。这里统一剥掉一层字符串引号，否则调用方。`'sent'` 比对永远不成。
   * （真机曾表现为「发送失败："sent"」）。
   */
  private evalInPage(script: string): Promise<string> {
    return this.controller.runJavaScript(script).then((raw: string) => {
      const text: string = raw ?? '';
      if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
        try {
          return JSON.parse(text) as string;
        } catch (error) {
          return text;
        }
      }
      return text;
    });
  }

  private buildChromeProbeScript(): string {
    return `(() => {
  try {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let send = false;
    let current = '';
    try {
      const raw = window.localStorage.getItem('dsh.sessions.current');
      const parsed = raw === null ? null : JSON.parse(raw);
      current = parsed !== null && typeof parsed.sessionId === 'string' ? parsed.sessionId : '';
    } catch (error) {
      current = '';
    }
    if (current === '') { return '0'; }
    const buttons = document.querySelectorAll('[role="button"],button,[aria-label]');
    for (let i = 0; i < buttons.length; i += 1) {
      const el = buttons[i];
      const aria = el.getAttribute ? (el.getAttribute('aria-label') || '') : '';
      if (aria.indexOf('发送消息') >= 0) { send = true; }
    }
    let docked = false;
    const editors = document.querySelectorAll('[contenteditable="true"],[data-lexical-editor="true"],textarea');
    for (let i = 0; i < editors.length; i += 1) {
      const box = editors[i].getBoundingClientRect();
      if (box.width > 0 && box.height > 0 && box.top > vh * 0.5) { docked = true; break; }
    }
    let tabs = 0;
    const tabbed = document.querySelectorAll('[role="tab"],button,[role="button"]');
    for (let i = 0; i < tabbed.length; i += 1) {
      const text = String(tabbed[i].textContent || '').trim();
      if (text === '对话' || text === '轨迹') { tabs += 1; }
    }
    const session = send || docked || tabs >= 2 || document.querySelector('[class*="flowItem"]') !== null;
    if (!session) { return '0'; }
    // 会话里点开文档/文件后，主区变成 CodeMirror 编辑器标签，右上角正好是它的工具条
    // （刷新、自动换行、关闭…）；通话球悬在那上面会盖住按钮，所以编辑器可见时先让开。
    const editor = document.querySelector('.cm-editor,.cm-scroller,[class*="editorHeader"]');
    if (editor !== null) {
      const box = editor.getBoundingClientRect();
      if (box.width > 0 && box.height > 0) { return '0'; }
    }
    let node = document.elementFromPoint(vw - 44, 96);
    while (node !== null && node !== document.body) {
      const marker = String(node.className || '') + ' ' +
        String(node.getAttribute('role') || '') + ' ' +
        String(node.getAttribute('aria-modal') || '');
      const rect = node.getBoundingClientRect();
      const veil = /mask|backdrop|scrim/i.test(marker);
      const layer = /overlay|dialog|sheet|modal|drawer/i.test(marker);
      const fullPage = rect.width >= vw * 0.85 && rect.height >= vh * 0.85;
      const sheet = rect.width >= vw * 0.8 && /dialog|modal|sheet/i.test(marker);
      if (!veil && layer && (fullPage || sheet)) { return '0'; }
      node = node.parentElement;
    }
    return '1';
  } catch (error) {
    return '0';
  }
})()`;
  }

  /** 每 1.2 秒看一次当前是不是会话页；只影响入口显示，不影响通话本身。 */
  private startChromeWatch(): void {
    if (this.chromeTimer !== -1) {
      return;
    }
    this.chromeTimer = setInterval((): void => {
      this.probeChrome();
    }, 1200);
  }

  private probeChrome(): void {
    if (this.showOverlay || this.callVisible || this.remoteMode) {
      return;
    }
    const probeId: number = ++this.chromeProbeId;
    this.evalInPage(this.buildChromeProbeScript()).then((raw: string) => {
      if (probeId !== this.chromeProbeId) {
        return;
      }
      const shown: boolean = raw.trim() === '1';
      if (shown !== this.callEntryShown) {
        this.callEntryShown = shown;
      }
    }).catch(() => {
      // 页面还没就绪：下一轮再试。
    });
  }

  /** 每 1.5 秒看一次 DSH 的外观结论，决定原生浮层用浅色还是深色图标。*/
  private startThemeWatch(): void {
    if (this.themeTimer !== -1) {
      return;
    }
    this.themeTimer = setInterval((): void => {
      this.probeTheme();
    }, 1500);
  }

  private probeTheme(): void {
    const probeId: number = ++this.themeProbeId;
    this.evalInPage(THEME_PROBE_SCRIPT).then((raw: string) => {
      if (probeId !== this.themeProbeId) {
        return;
      }
      const dark: boolean = raw.trim() === '1';
      if (dark !== this.darkAppearance) {
        this.darkAppearance = dark;
      }
    }).catch(() => {
      // 页面还没就绪：下一轮再试。
    });
  }

  /**
   * 把球的位置与可用行程写进页面 `window.__dshBall`，方便用 CDP 核对拖动范围
   * （真机上 `onAreaChange` 报的内容区高度和整屏高度差很多，看不到数字没法判断）。
   */
  private publishBallRange(): void {
    const baseW: number = Math.max(this.overlayW, this.screenW);
    const baseH: number = Math.max(this.overlayH, this.screenH);
    const limitH: number = baseH > 0 ? baseH * 0.62 : 380;
    const maxY: number = Math.max(120, limitH - 52 - 8);
    const payload: string = `window.__dshBall=${JSON.stringify({
      overlayW: Math.round(this.overlayW), overlayH: Math.round(this.overlayH),
      screenW: Math.round(this.screenW), screenH: Math.round(this.screenH),
      limitH: Math.round(limitH), maxDown: Math.round(maxY), minUp: -46,
      ballX: Math.round(this.ballOffsetX), ballY: Math.round(this.ballOffsetY),
      gestures: this.ballGestureCount, rawY: this.lastRawY,
      fingerValid: this.ballFingerValid,
      baseW: Math.round(baseW),
    })}`;
    this.evalInPage(payload).catch(() => {
      // 页面还没就绪：忽略。
    });
  }

  /**
   * 把一段文字塞进 composer 并点发送。
   *
   * `e`document.execCommand('insertText')` 而不是直接改 `innerText`：React 的受控输入只
   * 真实 input 事件后更。state，直接改 DOM 会让发送出去的内容是空的（实测）。
   */
  /**
   * 直接把这一轮的文本发给会话（不。composer）。
   *
   * 早期版本是「往输入框里插文。+ 点发送按钮」，但输入框。**Lexical 编辑。*。
   * `execCommand('selectAll')`/`innerHTML` 都清不掉已有草稿，残留会和新的句子拼在一起；
   * 而且插文本会让输入框拿焦点、顶出软键盘和输入法语音助手（真机上「小艺」跳出来的原因）。
   * 现在改成用页面自带的会话接口：`localStorage['dsh.sessions.current']` 里有当前 sessionId =
   * `POST /api/session/prompt` 就是页面点击发送时走的那条请求（抓包确认）。
   *
   * 用同。XHR 是为了让 `runJavaScript` 能直接拿到状态码：返回。Promise 在这个桥上没。
   * await 语义，异。fetch 只能拿回 'started'。
   */
  /**
   * 首页 。会话视图的稳定路径：点侧栏里一。*真实会话**（跳过列表第一行的「新会话」）。
   *
   * 踩过的坑。
   * - 侧栏「新建会话」按。`.click()` 之后真机上什么都不发生，面板会一直判「没有打开的会话」。
   * - `[class*="sessionRow"]` 的第一项是「新会话」入口，点它反而回到首页。
   * - 侧栏收起时行元素 x 是负值（被移出可视区），。`.click()` 仍然有效，不用先展开侧栏。
   */
  private buildOpenSessionRowScript(): string {
    return `(() => {
      const rows = Array.prototype.slice.call(document.querySelectorAll('[class*="sessionRow"]'));
      if (rows.length === 0) { return 'no-row'; }
      const real = rows.filter((n) => {
        const t = (n.innerText || '').replace(/\\s+/g, ' ').trim();
        return t.length > 0 && t !== '新会话';
      });
      const row = real.length > 0 ? real[0] : (rows.length > 1 ? rows[1] : null);
      if (!row) { return 'no-session'; }
      const inner = row.querySelector('[role="button"]') || row;
      inner.click();
      // 点会话行会让 composer 拿到焦点，把软键盘顶出来：语音通话用不到键盘，
      // 而且键盘弹起会盖住面板。点完立刻把焦点还回去（真机反馈「第一次点说话总弹键盘」）。
      try {
        const active = document.activeElement;
        if (active && typeof active.blur === 'function') { active.blur(); }
        if (document.body && typeof document.body.focus === 'function') { document.body.focus(); }
        if (window.getSelection) { window.getSelection().removeAllRanges(); }
      } catch (error) { /* 忽略：焦点操作失败不影响通话 */ }
      return 'clicked';
    })()`;
  }

  /** 把页面里的焦点收掉，避免软键盘被顶出来（语音通话全程不需要键盘）。*/
  private buildBlurScript(): string {
    return `(() => {
      try {
        const active = document.activeElement;
        if (active && typeof active.blur === 'function') { active.blur(); }
        if (document.body && typeof document.body.focus === 'function') { document.body.focus(); }
        if (window.getSelection) { window.getSelection().removeAllRanges(); }
        return 'blurred';
      } catch (error) {
        return 'blur-failed';
      }
    })()`;
  }

  private buildSendScript(text: string): string {
    const literal: string = JSON.stringify(text);
    return `(() => {
      // 一律按 dsh.sessions.current 里记的会话 id 用 XHR 直发，不碰输入框。
      // 早前空会话走「写输入框 + 点发送」，代价是 focus 会把软键盘顶出来（真机反馈），
      // 而且写完 DOM 异步更新、读回容易误判。实测点「新建会话」后 current 会立刻指向新会话，
      // 空会话直发也能正确落进新会话并在页面上渲染出问答，所以输入框那条路彻底不用了。
      let sessionId = '';
      try {
        const raw = localStorage.getItem('dsh.sessions.current');
        if (raw) { sessionId = (JSON.parse(raw) || {}).sessionId || ''; }
      } catch (error) { return 'bad-session'; }
      if (!sessionId) return 'no-session';
      const uuid = () => (window.crypto && window.crypto.randomUUID) ? window.crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0; const v = c === 'x' ? r : (r & 0x3) | 0x8; return v.toString(16);
          });
      const body = {
        type: 'client-request',
        rpcId: uuid(),
        method: 'session/prompt',
        payload: {
          args: {
            request: {
              requestId: uuid(),
              sessionId: sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: ${literal} }],
              clientTimeZone: 'Asia/Shanghai'
            }
          }
        }
      };
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/session/prompt', false);
        xhr.setRequestHeader('content-type', 'application/json');
        xhr.send(JSON.stringify(body));
        if (xhr.status >= 200 && xhr.status < 300) { return 'sent'; }
        return 'http-' + xhr.status + ':' + (xhr.responseText || '').slice(0, 120);
      } catch (error) {
        return 'xhr-failed:' + (error && error.message ? error.message : 'unknown');
      }
    })()`;
  }

  /** 读回输入框当前内容（保留：真机排查「字到底写没写进去」时用得上）。*/
  private buildComposerTextScript(): string {
    return `(() => {
      const ed = document.querySelector('[contenteditable="true"]');
      if (!ed) { return JSON.stringify({ text: '', missing: true }); }
      return JSON.stringify({ text: (ed.innerText || '').trim() });
    })()`;
  }

  /**
   * 把这一轮文本发出去：按 `dsh.sessions.current` 用同步 XHR 直发 `/api/session/prompt`。
   *
   * 为什么不写输入框：写输入框要先 focus，真机上会把软键盘顶出来（用户反馈「语音录入阶段就弹键盘」）；
   * 而且 Lexical 写完 DOM 是异步的，读回容易误判。实测空会话（刚点「新建会话」）直发也能落进新会话
   * 并在页面上渲染出问答，所以只留这一条路。
   */
  private async sendTurn(text: string): Promise<string> {
    // 一律 XHR 直发（见 buildSendScript 的注释）：不再碰页面输入框，也就不会把软键盘顶出来。
    return this.evalInPage(this.buildSendScript(text));
  }

  /**
   * 云端识别一条录音（DeepSeek ASR，账号代付）。
   *
   * 为什么走页面：账。token 只存在引擎里，取 token 与调用都。Host 侧完成，
   * 页面只把「录音文件路径」交。`/_ohos/speech/cloud-asr`（同源、同。XHR），
   * `eNode 侧读文件、套 WAV 头、带 `x-dsh-auth-token` 转发。失败时调用方回退离线识别拼在
   */
  private buildCloudRecognizeScript(path: string): string {
    const literal: string = JSON.stringify(path);
    return `(() => {
      try {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/_ohos/speech/cloud-asr', false);
        xhr.setRequestHeader('content-type', 'application/json');
        xhr.send(JSON.stringify({ path: ${literal} }));
        return xhr.responseText || '';
      } catch (error) {
        return JSON.stringify({ ok: false, error: { code: 'xhr', message: String(error && error.message ? error.message : error) } });
      }
    })()`;
  }

  /**
   * 读当前会话最后一条助手消息。
   *
   * 会话 DOM：`[class*="_column"]` 下若。`[class*="flowItem"]`；用户那侧的条目里含
   * `[class*="userRow"]`，助手的条目。markdown 正文。`深度求索中` 出现即仍在生成。
   */
  private buildReadScript(): string {
    return `(() => {
      // 会话条目。class 每次构建都会换哈希前缀，所以先按稳定的语义片段找：
      // flowItem 是消息条目，userRow 只在用户那侧出现。找不到时再退回旧。_column 容器。
      let items = Array.from(document.querySelectorAll('[class*="flowItem"]'));
      if (items.length === 0) {
        const col = document.querySelector('[class*="_column"]');
        if (col) { items = Array.from(col.children); }
      }
      if (items.length === 0) {
        // 空会话（刚点「新建会话」）和首页长得一样：都沿用 hero 布局、都带「选择工作区 /
        // 标准模式」按钮，localStorage 里的 sessionId 也还是上一段的（实测点「新建会话」
        // 之后 dsh.sessions.current 不变）。所以这里不区分首页/空白会话，一律当成「可以发」：
        // 发送那一步对空会话走输入框，由页面自己决定落到哪个会话。
        // 之前把这种情况判成「没有会话」并去点侧栏旧会话行，结果新会话的第一轮消息被发进了
        // 上一段对话（真机反馈「新会话第一轮就不正经回复」）。
        const composer = document.querySelector('[contenteditable="true"]');
        if (composer) {
          return JSON.stringify({ state: 'empty-session', reply: '', items: 0 });
        }
        return JSON.stringify({ state: 'no-column', reply: '', items: 0 });
      }
      // 尾部还有「本轮费。。¥0.005 + 未定价用。/ 16:09 / 已完成，用时 2秒」这类条目，
      // 直接取最后一条会拿到费用行；按噪音正则跳过它们再取。
      const noise = /(本轮费用|深度求索中|已完成|^\\s*\\d{1,2}:\\d{2}\\s*$)/;
      // 有些轮次会在消息之间插一条「上下文注入」条目（Time sampled while preparing turn …）。
      // 这种条目没有实际回答，被当成回复就会「只朗读上下文注入」。按行剥掉注入行，
      // 剥完不剩东西就跳过该条目，继续往前找真正的回答。
      const injected = /^(Time sampled while preparing|Browser time zone for this request|Elapsed since|Current runtime context|Current working directory|Current DSH file policy|Approval prompts are disabled|\\[memsearch\\]|上下文注入|已注入的上下文|[Tt]ime-context|[Rr]untime-context|context)/;
      // 注入条目在折叠状态下正文是空的，页面上只剩一个来源标签（真机里读到的就是 12 个字符的
      // 「time-context」，TTS 于是用英文念了一句 time context）。这类条目一律不算回复。
      const labelOnly = /^([Tt]ime-context|[Rr]untime-context|context|上下文注入)$/;
      // 页面上还有「运行中 / 思考 / 提问 / 等待回答 / 网页搜索」这类**过程状态行**。它们不是回答，
      // 但会作为最后一条条目出现（真机反馈「出错了，没有等到回复」，实际读到的是状态行）。
      const statusLine = /^(运行中|运行|思考|提问|等待回答|网页搜索|网页检索|已完成|已取消|进度|耗时)$/;
      const cleanOf = (raw) => {
        const lines = raw.split('\\n');
        const kept = [];
        for (let k = 0; k < lines.length; k++) {
          const line = lines[k].trim();
          if (line.length === 0) continue;
          if (injected.test(line)) continue;
          if (statusLine.test(line)) continue;
          kept.push(line);
        }
        return kept.join('\\n').trim();
      };
      // 一条助手轮次渲染完之后，末尾会追加一条「本轮费用 ≈ ¥0 + 未定价用量 / 16:30」的页脚
      // （内含 [class*="timeEnd"]）。页脚出现 = 这条回复已经定型。在此之前读到的文字可能只是
      // **思考过程**（真机反馈「只朗读了部分思考内容，真正的回复却没念」），所以先用页脚定位，
      // 再从页脚往前找正文。
      const rawOf = (item) => (item.innerText || '');
      const isFooter = (item) => {
        const t = rawOf(item);
        if (/本轮费用|未定价用量/.test(t)) { return true; }
        return item.querySelector('[class*="timeEnd"]') !== null;
      };
      // 思考块：有的轮次把推理渲染成独立条目（首行是「思考」/「推理」，或折在 details>summary 里），
      // 正文和回答长得一样，直接念就成了「只念了思考」。
      const isReasoning = (item) => {
        const t = rawOf(item).replace(/^\\s+/, '');
        if (t.indexOf('思考') === 0 || t.indexOf('推理') === 0) { return true; }
        if (item.querySelector('[class*="hink"],[class*="eason"],[class*="hought"]') !== null) { return true; }
        const det = item.querySelector('details');
        if (det !== null) {
          const sum = det.querySelector('summary');
          if (sum !== null && /思考|推理|reason/i.test(sum.innerText || '')) { return true; }
        }
        return false;
      };
      let footerAt = -1;
      for (let i = items.length - 1; i >= 0; i--) {
        if (isFooter(items[i])) { footerAt = i; break; }
      }
      const settled = footerAt >= 0;
      let reply = '';
      for (let i = (settled ? footerAt - 1 : items.length - 1); i >= 0; i--) {
        const item = items[i];
        if (item.querySelector('[class*="userRow"]')) continue;
        if (isReasoning(item)) continue;
        const text = cleanOf(rawOf(item));
        if (text.length < 2) continue;
        if (labelOnly.test(text)) continue;
        if (noise.test(text)) continue;
        reply = text; break;
      }
      return JSON.stringify({ state: settled ? 'done' : 'thinking', reply: reply, items: items.length });
    })()`;
  }

  /**
   * 轮询页面，等本轮助手回复落地（`state === 'done'` 且正文与基线不同）。
   *
   * 为什么要基线：上一轮的回复还在页面上，发完新消息的头一两秒里最后一条助手条目仍。
   * 旧内容，只有它变了才说明本轮答复到了。
   */
  private async waitForReply(timeoutMs: number, baseline: string, baselineItems: number): Promise<string> {
    const deadline: number = Date.now() + timeoutMs;
    // 「深度求索中」这种字样会残留在被折叠/离屏的容器里，只看它会把已经到达的回复判成
    // 「还在生成」。改成看「回复文本连续两次读到一样」：新条目落地后先渲染、再稳定。
    let candidate: string = '';
    // 超时也要把「已经看到过的最后一条真实回复」交出去：一轮长任务（联网搜索、长思考）
    // 经常超过等待窗口，旧实现直接报「没有等到回复」，可页面上其实早就有正文了。
    let last: string = '';
    while (Date.now() < deadline) {
      await this.sleep(1000);
      let raw: string = '';
      try {
        raw = await this.evalInPage(this.buildReadScript());
      } catch (error) {
        continue;
      }
      let parsed: PageReplyState | null = null;
      try {
        parsed = JSON.parse(raw) as PageReplyState;
      } catch (error) {
        parsed = null;
      }
      if (parsed === null) {
        continue;
      }
      const reply: string = parsed.reply ?? '';
      const items: number = parsed.items ?? 0;
      // 条目数也要涨：只看「回复变了」会在上一轮还没渲染完时抢跑。
      if (reply.length === 0 || reply === baseline || items <= baselineItems) {
        candidate = '';
        continue;
      }
      last = reply;
      // 必须等这一轮真正结束（页脚 / 花费行出现，读取脚本给出 state=done）才收下正文：
      // 只看「两次读到一样」会在模型中途停顿 1~2 秒时把半句话当最终回复，朗读就只有半截
      // （真机反馈 2026-11-25：问一句天气，只念了前 8 秒）。
      if (parsed.state !== 'done') {
        candidate = '';
        continue;
      }
      if (reply === candidate) {
        return reply;
      }
      candidate = reply;
    }
    return last;
  }

  /**
   * 一轮半双工通话：录。。识别 。注入并发。。等回。。朗读。
   * 任一步失败就停在 `error` 状态并把原因显示在面板上。
   */
  /** 这一轮是否还该继续（用户点过「挂断」就为 false）。*/
  private liveTurn(turnId: number): boolean {
    return turnId === this.callTurnId;
  }

  private async runCallTurn(): Promise<void> {
    // 朗读中也允许直接再说话：相当于「打断它、接着说」（用户要求「不要等念完才能继续」）。
    if (this.callState !== 'idle' && this.callState !== 'error' && this.callState !== 'speaking') {
      return;
    }
    // 全双工优先：一个循环里连续听/说，直到挂断。字幕、半双工都是它之外的降级路径。
    const early: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const earlySettings: VoiceSettings = readVoiceSettings(early);
    if (earlySettings.duplex === 'on') {
      await this.runDuplexCall();
      return;
    }
    // 实时字幕模式走另一条采集链路：麦克风一直读、边说边显字，停顿后自动发送。
    // 半双工那条（录完 → 整段识别）在这里直接跳过，两者互斥。
    if (earlySettings.caption === 'on') {
      await this.runLiveCallTurn();
      return;
    }
    const turnId: number = ++this.callTurnId;
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    // 先掐掉上一轮还在念的回复：否则麦克风会把喇叭里的声音录进去，音频焦点也会打架。
    await HostCapabilities.stopSpeakForCall(context);
    if (!this.liveTurn(turnId)) {
      return;
    }
    this.callTranscript = '';
    this.callReply = '';
    this.callCloudNote = '';
    this.callSource = '';
    // 空白会话/首页的输入框会被页面自己自动聚焦，真机上表现为「刚点说话就把软键盘顶出来」。
    // 录音前先把页面焦点收掉——语音通话全程用不到键盘。
    try {
      await this.evalInPage(this.buildBlurScript());
    } catch (error) {
      // 收不掉也不影响录音。
    }
    this.callState = 'listening';
    this.callStatus = '正在听你说…（说完停一下自动结束，最长 30 秒）';
    // 语音设置：停顿档位决定「静音多久算说完」，识别/朗读来源也在里面。
    const settings: VoiceSettings = readVoiceSettings(context);
    // 先开录、再准备会话：会话探测/打开可能要几百毫秒到几秒，放在录音之前会把用户开口的
    // 头几个字整段丢掉（真机反馈「识别前边的拾音会缺失好几秒」）。录音在宿主侧跑，页面这边
    // 同时去开会话，两边并行。
    const recording = HostCapabilities.recordForCall(context, 30000, pauseSilenceMs(settings.pause), settings.mic);
    // 首页没有会话视图时，自动打开最近的会话：让用户「先去点会话、再回来点说话」太别扭（真机踩过）。
    let sessionReady: boolean = false;
    try {
      const probe: string = await this.evalInPage(this.buildReadScript());
      const probeState: string = (JSON.parse(probe) as PageReplyState).state ?? '';
      sessionReady = probeState !== 'no-column';
      if (!sessionReady) {
        const opened: string = await this.evalInPage(this.buildOpenSessionRowScript());
        if (opened === 'clicked') {
          for (let i = 0; i < 24; i++) {
            await this.sleep(250);
            const again: string = await this.evalInPage(this.buildReadScript());
            const nextState: string = (JSON.parse(again) as PageReplyState).state ?? '';
            if (nextState !== 'no-column') {
              sessionReady = true;
              break;
            }
          }
        } else {
          sessionReady = false;
        }
      }
    } catch (error) {
      sessionReady = false;
    }
    // 会话视图刚渲染完时 composer 可能又被自动聚焦（软键盘弹起来盖住面板），再收一次焦点。
    try {
      await this.evalInPage(this.buildBlurScript());
    } catch (error) {
      // 收不掉也不影响通话。
    }
    const recorded = await recording;
    if (!this.liveTurn(turnId)) {
      return;
    }
    if (!sessionReady) {
      this.callState = 'error';
      this.callStatus = '没能打开会话：先在 DSH 里手动点开一个会话，再点「说话」';
      return;
    }
    if (!recorded.ok || recorded.path === undefined) {
      this.callState = 'error';
      this.callStatus = `录音失败：${recorded.error ?? '没有拿到音频'}`;
      return;
    }
    this.callState = 'recognizing';
    const stopNote: string = recorded.stopReason === 'empty' ? '没听到声音 · '
      : recorded.stopReason === 'max' ? '到 30 秒上限 · ' : '';
    // 用户明确要求「输入源的显示别一闪而过」：把这一轮真正用的麦克风常驻到面板上。
    const micLabel: string = recorded.input === 'bluetooth' ? '蓝牙麦'
      : (recorded.input === 'phone-fallback' ? '手机麦 · 蓝牙没声' : '手机麦');
    this.callSource =
      `${micLabel} · ${((recorded.durationMs ?? 0) / 1000).toFixed(1)} 秒 · 峰值 ${recorded.peak ?? 0}`;
    const audioDetail: string =
      `${stopNote}${((recorded.durationMs ?? 0) / 1000).toFixed(1)}s · ${recorded.bytes ?? 0}B · 采样 ${recorded.sampleRate ?? 0}Hz · 峰值 ${recorded.peak ?? 0} · 来源 ${recorded.input ?? ''}`;
    // 云端优先：离线引擎的中文准确率有上限（同一段录音稳定错在同样的词），云。DeepSeek ASR
    // 由账号代付、约 1 秒出结果；拿不到文本再回退离线识别，保证离线也能用。
    // 语音设置里选「系统离线」时直接跳过云端，省掉一次必然失败的往返。
    let text: string = '';
    let engineNote: string = '';
    if (settings.recognizer === 'system') {
      engineNote = '离线（设置：系统离线）';
    } else {
      this.callStatus = `正在识别（云端）…（${audioDetail}）`;
      engineNote = '云端';
      try {
        const raw: string = await this.evalInPage(this.buildCloudRecognizeScript(recorded.path));
        const cloud: CloudRecognizeReply = raw === '' ? {} : (JSON.parse(raw) as CloudRecognizeReply);
        if (cloud.ok === true && (cloud.text ?? '').trim() !== '') {
          text = (cloud.text ?? '').trim();
          engineNote = `云端（${cloud.provider ?? 'deepseek'}）`;
          this.callCloudNote = '';
        } else {
          const code: string = cloud.error?.code ?? 'unknown';
          const detail: string = cloud.error?.message ?? '未返回文本';
          engineNote = `离线（云端不可用：${detail}）`;
          this.callCloudNote = `云端识别失败：${code} · ${detail}`;
        }
      } catch (error) {
        engineNote = '离线（云端调用失败）';
        this.callCloudNote = '云端识别失败：页面调用异常（详见 hilog）';
      }
    }
    if (text === '') {
      this.callStatus = `正在识别（离线）…（${audioDetail}）`;
      const recognized = await HostCapabilities.recognizeForCall(context, recorded.path);
      text = (recognized.text ?? '').trim();
      if (text === '') {
        this.callState = 'error';
        this.callStatus = '没听清，再说一次（靠近手机、说完整一句）';
        return;
      }
      if (!recognized.ok) {
        this.callState = 'error';
        this.callStatus = `识别失败：${recognized.error ?? '未知原因'}`;
        return;
      }
    }
    await this.finishTurn(turnId, context, text, settings, engineNote);
  }

  /**
   * 把一句话送进会话、等回复、朗读回复（半双工与流式字幕两条路共用）。
   *
   * `engineNote` 只用于状态行，说明这段文本是云端识别还是离线的。
   */
  /**
   * 把一句话送进会话并等回复，返回回复正文（失败返回空串并把原因写到面板）。
   *
   * 半双工、流式字幕、全双工三条路共用这一段：它们的区别只在「怎么拿到这句话」和
   * 「怎么把回复念出来」。
   */
  /** 发送结果：`ok` 表示已受理，`baseline/baselineItems` 用来判断「回复是不是这一轮的」。*/
  /** 等回复期间用户又说了话：`followup` 非空表示有新的一句要追加。*/

  /**
   * 只发不等：把文本送进会话，记下「本轮回复」的基线。
   */
  private async sendTextOnly(turnId: number, text: string, engineNote: string): Promise<SendBaseline> {
    const result: SendBaseline = { ok: false, baseline: '', items: 0 };
    this.callTranscript = text;
    this.callState = 'sending';
    this.callStatus = `正在发送给 DSH…（识别：${engineNote}）`;
    if (!this.liveTurn(turnId)) {
      return result;
    }
    // 发之前记下页面上已有的最后一条回复与条目数，作为「本轮答复是否到了」的基线。
    try {
      const before: string = await this.evalInPage(this.buildReadScript());
      const parsedBefore: PageReplyState = JSON.parse(before) as PageReplyState;
      result.baseline = parsedBefore.reply ?? '';
      result.items = parsedBefore.items ?? 0;
    } catch (error) {
      result.baseline = '';
      result.items = 0;
    }
    let sent: string = '';
    try {
      sent = await this.sendTurn(text);
    } catch (error) {
      const failed: BusinessError = error as BusinessError;
      sent = failed.message;
    }
    if (sent !== 'sent') {
      this.callState = 'error';
      this.callStatus = `发送失败：${sent}`;
      return result;
    }
    result.ok = true;
    return result;
  }

  private async sendAndWait(turnId: number, context: common.UIAbilityContext, text: string,
    engineNote: string): Promise<string> {
    const sent: SendBaseline = await this.sendTextOnly(turnId, text, engineNote);
    if (!sent.ok) {
      return '';
    }
    this.callState = 'waiting';
    this.callStatus = '等待 DSH 回复…';
    const reply: string = await this.waitForReply(240000, sent.baseline, sent.items);
    if (!this.liveTurn(turnId)) {
      return '';
    }
    if (reply === '') {
      this.callState = 'error';
      this.callStatus = '没有等到回复（可到会话页查看）';
      return '';
    }
    this.callReply = reply;
    return reply;
  }

  /**
   * 全双工专用：等回复的同时继续盯着麦克风。
   *
   * 用户反馈（m16451）：DSH Go 里「停顿后再说」是在同一轮里继续追加，而我们的旧实现一旦
   * 进入等待模型状态就听不进话。这里每 250ms 看一次字幕快照，用户又说完整一句就立刻返回
   * `followup`，由调用方立即发出去（DSH 的 `mode=queue` 会排队处理）。
   */
  private async waitReplyOrFollowup(turnId: number, baseline: string, items: number,
    silenceMs: number): Promise<ReplyOrFollowup> {
    const outcome: ReplyOrFollowup = { reply: '', followup: '' };
    const deadline: number = Date.now() + 240000;
    let candidate: string = '';
    let last: string = '';
    let live: string = '';
    while (Date.now() < deadline) {
      await this.sleep(250);
      if (!this.liveTurn(turnId)) {
        return outcome;
      }
      // 1) 用户又说了完整一句？立刻交回去先发出去。
      try {
        const rawSnap: string = await HostCapabilities.captionSnapshotForCall();
        const snap: CaptionSnapshot = rawSnap === '' ? {} : (JSON.parse(rawSnap) as CaptionSnapshot);
        const heard: string = (snap.text ?? '').trim();
        if (heard !== '') {
          live = heard;
          this.callTranscript = heard;
        }
        if ((snap.voicedMs ?? 0) >= 400 && (snap.silenceMs ?? 0) >= silenceMs && live.length >= 2) {
          const tookRaw: string = await HostCapabilities.captionTakeForCall();
          const took: string = ((JSON.parse(tookRaw) as CaptionTakeReply).text ?? '').trim();
          if (took !== '') {
            outcome.followup = took;
            return outcome;
          }
        }
      } catch (error) {
        // 字幕快照失败不影响等回复。
      }
      // 2) 回复到了？
      let parsed: PageReplyState | null = null;
      try {
        const raw: string = await this.evalInPage(this.buildReadScript());
        parsed = raw === '' ? null : (JSON.parse(raw) as PageReplyState);
      } catch (error) {
        parsed = null;
      }
      if (parsed !== null) {
        const reply: string = parsed.reply ?? '';
        const got: number = parsed.items ?? 0;
        if (reply.length > 0 && reply !== baseline && got > items) {
          last = reply;
          // 同 `waitForReply`：要等这一轮定型（页脚出现）才收，否则会把半句话念出去。
          if (parsed.state !== 'done') {
            candidate = '';
          } else if (reply === candidate) {
            outcome.reply = reply;
            return outcome;
          } else {
            candidate = reply;
          }
        } else {
          candidate = '';
        }
      }
      if (live !== '') {
        this.callStatus = '等 DSH 回复…（你可以接着说，我会追加）';
      }
    }
    outcome.reply = last;
    return outcome;
  }

  private async finishTurn(turnId: number, context: common.UIAbilityContext, text: string,
    settings: VoiceSettings, engineNote: string): Promise<void> {
    const reply: string = await this.sendAndWait(turnId, context, text, engineNote);
    if (reply === '') {
      return;
    }
    this.callState = 'speaking';
    const speakText: string = reply.length > 1200 ? reply.slice(0, 1200) : reply;
    // 朗读来源由语音设置决定：系统 TTS（离线、立刻出声）或云端合成（阿里云百炼，音色好听但要等）。
    await this.playReply(context, speakText, turnId, settings.voice === 'cloud');
    if (!this.liveTurn(turnId)) {
      return;
    }
    this.callState = 'idle';
    this.callStatus = '说完了，点「说话」继续';
  }

  /**
   * 流式字幕模式的一轮通话：边说边显字，停顿够久就自动结束并发送。
   *
   * 和半双工的区别只在采集：半双工是「录完 → 整段识别」，这里麦克风一直读、640B/20ms
   * 喂给识别引擎，字幕随 partial 结果实时刷新；结束后拿累计文本走同一条发送/朗读链路。
   */
  private async runLiveCallTurn(): Promise<void> {
    if (this.callState !== 'idle' && this.callState !== 'error' && this.callState !== 'speaking') {
      return;
    }
    const turnId: number = ++this.callTurnId;
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    await HostCapabilities.stopSpeakForCall(context);
    if (!this.liveTurn(turnId)) {
      return;
    }
    this.callTranscript = '';
    this.callReply = '';
    this.callCloudNote = '';
    this.callSource = '';
    try {
      await this.evalInPage(this.buildBlurScript());
    } catch (error) {
      // 收不掉也不影响录音。
    }
    const settings: VoiceSettings = readVoiceSettings(context);
    const silenceMs: number = pauseSilenceMs(settings.pause);
    this.callState = 'listening';
    this.callStatus = '正在听你说…（边说边显字，停顿后自动发送）';
    const started: string = await HostCapabilities.startCaptionForCall(context, JSON.stringify({ mic: settings.mic }));
    if (started !== 'ok') {
      this.callState = 'error';
      this.callStatus = started === 'mic-denied' ? '没有麦克风权限' : `字幕启动失败：${started}`;
      return;
    }
    let waited: number = 0;
    while (this.liveTurn(turnId)) {
      await this.sleep(250);
      waited += 250;
      const raw: string = await HostCapabilities.captionSnapshotForCall();
      const snap: CaptionSnapshot = raw === '' ? {} : (JSON.parse(raw) as CaptionSnapshot);
      const live: string = (snap.text ?? '').trim();
      if (live !== '') {
        this.callTranscript = live;
      }
      this.callSource = `字幕中 · 峰值 ${snap.peak ?? 0}`;
      // 说过话之后静音够久就算说完（和半双工的停顿档位同一个口径）。
      if ((snap.voicedMs ?? 0) >= 400 && (snap.silenceMs ?? 0) >= silenceMs) {
        break;
      }
      // 8 秒内一句人声都没听到：与其让用户对着屏幕等满 30 秒，不如直接说「没听清」。
      if (waited >= 8000 && (snap.voicedMs ?? 0) === 0) {
        break;
      }
      if (waited >= 30000) {
        break;
      }
    }
    const stoppedRaw: string = await HostCapabilities.stopCaptionForCall();
    let finalText: string = '';
    try {
      finalText = ((JSON.parse(stoppedRaw) as CaptionStopReply).text ?? '').trim();
    } catch (error) {
      finalText = this.callTranscript.trim();
    }
    if (!this.liveTurn(turnId)) {
      return;
    }
    if (finalText === '') {
      this.callState = 'error';
      this.callStatus = '没听清，再说一次（靠近手机、说完整一句）';
      return;
    }
    this.callSource = `流式字幕 · ${(waited / 1000).toFixed(1)} 秒`;
    await this.finishTurn(turnId, context, finalText, settings, '流式字幕');
  }

  /**
   * 朗读一段回复：云端合成优先（若设置里选了），失败或没选就回退系统 TTS。
   *
   * 云端朗读的播放发生在页面里（页面里的 `Audio` 才能直接吃同源音频流），所以这里
   * 做三件事：让页面发起合成 → 轮询合成结果 → 播完后轮询播放状态，直到播完或被打断。
   */
  /**
   * 挑出「念得出来」的字符：中日韩/拉丁/数字/空白与中英标点，其余（表情、符号、
   * 代理对、Markdown 记号）一律换成空格。
   *
   * ArkTS 里没有 `\p{L}` 这种属性转义，也避免用 `u` 标志的正则，所以逐码点过滤。
   */
  private speakableOf(text: string): string {
    const stripped: string = text.replace(/```[\s\S]*?```/g, ' ');
    let out: string = '';
    for (let i = 0; i < stripped.length; i++) {
      const code: number = stripped.charCodeAt(i);
      const high: boolean = code >= 0xD800 && code <= 0xDBFF;
      const low: boolean = code >= 0xDC00 && code <= 0xDFFF;
      if (high || low) {
        out += ' ';
        continue;
      }
      const ascii: boolean = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
      const cjk: boolean = (code >= 0x4E00 && code <= 0x9FFF) || (code >= 0x3400 && code <= 0x4DBF);
      const kana: boolean = (code >= 0x3040 && code <= 0x30FF) || (code >= 0xAC00 && code <= 0xD7AF);
      const punct: boolean = (code >= 0x3000 && code <= 0x303F) || (code >= 0xFF00 && code <= 0xFFEF);
      const space: boolean = code === 0x20 || code === 0x0A || code === 0x09;
      out += (ascii || cjk || kana || punct || space) ? stripped.charAt(i) : ' ';
    }
    return out.replace(/[*_`#>~|]/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
  }

  private async playReply(context: common.UIAbilityContext, text: string, turnId: number, useCloud: boolean): Promise<void> {
    // 模型偶尔只回一个表情（😄 / 👌）。这种文本云端一定回 400、系统 TTS 也念不出东西，
    // 真机上表现为「红字报云端合成失败」——用户看到的就是这个。先把可朗读的字挑出来，
    // 一个都没有就静默跳过，不报错、不朗读。
    const speakable: string = this.speakableOf(text);
    if (speakable === '') {
      this.callStatus = '回复里只有表情或符号，跳过朗读';
      this.callCloudNote = '';
      return;
    }
    if (useCloud) {
      this.callStatus = '正在合成云端语音…';
      try {
        await this.evalInPage(this.buildCloudTtsScript(speakable));
        let url: string = '';
        let cloudError: string = '';
        let cloudCode: string = '';
        // CosyVoice 合成速度约 8 字/秒（200 字≈25 秒），长回复要分几十秒才回来，等 2 分钟。
        for (let i = 0; i < 400; i++) {
          await this.sleep(300);
          if (!this.liveTurn(turnId)) {
            return;
          }
          const raw: string = await this.evalInPage(this.buildCloudTtsStateScript());
          const state: CloudTtsState = raw === '' ? {} : (JSON.parse(raw) as CloudTtsState);
          if (state.state === 'ready') {
            url = state.url ?? '';
            break;
          }
          if (state.state === 'error') {
            cloudError = state.error ?? '未知原因';
            cloudCode = state.code ?? '';
            break;
          }
          if (i % 10 === 9) {
            this.callStatus = `正在合成云端语音…（已等 ${Math.round((i + 1) * 0.3)} 秒，长回复会久一点）`;
          }
        }
        if (url !== '') {
          const started: string = await this.evalInPage(this.buildPlayAudioScript(url));
          if (started === 'playing') {
            this.callStatus = '正在朗读回复…';
            for (let i = 0; i < 1200; i++) {
              await this.sleep(250);
              if (!this.liveTurn(turnId)) {
                await this.evalInPage(this.buildStopAudioScript());
                return;
              }
              const raw: string = await this.evalInPage(this.buildSpeakStateScript());
              const state: SpeakPlaybackState = raw === '' ? {} : (JSON.parse(raw) as SpeakPlaybackState);
              if (state.done === true) {
                return;
              }
              if ((state.error ?? '') !== '') {
                this.callStatus = `云端播放失败：${state.error ?? ''}，改用手机朗读`;
                this.callCloudNote = `云端朗读失败：${state.error ?? ''}`;
                break;
              }
            }
            return;
          }
        }
        if (cloudError !== '') {
          if (cloudCode === 'speech/no-speakable-text') {
            this.callStatus = '回复里只有表情或符号，跳过朗读';
            this.callCloudNote = '';
            return;
          }
          this.callStatus = `云端合成失败：${cloudError}，改用手机朗读`;
          this.callCloudNote = `云端朗读失败：${cloudError}`;
        } else {
          this.callStatus = '云端合成超时，改用手机朗读';
          this.callCloudNote = '云端朗读失败：合成超时（120 秒无结果）';
        }
      } catch (error) {
        const failed: BusinessError = error as BusinessError;
        this.callStatus = `云端朗读出错：${failed.message}，改用手机朗读`;
        this.callCloudNote = `云端朗读失败：${failed.message}`;
      }
      if (!this.liveTurn(turnId)) {
        return;
      }
    }
    this.callStatus = '正在朗读回复…';
    const spoken = await HostCapabilities.speakForCall(context, speakable);
    // 引擎的 onComplete 会提前报（实测 143 字在 +1.4s 就说完成，真实朗读约 30s），
    // 所以按字数估算的时长把「朗读中」保持住，别让用户以为读完了去点「说话」把它掐断。
    const waitMs: number = spoken.estimateMs !== undefined ? spoken.estimateMs : 3000;
    await this.sleep(waitMs);
  }

  /** 云端合成任务（页面里跑异步 fetch，结果落到 `window.__dshTts`）。*/
  /**
   * 让页面发起云端合成并等结果，返回落盘文件名（`tts-xxx.wav`），失败返回空串。
   *
   * 返回的是**文件名**而不是 URL：全双工里音频由宿主自己播（`speech.playFile`），
   * 宿主只认沙箱路径，文件就在 `<files>/runtime/` 下。
   */
  private async synthCloud(turnId: number, speakable: string): Promise<string> {
    this.callStatus = '正在合成云端语音…';
    try {
      await this.evalInPage(this.buildCloudTtsScript(speakable));
      let id: string = '';
      let cloudError: string = '';
      let cloudCode: string = '';
      // CosyVoice 合成速度约 8 字/秒（200 字≈25 秒），长回复要分几十秒才回来，等 2 分钟。
      for (let i = 0; i < 400; i++) {
        await this.sleep(300);
        if (!this.liveTurn(turnId)) {
          return '';
        }
        const raw: string = await this.evalInPage(this.buildCloudTtsStateScript());
        const state: CloudTtsState = raw === '' ? {} : (JSON.parse(raw) as CloudTtsState);
        if (state.state === 'ready') {
          id = state.id ?? '';
          if (id === '') {
            cloudError = '合成结果没有文件名';
          }
          break;
        }
        if (state.state === 'error') {
          cloudError = state.error ?? '未知原因';
          cloudCode = state.code ?? '';
          break;
        }
        if (i % 10 === 9) {
          this.callStatus = `正在合成云端语音…（已等 ${Math.round((i + 1) * 0.3)} 秒，长回复会久一点）`;
        }
      }
      if (id !== '') {
        return id;
      }
      if (cloudError !== '') {
        if (cloudCode === 'speech/no-speakable-text') {
          this.callCloudNote = '';
          this.callStatus = '回复里只有表情或符号，跳过朗读';
        } else {
          this.callCloudNote = `云端朗读失败：${cloudError}`;
          this.callStatus = `云端合成失败：${cloudError}，改用手机朗读`;
        }
      } else {
        this.callCloudNote = '云端朗读失败：合成超时（120 秒无结果）';
        this.callStatus = '云端合成超时，改用手机朗读';
      }
    } catch (error) {
      const failed: BusinessError = error as BusinessError;
      this.callCloudNote = `云端朗读失败：${failed.message}`;
      this.callStatus = `云端朗读出错：${failed.message}，改用手机朗读`;
    }
    return '';
  }

  /**
   * 全双工里的「念回复」：云端合成后用宿主渲染器播，播放期间麦克风不关，用户开口就打断。
   *
   * 返回 `barge` 表示被打断（接着听下一句）、`done` 表示念完、`stop` 表示该退出通话。
   */
  private async speakReplyDuplex(turnId: number, context: common.UIAbilityContext,
    text: string, settings: VoiceSettings): Promise<string> {
    const speakable: string = this.speakableOf(text);
    if (speakable === '') {
      this.callStatus = '回复里只有表情或符号，跳过朗读';
      return 'done';
    }
    if (settings.voice === 'cloud') {
      const id: string = await this.synthCloud(turnId, speakable);
      if (!this.liveTurn(turnId)) {
        return 'stop';
      }
      if (id !== '') {
        this.callState = 'speaking';
        this.callStatus = '正在朗读回复…（直接说话可以打断）';
        const path: string = `${context.filesDir}/runtime/${id}`;
        const played: PlayResult = await HostCapabilities.playFileForCall(context, path);
        if (!this.liveTurn(turnId)) {
          return 'stop';
        }
        if (played.ok === true) {
          this.callCloudNote = '';
          return played.bargeIn === true ? 'barge' : 'done';
        }
        this.callCloudNote = `云端朗读失败：${played.error ?? '播放失败'}`;
      }
      if (!this.liveTurn(turnId)) {
        return 'stop';
      }
    }
    // 系统 TTS 兜底：引擎自己没法中途掐断，我们靠「边念边听」把它停掉——用户一开口就
    // 调 stopSpeak（真机反馈「播报时打断不了」主要发生在这一条兜底路径上）。
    this.callState = 'speaking';
    this.callStatus = '正在朗读回复…（直接说话可以打断）';
    const spoken = await HostCapabilities.speakForCall(context, speakable);
    const waitMs: number = spoken.estimateMs !== undefined ? spoken.estimateMs : 3000;
    const deadline: number = Date.now() + waitMs + 800;
    let barged: boolean = false;
    let baseText: string = '';
    let firstRound: boolean = true;
    while (Date.now() < deadline && this.liveTurn(turnId)) {
      await this.sleep(200);
      try {
        const rawSnap: string = await HostCapabilities.captionSnapshotForCall();
        const snap: CaptionSnapshot = rawSnap === '' ? {} : (JSON.parse(rawSnap) as CaptionSnapshot);
        const heard: string = (snap.text ?? '').trim();
        if (firstRound) {
          baseText = heard;
          firstRound = false;
          continue;
        }
        // 只有「真的出了新字」才算打断：环境底噪不会让识别引擎产出文本。
        if (heard.length - baseText.length >= 2) {
          barged = true;
          break;
        }
      } catch (error) {
        // 快照失败就当没被打断，按估算时长继续。
      }
    }
    await HostCapabilities.stopSpeakForCall(context);
    if (!this.liveTurn(turnId)) {
      return 'stop';
    }
    return barged ? 'barge' : 'done';
  }

  /**
   * 全双工通话：点一次之后麦克风一直开着，说完一句自动发送、念回复时也能被打断，
   * 一直循环到用户点「挂断」为止。
   *
   * 和「实时字幕」的区别：字幕模式只做一轮（说完就回到 idle 让用户再点），这里是一个
   * 循环，用户不需要再点按钮——这才是「像打电话一样」。
   */
  private async runDuplexCall(): Promise<void> {
    if (this.callState !== 'idle' && this.callState !== 'error' && this.callState !== 'speaking') {
      return;
    }
    const turnId: number = ++this.callTurnId;
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    await HostCapabilities.stopSpeakForCall(context);
    if (!this.liveTurn(turnId)) {
      return;
    }
    this.callTranscript = '';
    this.callReply = '';
    this.callCloudNote = '';
    this.callSource = '';
    const settings: VoiceSettings = readVoiceSettings(context);
    const silenceMs: number = pauseSilenceMs(settings.pause);
    try {
      await this.evalInPage(this.buildBlurScript());
    } catch (error) {
      // 收不掉焦点也不影响通话。
    }
    this.callState = 'listening';
    this.callStatus = '正在接通…';
    // 通话用 AEC 采集源：喇叭里自己的朗读声会被系统抑制，否则打断判定会被自己的声音触发。
    const startArgs: DuplexStartArgs = { aec: true, pause: settings.pause };
    const started: string = await HostCapabilities.startCaptionForCall(context, JSON.stringify(startArgs));
    if (started !== 'ok') {
      this.callState = 'error';
      this.callStatus = started === 'mic-denied' ? '没有麦克风权限' : `接通失败：${started}`;
      return;
    }
    this.callStatus = '通话中：直接说话，说完自动发送；朗读时开口可打断';
    let rounds: number = 0;
    try {
      while (this.liveTurn(turnId)) {
        // 1) 等用户说完一句（说过话 + 静音够久）。等的时候不设上限：通话本来就该一直听着。
        let ready: boolean = false;
        let quiet: number = 0;
        while (this.liveTurn(turnId)) {
          await this.sleep(200);
          const raw: string = await HostCapabilities.captionSnapshotForCall();
          const snap: CaptionSnapshot = raw === '' ? {} : (JSON.parse(raw) as CaptionSnapshot);
          if (snap.active !== true) {
            this.callState = 'error';
            this.callStatus = `通话中断：${snap.error ?? '麦克风已停止'}`;
            return;
          }
          const live: string = (snap.text ?? '').trim();
          if (live !== '') {
            this.callTranscript = live;
          }
          this.callSource = `通话中 · 峰值 ${snap.peak ?? 0}`;
          // 必须真的识别出字来才算「说了一句」：只有能量没有文本，多半是远处的背景声。
          if ((snap.voicedMs ?? 0) >= 400 && (snap.silenceMs ?? 0) >= silenceMs && live.length >= 2) {
            ready = true;
            break;
          }
          quiet += 200;
          if (quiet % 10000 === 0) {
            this.callSource = `通话中 · 等你说话（已 ${Math.round(quiet / 1000)} 秒）`;
          }
        }
        if (!this.liveTurn(turnId) || !ready) {
          break;
        }
        // 2) 取走这一句，让下一句的 VAD 从零开始计。
        let text: string = '';
        try {
          const tookRaw: string = await HostCapabilities.captionTakeForCall();
          text = ((JSON.parse(tookRaw) as CaptionTakeReply).text ?? '').trim();
        } catch (error) {
          text = this.callTranscript.trim();
        }
        if (text === '') {
          continue;
        }
        // 3) 发送；等回复期间继续听：用户接着说就立刻追加成下一条（DSH 的 queue 模式排队处理）。
        rounds += 1;
        const sent: SendBaseline = await this.sendTextOnly(turnId, text, `通话第 ${rounds} 句`);
        if (!sent.ok) {
          this.callState = 'error';
          if (!this.liveTurn(turnId)) {
            break;
          }
          this.callState = 'listening';
          this.callStatus = '这句没发出去，接着说下一句';
          continue;
        }
        this.callState = 'waiting';
        this.callStatus = '等 DSH 回复…（你可以接着说）';
        let reply: string = '';
        let appended: number = 0;
        while (this.liveTurn(turnId)) {
          const outcome: ReplyOrFollowup = await this.waitReplyOrFollowup(turnId, sent.baseline, sent.items,
            silenceMs);
          if (outcome.followup !== '') {
            // 用户又说了话：立刻作为追加消息发出去，然后继续等这一轮的回复。
            appended += 1;
            this.callState = 'sending';
            this.callStatus = `把你刚说的追加进去（第 ${appended} 次）…`;
            let extra: string = '';
            try {
              extra = await this.sendTurn(outcome.followup);
            } catch (error) {
              const failed: BusinessError = error as BusinessError;
              extra = failed.message;
            }
            if (extra !== 'sent') {
              this.callStatus = `追加失败：${extra}`;
            }
            this.callState = 'waiting';
            continue;
          }
          reply = outcome.reply;
          break;
        }
        if (!this.liveTurn(turnId)) {
          break;
        }
        if (reply === '') {
          // 发送/等待失败：停在这一句，但通话不结束，用户可以再说一次。
          this.callState = 'error';
          if (!this.liveTurn(turnId)) {
            break;
          }
          this.callState = 'listening';
          this.callStatus = '这句没等到回复，接着说下一句';
          continue;
        }
        this.callReply = reply;
        // 4) 念回复，播放期间还能被打断。
        const spoke: string = await this.speakReplyDuplex(turnId, context, reply, settings);
        if (spoke === 'stop') {
          break;
        }
        if (!this.liveTurn(turnId)) {
          break;
        }
        this.callState = 'listening';
        this.callStatus = spoke === 'barge'
          ? '好的，你说（刚才那句我不念了）'
          : '通话中：直接说话，说完自动发送';
      }
    } finally {
      await HostCapabilities.stopCaptionForCall();
      if (this.liveTurn(turnId)) {
        this.callState = 'idle';
        this.callStatus = '通话已结束，点「说话」重新开始';
      }
    }
  }


  /** 让页面发起云端合成：结果（url + 文件名）写进 `window.__dshTts`。*/
  private buildCloudTtsScript(text: string): string {
    const payload: string = JSON.stringify(text);
    return `(() => {
      window.__dshTts = { state: 'pending', url: '', error: '' };
      const text = ${payload};
      (async () => {
        try {
          const response = await fetch('/_ohos/speech/cloud-tts', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: text })
          });
          const data = await response.json();
          if (data && data.ok === true && typeof data.url === 'string') {
            window.__dshTts = { state: 'ready', url: data.url, id: (typeof data.id === 'string' ? data.id : ''), error: '' };
          } else {
            const message = data && data.error && data.error.message ? data.error.message : ('HTTP ' + response.status);
            const code = data && data.error && data.error.code ? data.error.code : '';
            window.__dshTts = { state: 'error', url: '', error: message, code: code };
          }
        } catch (error) {
          window.__dshTts = { state: 'error', url: '', error: String(error) };
        }
      })();
      return 'started';
    })()`;
  }

  /** 云端合成进度。*/
  private buildCloudTtsStateScript(): string {
    return `JSON.stringify(window.__dshTts || {})`;
  }

  /** 用页面里的 Audio 播放同源音频（云端合成结果）。*/
  private buildPlayAudioScript(url: string): string {
    const target: string = JSON.stringify(url);
    return `(() => {
      try {
        if (window.__dshSpeakAudio) {
          try { window.__dshSpeakAudio.pause(); } catch (error) {}
        }
        window.__dshSpeakDone = false;
        window.__dshSpeakError = '';
        const audio = new Audio(${target});
        window.__dshSpeakAudio = audio;
        audio.onended = () => { window.__dshSpeakDone = true; };
        audio.onerror = () => { window.__dshSpeakDone = true; window.__dshSpeakError = 'audio-error'; };
        const played = audio.play();
        if (played && typeof played.catch === 'function') {
          played.catch((error) => { window.__dshSpeakDone = true; window.__dshSpeakError = String(error); });
        }
        return 'playing';
      } catch (error) {
        return 'error:' + String(error);
      }
    })()`;
  }

  /** 页面音频的播放状态。*/
  private buildSpeakStateScript(): string {
    return `JSON.stringify({ done: window.__dshSpeakDone === true, error: window.__dshSpeakError || '' })`;
  }

  /** 停掉页面音频（挂断 / 打断 / 停止朗读）。*/
  private buildStopAudioScript(): string {
    return `(() => {
      try {
        if (window.__dshSpeakAudio) {
          try { window.__dshSpeakAudio.pause(); } catch (error) {}
          try { window.__dshSpeakAudio.src = ''; } catch (error) {}
          window.__dshSpeakAudio = null;
        }
        window.__dshSpeakDone = true;
        return 'stopped';
      } catch (error) {
        return 'error:' + String(error);
      }
    })()`;
  }

  /** 通话面板顶部的一句话状态（给用户看的当前阶段）。*/
  private stateLabel(): string {
    if (this.callState === 'listening') {
      return '正在听';
    }
    if (this.callState === 'recognizing') {
      return '正在识别';
    }
    if (this.callState === 'sending') {
      return '正在发送';
    }
    if (this.callState === 'waiting') {
      return '正在等回复';
    }
    if (this.callState === 'speaking') {
      return '正在朗读';
    }
    if (this.callState === 'error') {
      return '出错了';
    }
    return '待机';
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      // RenderMode.SYNC_RENDER：ASYNC_RENDER })Web 是独立图surface 节点，真机上系统输入
      // 窗口出现/关闭后该 surface 会脱离合成树（截图整片黑、DOM 仍正常），SYNC_RENDER 把内。
      // 作为画布节点与系统组件一起合成，规避该缺陷（HAD-W32 / API 26 实测）。
      Web({ src: $rawfile('boot.html'), controller: this.controller, renderMode: RenderMode.SYNC_RENDER })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(false)
        // 云端朗读用页面里的 Audio 播放同源 wav：ArkWeb 默认要求「先有用户手势」才允许发声，
        // 而我们的手势落在 ArkTS 按钮上、不在页面里，play() 会被 NotAllowedError 拒绝。
        .mediaPlayGestureAccess(false)
        // 自动填充会拉起系。AutoFillAbility 窗口，真机上会让 Web 表面变黑（HAD-W32/API26 实测）。
        // 关闭后输入框仍可正常键入；调试亦可用 CDP。
        .enableAutoFill(false)
        // 语音输入：ArkWeb 。getUserMedia 只有在应用侧也持有麦克风权限时才能拿到音频流。
        // 页面发起请求时先把资源放行，并顺手向系统申请 `ohos.permission.MICROPHONE`。
        // 少了这一段，composer 会显示「麦克风权限未开启，请在浏览器和系统设置中允许访问。。
        .onPermissionRequest((event: OnPermissionRequestEvent): void => {
          const resources: Array<string> = event.request.getAccessibleResource();
          const wantsMic: boolean = resources.some((item: string) => item === 'ohos.permission.MICROPHONE');
          if (wantsMic) {
            this.ensureMicrophonePermission();
          }
          console.info(`[DSH_DESKTOP_ARK] 页面请求权限：${JSON.stringify(resources)}`);
          event.request.grant(resources);
        })
        // 导航围栏（FR-UI-003 / FR-103-008）：只放行本机服务；外链交给系统。
        .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
          const url: string = event.data.getRequestUrl();
          const localAllowed: boolean = !this.remoteMode && url.startsWith('http://127.0.0.1:');
          const remoteAllowed: boolean = this.remoteMode && this.remoteOrigin !== ''
            && originOfUrl(url) === this.remoteOrigin;
          if (url === 'about:blank' || localAllowed || remoteAllowed || url.startsWith('data:')) {
            return false;
          }
          this.openExternal(url);
          return true;
        })
        .onErrorReceive((event: OnErrorReceiveEvent): void => {
          // 只有**主文。*失败才算「页面打不开」。子资源失败（插件客户端模块、图标、API 请求。
          // 市场热挂。卸载瞬间。404/405）由 dsh 前端自己处理；把它们也当整页失败，会让一。
          // 插件装卸就弹出全屏「页面加载失败」，看起来像整个应用崩溃。
          const url: string = event.request.getRequestUrl();
          const info: string = event.error.getErrorInfo();
          if (!event.request.isMainFrame()) {
            console.warn(`[DSH_DESKTOP_ARK] 子资源加载失败（不影响页面）：${info} ${url}`);
            return;
          }
          // 主文档加载失败：多半是 Host 端口刚换/监听刚起来，或 Cookie 攒多了让服务端回 431。
          // 重试前顺手清一次 Cookie（本地服务用不到 Cookie），比直接白屏好。
          if (this.loadAttempts < 10) {
            this.detail = `页面加载失败：${info}（重试中 ${this.loadAttempts}/10）`;
            if (!this.remoteMode) {
              this.clearLocalCookies();
            }
            setTimeout((): void => {
              this.loadPending();
            }, 400);
            return;
          }
          this.detail = `页面加载失败：${info}`;
          this.showOverlay = true;
        })
        .onControllerAttached((): void => {
          this.attached = true;
          hilog.info(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, 'web attached remote=%{public}s attempts=%{public}d',
            String(this.remoteMode), this.loadAttempts);
          // 远程模式启动时 boot.html 还没加载完，此时 loadUrl 会被原始页面覆盖；
          // 等 boot.html 的 onPageEnd 再加载远程地址（见 onPageEnd）。
          if (!this.remoteMode) {
            this.loadPending();
          } else if (this.bootEnded) {
            this.loadPending();
          } else {
            // 兜底：某些版本 boot.html 的 onPageEnd 不会对 rawfile 页面触发，
            // 控制器就绪后短暂等待再加载远程地址，避免一直停在 PROBING。
            setTimeout((): void => {
              if (this.remoteMode && this.attached && this.loadAttempts === 0) {
                this.loadPending();
              }
            }, 600);
          }
        })
        .onPageEnd((event: OnPageEndEvent): void => {
          hilog.info(Constants.HILOG_DOMAIN, Constants.HILOG_TAG, 'page end url=%{public}s remote=%{public}s attempts=%{public}d',
            event.url, String(this.remoteMode), this.loadAttempts);
          this.bootEnded = true;
          if (this.remoteMode && this.loadAttempts === 0) {
            if (!this.attached) {
              return;
            }
            this.loadPending();
            return;
          }
          if (this.remoteMode) {
            this.phase = LaunchPhase.READY;
            this.statusText = '已连接远程 DSH';
            this.detail = '';
            this.showOverlay = false;
          }
          this.startChromeWatch();
          this.startThemeWatch();
          // 只清一次：清掉启动页（boot.html），不打。dsh 前端自身的回退栈。
          if (this.historyCleared) {
            return;
          }
          try {
            this.controller.clearHistory();
            this.historyCleared = true;
          } catch (error) {
            // 页面尚未形成历史时忽略；不影响功能。
          }
        })

      if (this.showOverlay) {
        Column({ space: 12 }) {
          Text('DSH Desktop Ark')
            .fontSize(20)
            .fontWeight(FontWeight.Medium)
          Text(this.phase)
            .fontSize(12)
            .fontColor('#888888')
          Text(this.statusText)
            .fontSize(16)
            .textAlign(TextAlign.Center)
          Text(this.remoteMode ? `远程模式：${this.pendingUrl}` : '本机模式')
            .fontSize(12)
            .fontColor('#6B7280')
            .textAlign(TextAlign.Center)
          Button('连接设置')
            .width(160)
            .height(40)
            .backgroundColor('#E5E7EB')
            .fontColor('#111827')
            .onClick((): void => {
              this.openConnectionSettings();
            })
          if (this.remoteMode && this.phase === LaunchPhase.PROBING) {
            Button('重试连接')
              .width(160)
              .height(40)
              .backgroundColor('#0F766E')
              .fontColor('#FFFFFF')
              .onClick((): void => {
                this.applyRemoteMode(this.pendingUrl);
              })
          }

          if (this.detail !== '') {
            Scroll() {
              Text(this.detail)
                .fontSize(12)
                .fontFamily('monospace')
                .width('100%')
                .copyOption(CopyOptions.LocalDevice)
            }
            .width('86%')
            .height(260)
            .borderRadius(8)
            .backgroundColor('#F5F5F5')
            .padding(12)
          }

          if (this.phase === LaunchPhase.FAILED) {
            Button('重启应用')
              .width(160)
              .onClick((): void => {
                this.exitApp();
              })
            Text('退出后重新打开应用即可重试（进程内运行时不可重启）')
              .fontSize(11)
              .fontColor('#888888')
              .textAlign(TextAlign.Center)
          }
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .backgroundColor('#FFFFFF')
      }

      // 远程模式下的常驻连接入口：语音通话依赖本机 Host，远程模式不显示通话球。
      if (!this.showOverlay && this.remoteMode && !this.connectionVisible) {
        Column() {
          Text('连接')
            .fontSize(13)
            .fontColor('#0F766E')
            .padding({ left: 10, right: 10, top: 6, bottom: 6 })
            .borderRadius(16)
            .backgroundColor('#F0FDFA')
            .shadow({ radius: 8, color: '#26000000', offsetY: 2 })
            .onClick((): void => {
              this.openConnectionSettings();
            })
        }
        .width('100%')
        .height('100%')
        .padding({ top: 54, left: 16, right: 18 })
        .alignItems(HorizontalAlign.End)
        .justifyContent(FlexAlign.Start)
        .hitTestBehavior(HitTestMode.Transparent)
      }

      // 通话入口：悬浮在输入框上方的空白处，可拖动。透明容器只让按钮接收点击，页面其余部分照常响应。
      if (!this.showOverlay && !this.remoteMode && !this.callVisible && this.callEntryShown) {
        Column() {
          // 透明玻璃球：整个球面（本体渐变 + 左上局部反光斑 + 高光核 + 右下内壁反射 + 描边 + 线条话筒）
          // 都画在 ic_phone_glass.svg 里，避免 ArkUI 各属性叠加时出现灰杠/不透材质。
          // 两版随外观切换：浅色底用深线条，深色底用白线条（ic_phone_glass_dark）。
          Image(this.darkAppearance ? $r('app.media.ic_phone_glass_dark') : $r('app.media.ic_phone_glass'))
            .width(52)
            .height(52)
            .objectFit(ImageFit.Contain)
            .draggable(false)
            .clip(true)
            .borderRadius(26)
            .shadow({ radius: 16, color: '#59000000', offsetX: 0, offsetY: 6 })
            .offset({ x: this.ballOffsetX, y: this.ballOffsetY })
            // 拖动用 PanGesture（系统手势识别器）：它一旦认领这次触摸，就会**一直**收到
            // Move（手指离开球的矩形也不中断），而且每帧给的是相对按下点的总位移，
            // 比 onTouch 增量累加更跟手、不会因为取整误差漂移。
            // 注意：ArkUI 里向下拖 offsetY 是正数，所以这里是 ± 双向夹紧。
            .gesture(
              PanGesture({ fingers: 1, distance: 5 })
                .onActionStart((event: GestureEvent): void => {
                  this.ballStartX = this.ballOffsetX;
                  this.ballStartY = this.ballOffsetY;
                  this.ballGestureCount = this.ballGestureCount + 1;
                  this.lastRawY = 0;
                  this.publishBallRange();
                })
                .onActionUpdate((event: GestureEvent): void => {
                  const baseW = Math.max(this.overlayW, this.screenW);
                  const baseH = Math.max(this.overlayH, this.screenH);
                  const minX = baseW > 0 ? -(baseW - 52 - 8) : -400;
                  // 下移行程按整屏算：球顶可到屏高 62%（真机 1848px 屏 → 约 411vp）。
                  const limitH = baseH > 0 ? baseH * 0.62 : 380;
                  const maxY = Math.max(120, limitH - 52 - 8);
                  const minY = -46;
                  // GestureEvent.offsetX/offsetY 本身就是 vp，别再 px2vp ——
                  // 换算一次就等于把手指位移除以 2.58，球会明显落后于手指（用户反馈「不跟手」）。
                  this.ballOffsetX = Math.min(0, Math.max(minX, this.ballStartX + event.offsetX));
                  this.ballOffsetY = Math.min(maxY, Math.max(minY, this.ballStartY + event.offsetY));
                  this.lastRawY = Math.round(event.offsetY);
                  this.publishBallRange();
                })
                .onActionEnd((): void => {
                  this.publishBallRange();
                }),
            )
          .onClick((): void => {
              this.callVisible = true;
              this.callState = 'idle';
            // 新装（或清过数据）的应用还没有麦克风授权：打开面板就申请一次，
            // 让系统弹授权框，而不是等点「说话」时静默失败。
            this.ensureMicrophonePermission();
            // 打开面板一律从干净状态开始：上一通电话的「我说/回复/来源」不能带到新会话里
            // （用户反馈：挂断后开新会话再点图标，还显示着前一会话的字幕）。
            this.callTranscript = '';
            this.callReply = '';
            this.callSource = '';
            this.callCloudNote = '';
            this.callStatus = this.duplexOn ? '点「开始通话」，之后一直听着' : '点「说话」，说完自动发送';
          })
        }
        .width('100%')
        .height('100%')
        // 默认落点：右上角标题栏下方一点（默认位置用户已认可）。
        .padding({ top: 54, left: 16, right: 18 })
        .alignItems(HorizontalAlign.End)
        .justifyContent(FlexAlign.Start)
        .onAreaChange((_old: Area, now: Area): void => {
          this.overlayW = Number(now.width);
          this.overlayH = Number(now.height);
          this.publishBallRange();
        })
        .hitTestBehavior(HitTestMode.Transparent)
      }

      // 半双工通话面板：录。。识别 。发。。等回。。朗读。
      if (this.callVisible) {
        Column() {
          Column({ space: 14 }) {
            Row() {
              Text('语音通话')
                .fontSize(20)
                .fontWeight(FontWeight.Medium)
              Blank()
              Text('设置')
                .fontSize(13)
                .fontColor('#0F766E')
                .padding({ left: 8, right: 2, top: 4, bottom: 4 })
                .onClick((): void => {
                  this.openSettings();
                })
            }
            .width('100%')
            Text(`${this.stateLabel()} · ${this.callStatus}`)
              .fontSize(13)
              .fontColor('#0F766E')
              .textAlign(TextAlign.Center)

            if (this.callSource !== '') {
              Text(this.callSource)
                .fontSize(11)
                .fontColor('#0F766E')
                .width('100%')
                .textAlign(TextAlign.End)
            }

            if (this.callTranscript !== '') {
              Column({ space: 4 }) {
                Text('我说')
                  .fontSize(11)
                  .fontColor('#999999')
                  .width('100%')
                Text(this.callTranscript)
                  .fontSize(15)
                  .width('100%')
                  .textAlign(TextAlign.Start)
              }
              .width('100%')
              .padding(10)
              .borderRadius(10)
              .backgroundColor('#F2F7F6')
            }

            if (this.callCloudNote !== '') {
              Text(this.callCloudNote)
                .fontSize(11)
                .fontColor('#B91C1C')
                .width('100%')
                .textAlign(TextAlign.Start)
                .padding(8)
                .borderRadius(8)
                .backgroundColor('#FEE2E2')
            }

            if (this.callReply !== '') {
              Scroll() {
                Column({ space: 4 }) {
                  Text('DSH')
                    .fontSize(11)
                    .fontColor('#999999')
                    .width('100%')
                  Text(this.callReply)
                    .fontSize(15)
                    .width('100%')
                    .textAlign(TextAlign.Start)
                }
                .width('100%')
              }
              .height(220)
              .width('100%')
              .padding(10)
              .borderRadius(10)
              .backgroundColor('#F5F5F5')
            }

            Row({ space: 10 }) {
              Button(this.duplexOn
                ? (this.callState === 'idle' || this.callState === 'error' ? '开始通话' : '通话中…')
                : (this.callState === 'listening' ? '录音中…'
                  : this.callState === 'speaking' ? '打断并说话' : '说话'))
                .layoutWeight(1)
                .height(52)
                .backgroundColor('#0F766E')
                .fontColor('#FFFFFF')
                .enabled(this.callState === 'idle' || this.callState === 'error'
                  || (!this.duplexOn && this.callState === 'speaking'))
                .onClick((): void => {
                  this.runCallTurn();
                })
              if (this.callState === 'speaking' && !this.duplexOn) {
                Button('停止朗读')
                  .layoutWeight(1)
                  .height(52)
                  .backgroundColor('#F59E0B')
                  .fontColor('#FFFFFF')
                  .onClick((): void => {
                    // 只掐掉朗读、不挂断：用户想接着说，不该把整通通话退出。
                    this.callTurnId++;
                    const context: common.UIAbilityContext =
                      this.getUIContext().getHostContext() as common.UIAbilityContext;
                    HostCapabilities.stopSpeakForCall(context);
                    this.callState = 'idle';
                    this.callStatus = '已停止朗读，点「说话」接着说';
                  })
              }
              Button('挂断')
                .layoutWeight(1)
                .height(52)
                .backgroundColor('#DC2626')
                .fontColor('#FFFFFF')
                .onClick((): void => {
                  // 任何时候都能挂断（用户反馈「不要等朗读念到最后才给按」）：
                  // 序号自增让还在跑的旧轮次在下一个 await 后自行退出，再掐掉朗读、收起面板。
                  this.callTurnId++;
                  this.callVisible = false;
                  this.callState = 'idle';
                  this.callStatus = '点「说话」，说完自动发送';
                  // 挂断即清空上一通的字幕/回复，避免下个会话打开面板时还是旧内容。
                  this.callTranscript = '';
                  this.callReply = '';
                  this.callSource = '';
                  this.callCloudNote = '';
                  const context: common.UIAbilityContext =
                    this.getUIContext().getHostContext() as common.UIAbilityContext;
                  HostCapabilities.stopSpeakForCall(context);
                })
            }
            .margin({ top: 4 })

            Text(this.duplexOn
              ? '全双工：点「开始通话」就一直听着，说完自动发送；念回复时你一开口它就停下听你说，只有「挂断」才结束'
              : '半双工：说完自动发送；读取回复时可点「停止朗读」或直接「打断并说话」，随时能挂断')
              .fontSize(11)
              .fontColor('#999999')
              .textAlign(TextAlign.Center)
          }
          .width('92%')
          .padding(20)
          .borderRadius(18)
          .backgroundColor('#FFFFFF')
          .shadow({ radius: 24, color: '#33000000', offsetY: 6 })
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor('#B3000000')
      }

      // 语音设置：识别方式（自动/云端/DeepSeek 账号/系统离线）、停顿档位、朗读来源、云端服务参数。
      // 与 Node 侧 `<files>/runtime/voice-settings.json` 同源，保存后云端识别/朗读路由立刻按新值走。
      if (this.settingsVisible) {
        Column() {
          Column() {
            Scroll() {
            Column({ space: 12 }) {
              Row() {
                Text('语音设置')
                  .fontSize(20)
                  .fontWeight(FontWeight.Medium)
                Blank()
                Text('收起')
                  .fontSize(13)
                  .fontColor('#0F766E')
                  .onClick((): void => {
                    this.settingsVisible = false;
                  })
              }
              .width('100%')

              Text('识别方式')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap }) {
                this.chipRecognizer('自动（云端优先）', 'auto')
                this.chipRecognizer('其他云端服务', 'cloud')
                this.chipRecognizer('DeepSeek 账号', 'deepseek')
                this.chipRecognizer('系统离线', 'system')
              }
              .width('100%')

              Text('停顿多久算说完')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap }) {
                this.chipPause('快 0.5 秒', 'quick')
                this.chipPause('普通 0.9 秒', 'normal')
                this.chipPause('耐心 1.8 秒', 'patient')
              }
              .width('100%')

              Text('麦克风')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap }) {
                this.chipMic('自动（手机麦）', 'auto')
                this.chipMic('蓝牙耳机优先', 'bluetooth')
                this.chipMic('只用手机麦', 'phone')
              }
              .width('100%')

              Text('朗读')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap }) {
                this.chipVoice('手机系统', 'system')
                this.chipVoice('云端合成', 'cloud')
              }
              .width('100%')

              Text('实时字幕')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap }) {
                this.chipCaption('关闭（录完再识别）', 'off')
                this.chipCaption('开（边说边显字）', 'on')
              }
              .width('100%')
              Text('开启后麦克风一直开着，说话时面板上实时出字，停顿够久自动发送；关闭则是说完再整段识别。')
                .fontSize(10)
                .fontColor('#9CA3AF')
                .width('100%')

              Text('通话模式')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')
              Flex({ wrap: FlexWrap.Wrap }) {
                this.chipDuplex('全双工（连续通话）', 'on')
                this.chipDuplex('关闭（每句点一次说话）', 'off')
              }
              .width('100%')
              Text('全双工：点一次「说话」就一直听着，说完自动发送，念回复时你直接开口它会立刻停下来听你——只有点「挂断」才结束。')
                .fontSize(10)
                .fontColor('#9CA3AF')
                .width('100%')

              Text('云端服务（阿里云百炼，或其他 OpenAI 兼容服务）')
                .fontSize(12)
                .fontColor('#6B7280')
                .width('100%')

              Column({ space: 4 }) {
                Text('API Key')
                  .fontSize(11)
                  .fontColor('#9CA3AF')
                  .width('100%')
                TextInput({ text: this.vtKey, placeholder: 'sk-…（百炼控制台创建）' })
                  .type(InputType.Password)
                  .fontSize(13)
                  .height(40)
                  .onChange((value: string): void => {
                    this.vtKey = value;
                  })
              }
              .width('100%')

              Column({ space: 4 }) {
                Text('识别 Base（OpenAI 兼容；业务空间 key 要填 ws-xxxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1）')
                  .fontSize(11)
                  .fontColor('#9CA3AF')
                  .width('100%')
                TextInput({ text: this.vtAsrBase })
                  .fontSize(12)
                  .height(40)
                  .onChange((value: string): void => {
                    this.vtAsrBase = value;
                  })
              }
              .width('100%')

              Column({ space: 4 }) {
                Text('识别模型')
                  .fontSize(11)
                  .fontColor('#9CA3AF')
                  .width('100%')
                Flex({ wrap: FlexWrap.Wrap }) {
                  this.chipAsrPreset('Qwen3-ASR-Flash', 'qwen3-asr-flash')
                  this.chipAsrPreset('whisper-1', 'whisper-1')
                }
                .width('100%')
                TextInput({ text: this.vtAsrModel, placeholder: 'qwen3-asr-flash' })
                  .fontSize(12)
                  .height(40)
                  .onChange((value: string): void => {
                    this.vtAsrModel = value;
                  })
              }
              .width('100%')

              Column({ space: 4 }) {
                Text('朗读 Base（百炼 / 业务空间域名）')
                  .fontSize(11)
                  .fontColor('#9CA3AF')
                  .width('100%')
                TextInput({ text: this.vtTtsBase })
                  .fontSize(12)
                  .height(40)
                  .onChange((value: string): void => {
                    this.vtTtsBase = value;
                  })
              }
              .width('100%')

              Column({ space: 4 }) {
                Text('朗读模型（一键切换）')
                  .fontSize(11)
                  .fontColor('#9CA3AF')
                  .width('100%')
                Flex({ wrap: FlexWrap.Wrap }) {
                  this.chipTtsPreset('Qwen3-TTS-Flash · Cherry', 'qwen3-tts-flash', 'Cherry')
                  this.chipTtsPreset('CosyVoice-v3-Flash · longanyang', 'cosyvoice-v3-flash', 'longanyang')
                  this.chipTtsPreset('CosyVoice-v3-Flash · longcheng_v3', 'cosyvoice-v3-flash', 'longcheng_v3')
                }
                .width('100%')
                Text('v3.5-flash 只接受克隆/设计音色（cosyvoice-v3.5-flash-xxxx），系统音色请用 v3-flash')
                  .fontSize(10)
                  .fontColor('#9CA3AF')
                  .width('100%')
                TextInput({ text: this.vtTtsModel, placeholder: 'qwen3-tts-flash / cosyvoice-v3.5-flash' })
                  .fontSize(12)
                  .height(40)
                  .onChange((value: string): void => {
                    this.vtTtsModel = value;
                  })
              }
              .width('100%')

              Column({ space: 4 }) {
                Text('音色')
                  .fontSize(11)
                  .fontColor('#9CA3AF')
                  .width('100%')
                Flex({ wrap: FlexWrap.Wrap }) {
                  this.chipVoicePreset('Cherry', 'Cherry')
                  this.chipVoicePreset('Ethan', 'Ethan')
                  this.chipVoicePreset('longanyang', 'longanyang')
                }
                .width('100%')
                TextInput({ text: this.vtTtsVoice, placeholder: 'Cherry / longanyang' })
                  .fontSize(12)
                  .height(40)
                  .onChange((value: string): void => {
                    this.vtTtsVoice = value;
                  })
              }
              .width('100%')

              Row({ space: 10 }) {
                Button('保存')
                  .layoutWeight(1)
                  .height(46)
                  .backgroundColor('#0F766E')
                  .fontColor('#FFFFFF')
                  .onClick((): void => {
                    this.saveSettings();
                  })
                Button('关闭')
                  .layoutWeight(1)
                  .height(46)
                  .backgroundColor('#E5E7EB')
                  .fontColor('#111827')
                  .onClick((): void => {
                    this.settingsVisible = false;
                  })
              }
              .width('100%')

              Text(this.settingsNote)
                .fontSize(11)
                .fontColor('#6B7280')
                .width('100%')
            }
            .width('100%')
            .padding({ left: 4, right: 4, bottom: 8 })
          }
          .width('100%')
          .layoutWeight(1)
          .scrollBar(BarState.Off)
        }
        .width('92%')
        .height('86%')
        .padding(20)
        .borderRadius(18)
        .backgroundColor('#FFFFFF')
        .shadow({ radius: 24, color: '#33000000', offsetY: 6 })
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor('#B3000000')
      }

      if (this.connectionVisible) {
        Column() {
          Column({ space: 12 }) {
            Row() {
              Text('连接设置')
                .fontSize(20)
                .fontWeight(FontWeight.Medium)
              Blank()
              Text('收起')
                .fontSize(13)
                .fontColor('#0F766E')
                .onClick((): void => {
                  this.connectionVisible = false;
                })
            }
            .width('100%')

            Text('本机使用应用自带的 DSH Host；远程连接 PC 上运行的 DSH。')
              .fontSize(12)
              .fontColor('#6B7280')
              .width('100%')

            Row({ space: 8 }) {
              this.chipConnectionMode('本机 Host', 'local')
              this.chipConnectionMode('远程 Host', 'remote')
            }
            .width('100%')

            if (this.connectionMode === 'remote') {
              Column({ space: 4 }) {
                Text('远程 DSH 地址')
                  .fontSize(12)
                  .fontColor('#6B7280')
                  .width('100%')
                TextInput({ text: this.connectionUrl, placeholder: 'http://192.168.1.13:6025' })
                  .fontSize(13)
                  .height(42)
                  .onChange((value: string): void => {
                    this.connectionUrl = value;
                  })
              }
              .width('100%')
              Text('只保存 scheme://host[:port]；连接后在 DSH 登录页输入登录令牌或打开远程连接链接。')
                .fontSize(10)
                .fontColor('#9CA3AF')
                .width('100%')
            } else {
              Text('本机模式不依赖 PC，会自动启动应用内 Node Host。')
                .fontSize(11)
                .fontColor('#6B7280')
                .width('100%')
            }

            if (this.connectionNote !== '') {
              Text(this.connectionNote)
                .fontSize(11)
                .fontColor('#B91C1C')
                .width('100%')
            }

            Row({ space: 10 }) {
              Button('保存并连接')
                .layoutWeight(1)
                .height(46)
                .backgroundColor('#0F766E')
                .fontColor('#FFFFFF')
                .onClick((): void => {
                  this.saveConnectionSettings();
                })
              Button('取消')
                .layoutWeight(1)
                .height(46)
                .backgroundColor('#E5E7EB')
                .fontColor('#111827')
                .onClick((): void => {
                  this.connectionVisible = false;
                })
            }
            .width('100%')
          }
          .width('92%')
          .padding(20)
          .borderRadius(18)
          .backgroundColor('#FFFFFF')
          .shadow({ radius: 24, color: '#33000000', offsetY: 6 })
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
        .alignItems(HorizontalAlign.Center)
        .backgroundColor('#B3000000')
      }
    }
    .width('100%')
    .height('100%')
  }

  /** 识别方式芯片。*/
  @Builder
  chipRecognizer(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtRecognizer === value ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtRecognizer === value ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtRecognizer = value;
      })
  }

  /** 停顿档位芯片。*/
  @Builder
  chipPause(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtPause === value ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtPause === value ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtPause = value;
      })
  }

  /** 麦克风策略芯片。*/
  @Builder
  chipMic(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtMic === value ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtMic === value ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtMic = value;
      })
  }

  /** 实时字幕开关芯片。*/
  @Builder
  chipCaption(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtCaption === value ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtCaption === value ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtCaption = value;
      })
  }

  /** 通话模式（全双工）开关芯片。*/
  @Builder
  chipDuplex(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtDuplex === value ? '#0B2B4A' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtDuplex === value ? '#93C5FD' : '#F1F5F4')
      .onClick((): void => {
        this.vtDuplex = value;
      })
  }

  /** 朗读来源芯片。*/
  @Builder
  chipVoice(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtVoice === value ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtVoice === value ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtVoice = value;
      })
  }

  /** 识别模型预设芯片。*/
  @Builder
  chipAsrPreset(label: string, model: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtAsrModel === model ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtAsrModel === model ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtAsrModel = model;
      })
  }

  /** 朗读模型预设芯片（同时设定音色）。*/
  @Builder
  chipTtsPreset(label: string, model: string, voice: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtTtsModel === model ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtTtsModel === model ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtTtsModel = model;
        this.vtTtsVoice = voice;
      })
  }

  /** 音色预设芯片。*/
  @Builder
  chipVoicePreset(label: string, voice: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.vtTtsVoice === voice ? '#0B3B34' : '#374151')
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.vtTtsVoice === voice ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.vtTtsVoice = voice;
      })
  }

  /** 打开设置面板：把磁盘上的设置读进 @State。*/
  private openSettings(): void {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const settings: VoiceSettings = readVoiceSettings(context);
    this.vtRecognizer = settings.recognizer;
    this.vtPause = settings.pause;
    this.vtVoice = settings.voice;
    this.vtMic = settings.mic;
    this.vtCaption = settings.caption;
    this.vtDuplex = settings.duplex;
    this.vtKey = settings.cloud.key;
    this.vtAsrBase = settings.cloud.asrBase;
    this.vtAsrModel = settings.cloud.asrModel;
    this.vtTtsBase = settings.cloud.ttsBase;
    this.vtTtsModel = settings.cloud.ttsModel;
    this.vtTtsVoice = settings.cloud.ttsVoice;
    this.settingsNote = '';
    this.settingsVisible = true;
  }

  /** 连接模式芯片。*/
  @Builder
  chipConnectionMode(label: string, value: string) {
    Text(label)
      .fontSize(12)
      .fontColor(this.connectionMode === value ? '#0B3B34' : '#374151')
      .padding({ left: 12, right: 12, top: 7, bottom: 7 })
      .margin({ right: 6, bottom: 6 })
      .borderRadius(14)
      .backgroundColor(this.connectionMode === value ? '#7FD3C4' : '#F1F5F4')
      .onClick((): void => {
        this.connectionMode = value;
      })
  }

  /** 保存设置到 `<files>/runtime/voice-settings.json`（Node 侧路由读同一份）。*/
  private saveSettings(): void {
    const context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext;
    const fallback: VoiceSettings = defaultVoiceSettings();
    const ttsModel: string = this.vtTtsModel.trim() === '' ? fallback.cloud.ttsModel : this.vtTtsModel.trim();
    let ttsVoice: string = this.vtTtsVoice.trim() === '' ? fallback.cloud.ttsVoice : this.vtTtsVoice.trim();
    // 音色和模型是两条产品线：longanyang 属 CosyVoice，Cherry/Ethan 属 Qwen-TTS。填错会 400。
    // 例外：cosyvoice-v3.5-* 只接受克隆/设计音色 ID，系统音色一律 Invalid voice，所以不自动改写、只提示。
    const cosy: boolean = ttsModel.toLowerCase().startsWith('cosyvoice');
    const cosy35: boolean = /^cosyvoice-v3\.5/i.test(ttsModel);
    const cloneVoice: boolean = /^cosyvoice-v3\.5-(flash|plus)-/i.test(ttsVoice);
    let voiceFixed: boolean = false;
    let voiceWarn: boolean = false;
    if (cosy && !cosy35 && /^(cherry|ethan|serena|chelsie|dylan|jada|sunny)$/i.test(ttsVoice)) {
      ttsVoice = 'longanyang';
      voiceFixed = true;
    } else if (!cosy && /^long/i.test(ttsVoice)) {
      ttsVoice = 'Cherry';
      voiceFixed = true;
    } else if (cosy35 && !cloneVoice) {
      voiceWarn = true;
    }
    const asrBase: string = this.vtAsrBase.trim() === '' ? fallback.cloud.asrBase : this.vtAsrBase.trim();
    const ttsBaseIn: string = this.vtTtsBase.trim() === '' ? fallback.cloud.ttsBase : this.vtTtsBase.trim();
    // 百炼业务空间域名与公共域名是两套 key：朗读 Base 跟着识别 Base 走，否则朗读必 403。
    const ttsBase: string = deriveTtsBase(asrBase, ttsBaseIn);
    const baseMoved: boolean = ttsBase !== ttsBaseIn;
    const cloud: CloudVoiceSettings = {
      key: this.vtKey.trim(),
      asrBase: asrBase,
      asrModel: this.vtAsrModel.trim() === '' ? fallback.cloud.asrModel : this.vtAsrModel.trim(),
      ttsBase: ttsBase,
      ttsModel: ttsModel,
      ttsVoice: ttsVoice
    };
    const settings: VoiceSettings = {
      recognizer: this.vtRecognizer,
      voice: this.vtVoice,
      pause: this.vtPause,
      mic: this.vtMic,
      caption: this.vtCaption,
      duplex: this.vtDuplex,
      cloud: cloud
    };
    const ok: boolean = writeVoiceSettings(context, settings);
    if (!ok) {
      this.settingsNote = '保存失败：写不进运行目录，检查存储权限';
      return;
    }
    // 面板按钮/提示跟着「通话模式」切换：全双工时只需要一个「开始通话」，不再每句点一次。
    this.duplexOn = this.vtDuplex === 'on';
    if (baseMoved) {
      this.vtTtsBase = ttsBase;
    }
    if (voiceFixed) {
      this.vtTtsVoice = ttsVoice;
    }
    const fixes: string[] = [];
    if (baseMoved) {
      fixes.push(`朗读 Base 已跟随识别域名改成 ${ttsBase}`);
    }
    if (voiceFixed) {
      fixes.push(`音色已按模型改成 ${ttsVoice}`);
    }
    if (voiceWarn) {
      fixes.push('v3.5-flash 只认克隆/设计音色 ID，系统音色请改用 cosyvoice-v3-flash');
    }
    const base: string = `已保存：识别=${recognizerLabel(this.vtRecognizer)}，麦克风=${micLabel(this.vtMic)}，停顿=${pauseLabel(this.vtPause)}，朗读=${voiceLabel(this.vtVoice)}，字幕=${captionLabel(this.vtCaption)}，通话=${duplexLabel(this.vtDuplex)}`;
    this.settingsNote = fixes.length === 0 ? base : `${base}（${fixes.join('；')}）`;
  }
}
