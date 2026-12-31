# opencode-rokid-remote

Rokid Remote 的 **OpenCode 插件**（服务端 + 桌面 GUI 面板），复用仓库现有内核：

- 实时投屏：scrcpy / MRC（`lib/index.js` + `src/*`）
- 设备管理、截屏、交互注入、UXR 测试桥（`/remote/*` 路由）
- 命令中心（`plugins/command-center/`，`/remote/command/*` 路由）
- 现有 Web 面板（`standalone/index.html` + `lib/client.js`）

## 组成

| 部分 | 文件 | 职责 |
|---|---|---|
| 服务端入口 | `server.mjs` | OpenCode 插件 `{ id: "rokid-remote", setup(ctx) }`：启动本机 Web 宿主、注册工具与 RPC |
| 本机宿主 | `host.mjs` | 进程内单例 + 引用计数 + 保活（默认保活，插件热重载不重置投屏会话）；只在同进程复用宿主（`/__rokid-host` 校验 pid），其它进程占用端口时顺延 |
| Agent 工具 | `tools.mjs` | `rokid_remote`（设备/投屏/桥）与 `rokid_remote_command`（命令中心），代理到本机 `/remote/*` |
| RPC | `rpc.mjs` | `rokid-remote.status` → `{ ok, url, port, reused }`，供 GUI 面板获取内嵌地址 |
| Desktop GUI | `gui/plugin.toml`、`gui/init.js`、`gui/view.js` | 会话侧栏「Rokid Remote」面板（`AddPanel` + `ui.embed`，用已可交互写法：embed 带 key、不包 Memo、不传固定宽高、激活/打开后 `Layout.Focus`）；命令 `/rokid-remote` /「重新加载 Rokid Remote 面板」 |

本机 Web 宿主由 `lib/local-host.js` 实现，独立 Web 版（`standalone/server.js`）与 OpenCode 插件共用同一份代码；`lib/local-host.js` 同时挂载主插件路由与命令中心路由。

## 安装

### 方式一：软链进全局插件目录（推荐，本机已配置）

```sh
ln -sfn /Users/chenlin/Documents/GitHub/rokid-remote/opencode \
  ~/.config/opencode/plugins/opencode-rokid-remote
```

OpenCode 会自动发现 `~/.config/opencode/plugins/` 下的插件目录（服务端 + GUI 部分一起加载）；保存配置后热加载，无需重启。
`opencode plugin list` / `opencode api get /api/plugin` 可确认 `rokid-remote` 的 `features` 包含 `server/rpc/gui` 且状态 `active`。

> 软链加载时 OpenCode/Bun 会把 import.meta.url 解析成软链路径，`host.mjs` 用 `realpathSync` 找到仓库真实目录后再动态导入 `lib/local-host.js`，因此软链方式可用。

### 方式二：写进全局配置

在 `~/.config/opencode/opencode.json(c)` 的 `plugins` 中加入绝对路径：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/Users/chenlin/Documents/GitHub/rokid-remote/opencode"]
}
```

### 依赖

- OpenCode `2.6.6`（V2 插件 API；GUI 插件 contract `1.22`）
- 侧栏面板用 `ui.embed` 内嵌本机 Web 面板，插件申请能力：`embeds`、`server-rpc`（Desktop）
- 投屏/设备功能需要本机 `adb`、仓库内 `vendor/scrcpy-server*`、`node_modules/react*`（与 DSH 版一致）

## 使用

### 桌面 GUI 面板

- 命令面板 / 斜杠命令 `/rokid-remote`，或会话右侧「+」菜单选 **Rokid Remote**（会话侧栏页签，`width: 560`）。
- 面板渲染 `ui.embed({ key: "rokid-embed", embed, w: "full", h: "full", grow: 1, minW: 0, minH: 0 })`：调用 RPC `rokid-remote.status` 取宿主地址，`Embeds.CreateAsync({ url: themedUrl })` 创建内嵌 web surface（URL 带 `?theme=dark|light` 跟随 OpenCode 当前主题）。
- 交互关键点（对齐 OpenCode Desktop 上已验证可交互的 `hermes-panel`）：`ui.embed` 带稳定 `key`；渲染树不包 `view.Memo`；`CreateAsync` 不传固定 `width/height`，viewport 由宿主按实际布局自动同步；面板激活/打开 / 窗口重新可见后调用 `Layout.Focus("rokid-embed")`。
- 主题切换、重新加载命令会重建内嵌页（先建新页再关旧页）；失败时面板内显示原因、**重试** 与 **在浏览器打开**（回退到 `http://127.0.0.1:45731`）。

### Agent 工具

#### `rokid_remote`

单一 `action` 入口（参数见工具 schema）：

| action | 说明 |
|---|---|
| `state` | 设备状态（serial / 型号 / 电量 / Display / 桥 / adb watchdog） |
| `screenshot` | 截屏 PNG 保存到临时目录，返回路径（`$ROKID_REMOTE_SCREENSHOT_DIR` 可覆盖） |
| `tap` / `swipe` / `key` | 输入注入（`normalized=true` 用 0..1 坐标） |
| `connect` | `{serial}` 或 `{host, port}` 连接设备 |
| `refresh` | 检查 adb 并重置投屏流 |
| `display` | 切换 Display `{displayId}` |
| `scrcpy_status` / `scrcpy_stop` | scrcpy 会话查询/停止 |
| `mrc_status` / `mrc_start` / `mrc_stop` | MRC 状态与启停（`strategy: rgb\|gray`、`manual`、`latch`） |
| `bridge` / `bridge_connect` / `bridge_disconnect` | UXR 测试桥转发与 adb forward 管理 |

#### `rokid_remote_command`

命令中心注册表：`action=list|run|status|stop`，数据落盘 `~/.rokid-remote/commands.json`（`ROKID_REMOTE_COMMAND_FILE` 可覆盖）；只能运行注册表里的命令，ADB 命令自动加 `-s <serial>`。

### RPC

- id：`rokid-remote`
- 方法：`status`（入参 `{}`，返回 `{ ok, url, port, reused }`；HTTP 调用需包一层 `{"input": {}}`）

```sh
opencode api post /api/rpc/rokid-remote/status --data '{"input":{}}'
curl http://127.0.0.1:45731/remote/state
curl http://127.0.0.1:45731/remote/command/state
```

## 配置

与 DSH 版共用全部已有环境变量（`ROKID_REMOTE_SERIAL`、`ROKID_REMOTE_CONFIG`、`ROKID_REMOTE_ADB`、`ROKID_REMOTE_SCRCPY_*`、`ROKID_REMOTE_MRC_*` 等），另外：

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `ROKID_REMOTE_OPENCODE_PORT` | OpenCode 本机宿主首选端口（也兼容 `ROKID_REMOTE_WEB_PORT`） | `45731`（占用时顺延 10 个端口，再回退系统分配） |
| `ROKID_REMOTE_OPENCODE_HOST` | OpenCode 本机宿主监听地址 | `127.0.0.1` |
| `ROKID_REMOTE_OPENCODE_KEEPALIVE` | 插件卸载/热重载时是否保留宿主（`0` 关闭，测试用） | 开启 |
| `ROKID_REMOTE_SCREENSHOT_DIR` | `rokid_remote` 截屏保存目录 | `<tmpdir>/rokid-remote` |

## 注意事项

- 同一台机器上可能有多个 OpenCode server 进程（桌面端 / CLI / 独立 Web 版）。每个 OpenCode server 进程各自持有一份本机宿主：首选 45731，被占用时顺延端口，**不复用其它进程的宿主**（复用会让宿主随另一个进程退出而消失）；GUI 面板通过 RPC 取当前进程的实际地址，聚焦时发现地址变化会自动重建内嵌页。
- MRC 取流不再由各宿主进程内嵌：宿主 `/remote/mrc/stream` 会按需发现/拉起独立服务进程 `standalone/mrc-service.js`（registry `<配置目录>/mrc-service.json`，默认端口 45739），DSH / OpenCode / standalone 面板共享同一路 WebRTC 上游；设备流归属由 `<配置目录>/mrc-leases/` 抢占式租约决定（聚焦即抢、失焦保留、隐藏进入后台宽限并保留 active/租约，被 focused 抢占即让出，到期无可见客户端才释放）。OpenCode 侧默认 `ROKID_REMOTE_APP=OpenCode`；`ROKID_REMOTE_MRC_SERVICE=0` 可回退进程内 Hub。
- 插件卸载/热重载默认保活宿主（`ROKID_REMOTE_OPENCODE_KEEPALIVE`），投屏会话与面板后端不会随插件重载断开；OpenCode server 进程退出时宿主一起回收。
- MRC 设备端只允许一个 viewer：独立服务 + 抢占式租约已统一协调 OpenCode 面板、DSH 面板与独立 Web 版的同一设备流（聚焦窗口抢占、其它窗口 standby 不断连）；跨机器场景（两台电脑连同一台设备）仍不在本机租约覆盖范围内。
- 内嵌 Web 面板需要 OpenCode Browser 引擎（WebSocket / WebCodecs）；不可用时自动回退系统浏览器打开同一地址。
- 本子包为 `private` 本地插件，不发布 npm；不设置 `"type": "module"`，服务端入口用 `.mjs`，`gui/init.js` 保持 CommonJS（OpenCode Desktop GUI 插件约定）。

## 验证

```sh
node --test "opencode/test/*.test.mjs"   # 宿主/复用/保活/工具/服务端/GUI 桩（dock/槽位/主题）/清单
node --check lib/local-host.js && node --check standalone/server.js
node --test "test/*.test.js"             # 主工程测试不回归
```

离线测试用 `test/fixtures/fake-adb.mjs`（不需要真机）。
