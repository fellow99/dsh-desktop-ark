import { common } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { webview } from '@kit.ArkWeb';
import { fileIo as fs } from '@kit.CoreFileKit';
import { Probe } from '../app/Probe';
import { hilog } from '@kit.PerformanceAnalysisKit';
import BuildProfile from 'BuildProfile';
import { Constants } from '../common/Constants';
import { DshRuntime, LaunchPhase, LaunchSnapshot } from '../app/DshRuntime';

/**
 * 单页外壳：ArkWeb 承载 dsh Web UI；启动期间叠加加载/错误视图。
 *
 * 页面来源是本地 HTTP（`http://127.0.0.1:<port>/`），不是 `file://`、也不是 `data:`。
 */
/** ready.json 的读取视图（容忍未知字段）。 */
interface ReadyView {
  url?: string
  origin?: string
  phase?: string
}

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController();
  private runtime: DshRuntime = DshRuntime.get();
  private attached: boolean = false;
  private historyCleared: boolean = false;
  private pendingUrl: string = '';
  // 主文档加载失败（ERR_CONNECTION_REFUSED：解包竞态下页面读到旧 ready.json 死端口）时的
  // 有界重读次数：每次重读都会重新解析 ready.json + 探活 + 用新端口重载。
  private loadRetries: number = 0;

  @State phase: string = LaunchPhase.IDLE;
  @State statusText: string = '正在启动…';
  @State detail: string = '';
  @State showOverlay: boolean = true;

  aboutToAppear(): void {
    // 调试通道：debug 构建开启 ArkWeb 远程调试（CDP），release 关闭。
    if (BuildProfile.DEBUG) {
      try {
        webview.WebviewController.setWebDebuggingAccess(true);
      } catch (error) {
        // 平台不支持时忽略：只影响调试，不影响功能。
      }
    }
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    this.runtime.launch(context, (snapshot: LaunchSnapshot): void => {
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
    });
  }

  private loadPending(): void {
    if (!this.attached || this.pendingUrl === '') {
      return;
    }
    try {
      this.controller.loadUrl(this.pendingUrl);
    } catch (error) {
      const message: string = error instanceof Error ? error.message : String(error);
      this.detail = `loadUrl 失败：${message}`;
      this.showOverlay = true;
    }
  }

  /**
   * 主文档连接被拒后延时重读：payload 解包（新 sha12，~45s）期间页面读到的
   * ready.json 是旧端口；等 8s 让 runtime 写新 ready.json，直接文件读取 + 探活 +
   * 新端口重载（自包含，不经 runtime.launch 的二次调用语义）。
   */
  private retryLoadAfterDelay(): void {
    this.loadRetries += 1;
    this.showOverlay = true;
    this.statusText = '正在启动…';
    this.detail = `端口未就绪，重试 ${this.loadRetries}/3…（等待服务解包）`;
    setTimeout(() => {
      try {
        const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
        const path: string = Constants.readyPath(context);
        const text: string = fs.readTextSync(path);
        const ready = JSON.parse(text) as ReadyView;
        if (ready.phase === 'ready' && ready.url !== undefined && ready.url !== '') {
          const liveUrl: string = ready.url;
          Probe.waitFor(ready.origin ?? ready.url, 3, 2000).then((reachable: boolean): void => {
            if (reachable && this.loadRetries <= 3) {
              this.loadRetries = 0;
              this.pendingUrl = liveUrl;
              this.showOverlay = false;
              this.loadPending();
            } else if (this.loadRetries < 3) {
              this.retryLoadAfterDelay();
            } else {
              this.detail = `页面加载失败：连接被拒（已重试 3 次）`;
            }
          });
        } else if (this.loadRetries < 3) {
          this.retryLoadAfterDelay();
        } else {
          this.detail = `服务未就绪（phase=${ready.phase ?? 'unknown'}）`;
          this.showOverlay = true;
        }
      } catch (error) {
        if (this.loadRetries < 3) {
          this.retryLoadAfterDelay();
        } else {
          this.detail = `重读失败：${error instanceof Error ? error.message : String(error)}`;
          this.showOverlay = true;
        }
      }
    }, 8000);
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
    this.runtime.shutdown('user-exit');
    const context: common.UIAbilityContext = getContext(this) as common.UIAbilityContext;
    context.terminateSelf().catch((error: BusinessError): void => {
      this.detail = `退出失败：${error.message}`;
    });
  }

  /**
   * 113-system-back：把系统返回转发给 Web UI seam（`window.__dshSystemBack`，由
   * `@dsh-ohos/back` 经 webserver/index-inject 注入）。seam 未就绪/页面未加载时静默降级
   * （记录日志，不做任何事）——返回键由 `onBackPress` 统一消费，永不退出应用。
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
   * 113-system-back：系统返回一律消费（return true）——设置页/抽屉/弹窗由 seam 关闭；
   * 首页/会话页无操作；应用永不因返回键退出。
   */
  onBackPress(): boolean {
    this.dispatchSystemBack();
    return true;
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      // RenderMode.SYNC_RENDER：ASYNC_RENDER 下 Web 是独立图形 surface 节点，真机上系统输入法
      // 窗口出现/关闭后该 surface 会脱离合成树（截图整片黑、DOM 仍正常），SYNC_RENDER 把内容
      // 作为画布节点与系统组件一起合成，规避该缺陷（HAD-W32 / API 26 实测）。
      Web({ src: $rawfile('boot.html'), controller: this.controller, renderMode: RenderMode.SYNC_RENDER })
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .databaseAccess(true)
        .fileAccess(false)
        // 自动填充会拉起系统 AutoFillAbility 窗口，真机上会让 Web 表面变黑（HAD-W32/API26 实测）。
        // 关闭后输入框仍可正常键入；调试亦可用 CDP。
        .enableAutoFill(false)
        // 导航围栏（FR-UI-003 / FR-103-008）：只放行本机服务；外链交给系统。
        .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
          const url: string = event.data.getRequestUrl();
          if (url === 'about:blank' || url.startsWith('http://127.0.0.1:') || url.startsWith('data:')) {
            return false;
          }
          this.openExternal(url);
          return true;
        })
        .onErrorReceive((event: OnErrorReceiveEvent): void => {
          // 只有**主文档**失败才算「页面打不开」。子资源失败（插件客户端模块、图标、API 请求、
          // 市场热挂载/卸载瞬间的 404/405）由 dsh 前端自己处理；把它们也当整页失败，会让一次
          // 插件装卸就弹出全屏「页面加载失败」，看起来像整个应用崩溃。
          const url: string = event.request.getRequestUrl();
          const info: string = event.error.getErrorInfo();
          if (!event.request.isMainFrame()) {
            console.warn(`[DSH_DESKTOP_ARK] 子资源加载失败（不影响页面）：${info} ${url}`);
            return;
          }
          // 主文档连接被拒（解包竞态读旧端口 / 偶发瞬时拒绝）：延时自包含重读。
          if (info.includes('ERR_CONNECTION_REFUSED') && this.loadRetries < 3) {
            this.retryLoadAfterDelay();
            return;
          }
          this.detail = `页面加载失败：${info}`;
          this.showOverlay = true;
        })
        .onControllerAttached((): void => {
          this.attached = true;
          this.loadPending();
        })
        .onPageEnd((): void => {
          // 页面加载成功：重置失败重试计数（后续偶发失败仍可重试）。
          this.loadRetries = 0;
          // 只清一次：清掉启动页（boot.html），不打断 dsh 前端自身的回退栈。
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
    }
    .width('100%')
    .height('100%')
  }
}
