# @dsh-ohos/device-control

鸿蒙版 DSH 的本机设备操控插件：在“设备与连接”面板中输入或自动查找手机**本机 HDC 调试端点**完成一次 HDC 授权，再按会话开启“授权操作”，向模型开放 6 个结构化 `device_*` 工具。

## 能力

- `device_observe`：读取当前界面布局节点（文本、类型、无障碍标签、坐标），支持 `snapshotId` + `offset` 翻页，快照 30 秒过期。
- `device_tap`：按文本模糊匹配可点击节点，或按物理像素坐标点击。
- `device_swipe`：按方向滑动，或显式起止坐标。
- `device_key`：发送 `Back` / `Home` / `Power` 按键。
- `device_input`：向当前焦点输入文本（拒绝引号、分号、竖线、美元符号等 shell 元字符）。
- `device_launch`：按包名/可选 ability 拉起应用。

## 授权与安全

- 面板只允许本机页面访问（loopback + Host/Origin/Sec-Fetch-Site 校验），并同时经过上游 `connection.requestRejection`。
- HDC 认证超时 30 秒，状态持久化在 `$DSH_HOME/device-control/settings.json`，私钥只保存在本机数据目录。
- “授权操作”按 `sessionId` 生效：面板打开时只对当前保留在主视图的会话生效；工具调用时还会重新校验会话授权，未授权直接拒绝。
- 未开放任意 shell、截图和远程设备；端口发现只做最小 HDC 握手识别，不认证、不读取凭据。

## 连接模式

- 面板顶部「连接模式」卡片提供「本机 Host / 远程 Host」切换与远程 DSH 地址输入；本机 Host 使用应用自带的 DSH Host，远程 Host 加载 PC 上的 DSH Web。
- 面板通过同源路由 `GET/POST /device-control/connection` 读写 `<filesDir>/runtime/connection-settings.json`；远程地址只保存 `scheme://host[:port]`，不保存登录令牌。

## 已知限制

- 面板“查找端口”会依次读取系统参数 `persist.hdc.port`、`netstat` 监听端口，再扫描回环地址与本机 IPv4，并用 AUTH_NONE 握手回帧头 `HW` 识别 HDC daemon；这不是“开发者选项 → 无线调试”的配对端口。全端口扫描预算约 22 秒，系统不允许读取监听表时可能耗时更久或失败。
- 方向滑动使用 1280×2832 的固定比例，与参考实现一致；不同分辨率建议显式传坐标。
- 文本输入不能包含 `' " ` ; & | $ < >` 等 shell 元字符。
