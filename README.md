# Rokid Remote

面向 **DeepSeek Harness（DSH）** 的 UXR 空间交互控制台插件：一块实时投屏 + 可开关的 UXR 测试模式 + 相机父级控制。

> 看见空间、控制视角、驱动交互。

当前版本 **1.9.0**，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 能力

- **实时投屏**：scrcpy 5.0.1 H264 → WebCodecs `VideoDecoder` → canvas，默认 60fps、按 Display 原生分辨率编码；无 WebCodecs 时回退 adb 截屏轮询。
- **MRC 投屏源（Rokid 设备默认）**：设备端 Rokid MRC 的 Rgb / Gray 投屏接入同一条画面管线——本机 MRC 独立服务用 werift 做设备侧唯一 WebRTC viewer，`/remote/mrc/stream` WS 扇出给所有面板窗口，客户端用 Web Worker + OffscreenCanvas / WebCodecs 解码；Rokid 设备默认来源 `MRC · Gray`，普通设备默认 scrcpy。
- **跨宿主 scrcpy 单上游**：独立本地服务 `standalone/scrcpy-service.js` 持有每设备唯一 scrcpy 会话，多宿主/多窗口按 presence 抢占 active，只给激活窗口发帧解码；MRC 与 scrcpy 互不排斥，同一设备可同时开启。
- **局域网直连**：scrcpy server 反向连回宿主 TCP，跳过 `adb forward`，大幅降低延迟；失败自动回退 adb（配置 `scrcpyTransport: "direct"` 开启）。
- **设备管理**：`adb devices -l` 设备发现（下拉显示 `型号 • serial`）、Display 动态跟随、IP:端口连接弹框、SN 一键复制、电量/系统信息条、刷新（检查 adb 连接 + 重置投屏流 + 请求新关键帧）、掉线自动重连（含 adb server 自愈）。
- **交互注入**：点击/滑动/按键注入；单击画面进入「相机接管」，之后左键=设备端鼠标、右键拖拽旋转、WASD/QE 移动、滚轮、R 归位、双击 Space 退出。
- **UXR 桥**：设备端 `RokidRemote` 服务（WS，默认 47654）：`camera.* / viewer.* / sdk.* / input.* / test_mode.*`。
- **命令中心**：独立插件 `rokid-remote-command-center`，命令注册表 + 侧栏可视化 + agent 工具共用同一份命令。
- **Agent 工具**：`lib/index.js` 注册 `rokid_remote` 工具（与 OpenCode 版对齐）：`state / screenshot / tap / swipe / key / connect / refresh / display / scrcpy_* / mrc_* / bridge*`，进程内调用已注册的 `/remote/*` 路由（同一套实现，不重复业务逻辑）。
- **独立 Web 版**：`node standalone/server.js` 后浏览器直开完整面板，不依赖 DSH 宿主（`npm run standalone`）。

## 组成

| 部分 | 位置 | 职责 |
|---|---|---|
| 服务端 | `lib/index.js` | `/remote/*` 路由与 WS 升级：设备状态、截屏、tap/swipe/key、刷新、桥透传、Display 切换、scrcpy 流/控制 WS、MRC 起停与流 WS；adb watchdog（2s 检查、失败 2s/4s 退避；3s `adb devices` 探针异常时直接 SIGKILL 5037 的 adb 监听者 → `start-server` → 复验，不使用会卡死的 `adb kill-server`；`adb connect` 失败且 TCP 可达时最多 3 轮重启并重连全部可达 TCP 设备） |
| 设备层 | `src/device.js` | adb 封装（设备发现、详情、Display、配置持久化、截屏、坐标换算、输入注入、connect 输出校验） |
| scrcpy | `src/scrcpy/` | scrcpy 3.x 协议：会话握手、H264 Annex-B 切分、AU 组装、触摸注入、display_id 选择、直连传输 |
| 多播中枢 | `src/scrcpy/hub.js` | 一个设备一条流、多页签共享；active/standby 抢占仲裁（presence + 抢占租约，只给 active 发帧，失焦保留、隐藏进后台宽限（默认 5 分钟，`bgGraceMs`，被 focused 抢占即让出）；无人观看 20s 自动停；Display 跟随（3s 复查 + 防抖重开）；会话意外结束自动重启；`reset()` 静默重启会话（客户端 WS 不断） |
| scrcpy 独立服务 | `src/scrcpy/service.js`、`src/scrcpy/service-client.js`、`standalone/scrcpy-service.js` | 本机唯一 scrcpy gateway（registry `scrcpy-service.json`，默认 45740，token 鉴权）与宿主发现/拉起/代理；独立租约目录 `scrcpy-leases/` |
| MRC 上游 / 中枢 | `src/mrc/` | `upstream.js`（werift 接设备 WebRTC，设备侧唯一 viewer）、`rtp-h264.js`（RTP→Annex-B AU）、`hub.js`（presence 仲裁 + 可选抢占租约：只向 active 窗口发帧、standby 不断连、90s 宽限、PLI 关键帧请求、断线退避重连）、`service.js` / `service-client.js`（独立 MRC 服务、宿主流代理）；租约实现共用 `src/lease.js` 的 `DeviceLease` |
| WebSocket | `src/ws.js` | 极简 RFC 6455 服务端（握手/掩码/分片/ping-pong），不依赖 `ws` 包；HTTP 流与 MRC 流/控制共用 |
| 控制通道 | `src/bridge.js` + `src/ws.js` | 桥协议校验、`adb forward` 通道、探活/状态；错误区分 `bridge-no-listener / bridge-timeout / bridge-unreachable` |
| 客户端 | `lib/client.js` | 右侧边栏页签 + DSH 会话头 utilities 图标入口（`conversation.session.header.utilities`，点击打开/聚焦右侧栏；不再注册左侧栏 `sidebar.panellist` + `main` 全局面板入口，侧栏 / 更多菜单里不显示 Rokid Remote；手写 ModuleLoader chunk，无构建步骤）：设备下拉 / 信息条（SN/电量/系统）、Display 来源下拉（MRC · Rgb/Gray + SCRCPY 各 Display）、IP 连接弹框、投屏/控制、截屏/录屏 |
| 工具 | `lib/remote-tool.js` | `rokid_remote` agent 工具（校验/错误映射/截屏落盘），由 `lib/index.js` 进程内调用 `/remote/*` 路由实现 |
| 命令中心 | `plugins/command-center/` | 独立插件：命令注册表、侧栏运行、`rokid_remote_command` 工具 |
| 独立 Web | `standalone/` | 最小 cordis shim + 本机 HTTP 服务：复用 `lib/index.js` 的 `/remote/*` 路由，浏览器直开面板 |

## 路由

```text
GET  /remote/state?serial=         → { ok, device, bridge, adb }
                                    device: connected / serial / ip / port / info / model / size / displays / displayId / battery / devices / stale
                                    battery: { level, scale, percent, status, charging, temperature, voltage }（30s 缓存）
                                    adb: watchdog 状态 { fails, state, restarts, lastError, lastAt }
GET  /remote/screenshot?serial=    → image/png（兜底通道）
POST /remote/clipboard  {text}     → 宿主进程 pbcopy/clip 写系统剪贴板（webview clipboard API 被拒时兜底）
POST /remote/repair/local-network → 修复 macOS 本地网络权限失效（重启宿主/后台 service）
POST /remote/tap        {x,y,normalized?,serial?}
POST /remote/swipe      {from,to,durationMs}
POST /remote/key        {keycode}
POST /remote/connect    {serial} 或 {host,port}   → 事务式：connect 校验 + 在线校验后才写配置；adb server 探针异常会先自愈
                                                    （返回带 adbRestarted）；{remember:false} 只切当前页签（不改全局配置、不停其它设备会话），失败返回 502 且不留半截配置
POST /remote/refresh    {serial?}  → 在线则跳过 adb connect，不在线才补连；adb server 异常先清理重启，connect 失败且 TCP 可达时重连
                                     全部可达 TCP 设备；scrcpy 会话静默重启（客户端 WS 不断）；MRC 上游在跑时请求新关键帧（PLI）；
                                     返回 { ok, serial, adbRestarted?, adbRecoveryFailure?, connected[], reset[] }
POST /remote/display    {displayId,serial?}       → 保存 displayId 并停掉该设备当前投屏会话
GET  /remote/scrcpy                → { sessions: [{serial, transport, scid, width, height, displayId, clients, frames, bytes, ...}] }
POST /remote/scrcpy/stop           → 停会话 {serial?}
GET  /remote/mrc                   → MRC 状态（LAN 直连设备 18080，不经 adb forward；含 userStopped 闩锁）
POST /remote/mrc/start  {strategy?:'rgb'|'gray', manual?, serial?}
                                    → 幂等起流（广播 com.rokid.mrc.server.CAST_CONTROL，strategy=rgb|gray）；不停止同设备 scrcpy（两条链路互不排斥，可同时开启）；
                                      非 manual 起流在用户已停止时返回 { ok:false, stopped:true }，不自动拉起
POST /remote/mrc/stop   {serial?, latch?}          → 广播停流 + 拆本地 hub 上游；latch!==false 时落用户停止闩锁
GET  /remote/mrc/viewer                            → 回退路径：同源反代设备端 /video 页
GET  /remote/mrc/viewer/status
POST /remote/mrc/viewer/offer                      → /status、/offer 透传（仅 mrcLocal=false 时使用）
WS   /remote/mrc/stream?serial=                    → 下行：{type:'config', codec, width, height, ...} 文本 + [1 字节 key 标记|Annex-B AU] 二进制
                                                    上行：{type:'refresh'} → RTCP PLI 请求新 IDR
POST /remote/bridge     {tool,args}          → 校验后转发测试桥；错误码 bad-tool/bad-args→400，
                                              not-configured→503，timeout→504，其它桥错→502
POST /remote/bridge/connect    {port?,remotePort?,serial?}
                                            → 端口写回配置 + adb forward + 探活 → {forwarded,reachable,health}
POST /remote/bridge/disconnect {port?,serial?} → 拆除 adb forward
WS   /remote/stream?serial=&displayId=&maxSize=&bitRate=&maxFps=&visible=&focused=&since=&interactAt=&clientId=
                                  → 下行：{type:'config'|'state'(active|standby)|'end'|'error'} 文本 + [1 字节 key 标记|Annex-B AU] 二进制（只发 active）
                                  → 上行：{type:'touch', action:'down'|'move'|'up', x, y}（0..1 归一化）、{type:'presence', ...}、{type:'control', tool, args}
WS   /remote/control?serial=      → 控制专用通道：{type:'control', tool, args} → {type:'control', tool, result}
                                  → {type:'touch', ...} 注入触摸（服务模式经宿主转独立 scrcpy 服务）
```

路由与 WS 升级由宿主 WebServer 在入口统一鉴权；插件保留自己的 `fence(req)` 围栏兜底。

## 配置

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `ROKID_REMOTE_SERIAL` | 目标设备 serial（如 `192.168.3.102:5555`） | 读 `~/.rokid-remote/config.json`，再回退第一台在线设备 |
| `ROKID_REMOTE_CONFIG` | 配置文件路径（测试注入用） | `~/.rokid-remote/config.json` |
| `ROKID_REMOTE_ADB` | adb 可执行文件 | `adb` |
| `ROKID_REMOTE_BRIDGE_PORT` | UXR 桥本地端口（需 `adb forward`） | 未设置则读 config 的 `bridgePort` |
| `ROKID_REMOTE_BRIDGE_REMOTE_PORT` | 设备侧桥端口（forward 目标） | 与本地端口相同 |
| `ROKID_REMOTE_BRIDGE_HOST` | 桥地址 | `127.0.0.1` |
| `ROKID_REMOTE_MAX_SIZE` | scrcpy 视频长边像素上限（0=原生分辨率） | `0` |
| `ROKID_REMOTE_BIT_RATE` | 视频码率（bps） | `12000000` |
| `ROKID_REMOTE_MAX_FPS` | 帧率上限 | `60` |
| `ROKID_REMOTE_SCRCPY_TRANSPORT` | scrcpy 传输方式（仅直接构造 session 时生效；插件入口 `lib/index.js` 只读 config 的 `scrcpyTransport`） | `adb` |
| `ROKID_REMOTE_SCRCPY_SERVER` | scrcpy-server jar 路径 | 仓库 `vendor/scrcpy-server`（direct 模式用 `vendor/scrcpy-server-direct`） |
| `ROKID_REMOTE_SCRCPY_VERSION` | server 版本串（须与 jar 一致） | `5.0.1` |
| `ROKID_REMOTE_DEBUG` | 打开 scrcpy/流/重连日志 | 关 |
| `ROKID_REMOTE_MAX_CLIENTS` | 同一 scrcpy 会话最多客户端数（0=不限） | `0` |
| `ROKID_REMOTE_SCRCPY_SERVICE` | 设为 `0` 关闭独立 scrcpy 服务与抢占租约，回退进程内 `ScrcpyHub`（旧单进程模式） | 开启 |
| `ROKID_REMOTE_SCRCPY_SERVICE_PORT` | 独立 scrcpy 服务端口（`standalone/scrcpy-service.js`） | `45740` |
| `ROKID_REMOTE_SCRCPY_SERVICE_HOST` | 独立 scrcpy 服务监听地址 | `127.0.0.1` |
| `ROKID_REMOTE_SCRCPY_SERVICE_URL` | 显式指定 scrcpy 服务地址（不做按需拉起；不可用时 fail-open 回退内嵌） | 空 |
| `ROKID_REMOTE_SCRCPY_SERVICE_TOKEN` | 配合 `ROKID_REMOTE_SCRCPY_SERVICE_URL` 指定服务鉴权 token | 空 |
| `ROKID_REMOTE_SCRCPY_LEASE_TTL_MS` | scrcpy 抢占式租约 TTL（ms，独立目录 `scrcpy-leases/`） | `5000` |
| `ROKID_REMOTE_TCP_HOST` | direct 模式宿主监听地址 | 按设备 IP 前 3 段选网卡 |
| `ROKID_REMOTE_MRC_PORT` | 设备端 MRC HTTP/WebRTC 端口 | `18080` |
| `ROKID_REMOTE_MRC_GRACE_MS` | MRC 最后一窗离开后的上游宽限期 | `90000` |
| `ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS` | MRC 观看中周期性 PLI 间隔（0=关闭） | `5000` |
| `ROKID_REMOTE_MRC_SERVICE` | 设为 `0` 关闭独立 MRC 服务与抢占租约，回退进程内 `MrcHub` | 开启 |
| `ROKID_REMOTE_MRC_SERVICE_PORT` | 独立 MRC 服务端口（`standalone/mrc-service.js`） | `45739` |
| `ROKID_REMOTE_MRC_SERVICE_HOST` | 独立 MRC 服务监听地址（非回环会打印安全警告） | `127.0.0.1` |
| `ROKID_REMOTE_MRC_SERVICE_URL` | 显式指定 MRC 服务地址（不做按需拉起；不可用时 fail-open 回退内嵌） | 空 |
| `ROKID_REMOTE_MRC_SERVICE_TOKEN` | 配合 `ROKID_REMOTE_MRC_SERVICE_URL` 指定服务鉴权 token | 空 |
| `ROKID_REMOTE_MRC_LEASE_TTL_MS` | MRC 抢占式租约 TTL（ms）；旧名，兼容保留 | `5000` |
| `ROKID_REMOTE_LEASE_TTL_MS` | 通用抢占式租约 TTL（ms，优先级低于上者与 scrcpy 专用名；未显式传 ttlMs 时对 MRC/scrcpy 生效） | `5000` |
| `ROKID_REMOTE_MRC_BG_GRACE_MS` | MRC 窗口隐藏后的后台宽限（ms，0=立即释放） | `300000` |
| `ROKID_REMOTE_SCRCPY_BG_GRACE_MS` | scrcpy 窗口隐藏后的后台宽限（ms，0=立即停会话） | `300000` |
| `ROKID_REMOTE_APP` | 租约 owner 的应用标识（OpenCode 插件自动设为 `OpenCode`，DSH 默认取 `.app` 包名） | 自动推断 |
| `ROKID_REMOTE_WEB_PORT` | 独立 Web 版端口（`standalone/server.js`） | `45731` |
| `ROKID_REMOTE_WEB_HOST` | 独立 Web 版监听地址 | `127.0.0.1` |

`~/.rokid-remote/config.json` 记录全局默认用户配置 `{ serial, host, port, displayId, displays, bridgePort, bridgeRemotePort, scrcpyTransport }`；**配置跟随会话**：DSH 每个会话/页签（或普通浏览器页签生成的 tab session id）通过 `x-rokid-session`（HTTP）/`?session=`（WS）带会话 key，服务端把 `/remote/connect`（remember）、`/remote/display`、`/remote/bridge/connect` 等写入 `<配置目录>/sessions/<safe>-<hash>.json`（全局默认 + 会话覆盖，`displays` 深合并），不同会话可各自远程不同设备、记忆各自 Display 与桥设置，互不覆盖；无会话 key 的旧客户端 / agent 工具仍读写全局配置。客户端 `source`（scrcpy/MRC）、`mrc-local` 偏好也按会话隔离存储；同设备物理流仍按 IP/SN 规范 key 全局唯一。配置字段说明：
侧栏「连接」写入 host/port/serial；Display 下拉按设备 serial 写入 `displays[serial]`（`displayId` 保留给默认设备）；`/remote/connect` 成功后才落盘。
**多页面/多设备隔离**：每个面板实例各自持有当前设备 serial（初始化取 `?serial=` 或按页签作用域持久化：DSH `sessionId` / `?panel=` / 普通浏览器页签 sessionStorage；切设备只改本实例 state/ref），请求显式带 serial；切换设备用 `POST /remote/connect {serial, remember:true}`（带 `x-rokid-session` 时写本会话配置，不改全局/其它会话；API 也支持 `remember:false` 仅切当前面板），不改全局配置也不停其它设备 hub；同一设备的多窗口共享 scrcpy/MRC 上游，不同设备各自独立（状态/Display/投屏/桥）。流归属用规范 key 聚合：网络设备按 IP（`ip:<ip>`）、USB/本地设备按 SN（`sn:<serial>`），同一设备用不同 serial 写法也不会重复建上游。服务端 `/remote/mrc`、`/remote/mrc/viewer*` 等路由均支持 `?serial=` 指定设备。
服务端每 2s 检查一次配置里的 TCP serial，掉线自动 `adb connect`（offline/unauthorized 先 disconnect，失败按 2s → 4s 退避）。
每轮先跑 3s 的 `adb devices` 探针：daemon 级错误/超时 → 直接 SIGKILL 5037 的 adb 监听者（确认是 adb 才杀）→ 截断超 20MB 的 adb 日志 → `start-server`（8s 超时）→ 复验；不再调用会卡死的 `adb kill-server`。
`adb connect` 失败时只对目标 TCP 做 1s 纯探活：不可达=设备真离线、不动 adb server；可达=server 异常，最多 3 轮「重启复验 → 对全部可达 TCP 设备重新 connect」（轮间 500ms，全成功即停，仍失败下次 tick 继续）。
状态在 `/remote/state` 的 `adb` 字段（`state` / `fails` / `restarts` / `lastError` / `lastAt`）。

## 设备能力配置表（Rokid vs 普通 Android）

`src/device-profiles.js` 维护 Rokid 设备配置表（`ROKID_DEVICE_PROFILES`）：按 `info.model` / `info.name` 匹配，命中才具备对应能力。

- 目前收录 **Rokid Station 3**：`model = RG-station3 / RG_station3` 或 `name = station3` → `mrc: true`、`uxr: true`
- 普通 Android 设备（手机等）匹配不到 → `profile: generic`：`mrc: false`、`uxr: false`，只走 **scrcpy 投屏 + scrcpy 控制（触摸注入）**
- `/remote/state` 的 `device.capabilities` 返回 `{ profile, profileName, rokid, mrc, uxr, scrcpy, scrcpyControl, control }`；新 Rokid 机型只需在表里追加一条
- 服务端强制：非 Rokid 设备的 `/remote/mrc*` 返回 `mrc-unsupported`，`/remote/bridge*`（bridge/connect）返回 `uxr-unsupported`；scrcpy 相关路由不受影响
- 客户端：非 Rokid 设备隐藏 Display 下拉里的 MRC 项并停掉 MRC 轮询；点击/拖动画面直接走 scrcpy 触摸注入，不进入相机接管（UXR 控制器）/右键旋转/WASD/滚轮；Rokid 设备保持 MRC + UXR 控制器行为

## 安装（桌面 profile）

当前版本只适配 **DSH 0.4.0-rc.1**（`package.json` 的 `engines.dsh: "^0.4.0-rc.1"`，不兼容 DSH 0.3.x）。右侧栏入口使用 DSH 0.4 原生 `sidebarRightTabs.register` + `sidebarRight.openTab`，正文/标题走 `sidebar.right.pane.tab` 槽并用宿主注入的 `useTabInfo()` 读取可见态（不依赖 better-sidebar 服务）。宿主提供 React 19，独立 Web 版仍使用本地 React 18；`peerDependencies.react` 同时接受两者。

```sh
cd ~/.dsh/profiles/desktop
pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote
pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote/plugins/command-center   # 可选：命令中心
```

把 `rokid-remote`（以及可选的 `rokid-remote-command-center`）加入 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。
当前桌面 profile 以 `link:` 方式安装（`"rokid-remote": "link:/Users/chenlin/Documents/GitHub/rokid-remote"`，`node_modules/rokid-remote` 是指向仓库的软链）：改完代码在 DSH 里重载 bundle 即可生效；`file:` 是拷贝安装，改完需重新 `pnpm install` 或直接覆盖 profile 的 `node_modules/rokid-remote/` 再重启。重载后在插件管理里确认 `rokid-remote` 不再报 `incompatible-version` 且状态为 enabled/ready，再从会话头 utilities 图标或左侧栏入口打开面板验证。

## 独立 Web 版（浏览器直开）

不启动 DSH 也可以在本机浏览器里用完整面板（复用同一套 `/remote/*` 路由与 scrcpy/MRC 内核）：

```sh
npm install          # 需要 react-dom（devDependency）
node standalone/server.js
# 浏览器打开 http://127.0.0.1:45731
```

- 端口/宿主可用 `ROKID_REMOTE_WEB_PORT`、`ROKID_REMOTE_WEB_HOST` 覆盖。
- 浏览器必须能连到本机服务；截图/录屏走浏览器 Canvas，scrcpy 画面走 WebCodecs，MRC 画面走本机宿主转发。
- MRC 取流由独立服务进程 `standalone/mrc-service.js` 统一持有设备侧唯一 viewer，独立 Web 版 / DSH / OpenCode 面板经宿主代理共享同一路流并由抢占式租约仲裁（聚焦窗口抢占、其它窗口 standby、隐藏进入后台宽限并保留 active/租约）；宿主也可用 `ROKID_REMOTE_MRC_SERVICE=0` 回退进程内 Hub（此时不要多宿主同时拉同一台设备 MRC）。scrcpy 同样由独立服务 `standalone/scrcpy-service.js` 统一持有每设备唯一会话（registry/端口/租约独立，可与 MRC 同设备同时运行），`ROKID_REMOTE_SCRCPY_SERVICE=0` 可关闭。

## OpenCode 插件（`opencode/`）

`opencode/` 是同一套内核的 OpenCode 插件包（服务端 + Desktop GUI 面板），详见 [opencode/README.md](opencode/README.md)：

- 服务端 `opencode/server.mjs`：在 OpenCode server 进程内启动 `lib/local-host.js`（复用 `/remote/*` 与 `/remote/command/*` 路由），注册 `rokid_remote`、`rokid_remote_command` 工具与 `rokid-remote.status` RPC。
- GUI `opencode/gui/`：会话侧栏「Rokid Remote」面板，通过 RPC 拿到宿主地址后用 `Embeds` 内嵌现有 Web 面板；命令 `/rokid-remote` 打开。
- 安装：把 `opencode/` 软链进 `~/.config/opencode/plugins/opencode-rokid-remote`（或写进 `opencode.json` 的 `plugins`）；验证：`npm run test:opencode`。

## 实时画面（scrcpy）

不调用桌面 scrcpy 客户端，直接按协议跟设备说话（`src/scrcpy/session.js`）。

**两种传输：**

- `adb`（默认）：`adb push` → `adb forward` → `adb shell app_process` 起 server，宿主经 forward 连 video/control 两条 socket。
- `direct`（局域网低延迟）：宿主 `net.Server` 监听临时端口，server 用 `tcp_host=<宿主 LAN IP> tcp_port=<port>` 反向连回（video → control）。跳过 forward，延迟显著下降（实测 p50 31.5→12.1ms、p95 196→33ms）；失败自动回退 adb。

切换方式：`~/.rokid-remote/config.json` 写 `scrcpyTransport: "direct"`（插件入口只读这里；`ROKID_REMOTE_SCRCPY_TRANSPORT` 仅在直接构造 session 时生效）。要求宿主与设备同网段（宿主按设备 IP 前 3 段选网卡）。

**独立服务与 active/standby（跨宿主单上游）：** scrcpy 取流由独立服务进程 `standalone/scrcpy-service.js`（核心 `src/scrcpy/service.js`）持有每设备唯一 scrcpy 会话，registry `<配置目录>/scrcpy-service.json`（默认端口 45740，控制端点/WS 使用随机 token 鉴权），DSH / OpenCode / standalone 面板经宿主 `/remote/stream` 透明代理接入；服务不可用时 fail-open 回退进程内 `ScrcpyHub`（`ROKID_REMOTE_SCRCPY_SERVICE=0` 强制旧单进程模式）。`ScrcpyHub` 支持 presence 与抢占式租约（独立目录 `<配置目录>/scrcpy-leases/`）：可见且聚焦窗口抢占 active，失焦保留、隐藏/断开进后台宽限（默认 5 分钟，`ROKID_REMOTE_SCRCPY_BG_GRACE_MS`；期间被抢占即让出；宽限期到期且无可见客户端才停会话，隐藏窗口的 WS 保持连接，重新可见时凭 presence 直接恢复新会话），只有 active 收帧，其它窗口保持 WS 收 `state:standby`，切回时补 config + 等关键帧接管；同一设备多个宿主/窗口不再各起一条 scrcpy server，也不会再在启动/停止时无条件 `kill -9` 其它宿主的 server 或删除共享固定名 jar（`scrcpy-server-<ver>` 由下次 push 原子覆盖，残留清理只在显式 `cleanupStale: true` 时执行）。MRC 与 scrcpy 是两条独立链路（独立服务/registry/端口/租约/停止），同一设备可同时开启 MRC 与 scrcpy。

**握手细节：**

1. `adb push vendor/scrcpy-server[-direct]` → `/data/local/tmp/scrcpy-server-<ver>_<scid>`
2. adb 模式 `adb forward tcp:<port> localabstract:scrcpy_<scid>`；direct 模式跳过
3. `adb shell CLASSPATH=... app_process / com.genymobile.scrcpy.Server <ver> tunnel_forward=<bool> send_frame_meta=true max_size= video_bit_rate= max_fps= video_codec=h264 video_codec_options=i-frame-interval=<n> ... [crop= + display_id= + tcp_host= + tcp_port=]`
4. 先连视频 socket，收 `1B dummy` 后再连控制 socket：server 的 `DesktopConnection` 会阻塞在 control accept，两路就绪后才发 `64B 设备名 + 4B codec + 8B 宽高`；direct 模式由 server 主动连回
5. `scid` 是 8 位 hex 且必须 ≤ `0x7fffffff`；forward 的 TCP 监听早于设备端 abstract socket，握手失败要重连重试

`send_frame_meta=true` 时每包带 `[8B PTS][4B size]`，宿主按 meta 切帧（不再等下一帧首 NAL，省 1 帧）；SPS/PPS 随关键帧解析并缓存，晚加入的客户端在首个关键帧前补发参数集。

**多屏 / 眼镜屏**：`/remote/state` 用 `dumpsys display` 列出 Display；面板「显示」下拉列出全部有效屏（内置 / 外接 / 虚拟），只排除工具链自建的虚拟屏（owner 或 name 含 `mrc` / `scrcpy` 的 VIRTUAL 屏，避免 3840×1200 重复出现和「自己投自己」）；虚拟屏标「（虚拟）」，3840×1200 的眼镜屏标「（眼镜）」。**默认**仍选**眼镜屏**——`type EXTERNAL` 或 3840×1200 那块（HDMI「Rokid Max 3」），其次按面积最大兜底；config 的 displayId 且当前真实存在时优先。眼镜屏 id 会随插拔/场景变化，hub 每 3s 复查、连续两次指向新屏才重开会话（防抖）。画布改为等比「完整显示」（横向 + 纵向双约束），「1:1」逐像素查看并可滚动。

**立体屏裁剪**：只对 3840×1200 的左右并排眼镜屏裁左眼 1920×1200（`crop=1920:1200:0:0`），带宽减半；客户端画左半，触摸/指针坐标按左半折算；单屏设备与外接显示器直通完整画面。

**截屏 / 录屏**（画面右下角悬浮按钮）：截屏从 canvas `toBlob('image/png')`，无 WebCodecs 时走 `/remote/screenshot`；录屏 `canvas.captureStream(30)` + `MediaRecorder` → WebM。

## 实时画面（MRC 备选源）

侧栏「显示」下拉除 scrcpy 的各 Display 外，还有 **MRC · Rgb / MRC · Gray** 两项（选项带分辨率 `MRC · Rgb · 1920×1200`），用于把画面切到设备端 MRC（Rokid MRC Server）的投屏输出：

- 起流：插件向设备发 `adb shell am broadcast -a com.rokid.mrc.server.CAST_CONTROL --ez start true --es strategy ost-rgb|ost-gray`（不依赖 App 内按钮，也不依赖 producer app）；`/remote/mrc/start` 幂等（设备已在同策略推流时复用，不再广播重启）并按 serial 串行化；不停止同设备 scrcpy 会话（MRC 与 scrcpy 互不排斥，同一设备可同时开启）。
- 独立服务：本机 MRC 取流由独立服务进程 `standalone/mrc-service.js`（核心 `src/mrc/service.js`）持有唯一 `MrcHub` + WebRTC 上游，每个设备只建一路 viewer；DSH / OpenCode / standalone 面板的 `/remote/mrc/stream` 经宿主透明代理到该服务（携带 `app / participant / clientId`），跨宿主共享同一路 H.264，不再互相 takeover。服务监听后写 `<配置目录>/mrc-service.json`（默认端口 45739，token 鉴权），宿主首次需要流时按需 detached 拉起并做健康检查；服务不可用时 fail-open 回退进程内 `MrcHub`（`ROKID_REMOTE_MRC_SERVICE=0` 强制单进程模式）。最后一窗以非隐藏原因离开 90s 宽限（`ROKID_REMOTE_MRC_GRACE_MS`）；窗口隐藏进入后台宽限默认 5 分钟（`ROKID_REMOTE_MRC_BG_GRACE_MS`，0 = 立即释放），期间保留 active 连接、租约续租与上游，不降级 standby、不拆画布/解码器；被其它 focused 窗口/宿主 claim 时立即让出；到期且无可见客户端才释放租约与上游。
- 抢占式租约与激活仲裁：按设备 canonical key 在 `<配置目录>/mrc-leases/` 维护抢占式租约（scrcpy 使用独立的 `<配置目录>/scrcpy-leases/`，两者互不影响，可同设备并行）（`owner / app / pid / clientId / TTL`，owner 心跳续租）。可见且聚焦的页面立即覆盖租约抢流；可见窗口失焦**不断开、不主动让出**，租约保留；只有另一个 focused 页面（同窗口多面板按最近交互 `interactAt`，跨宿主由 `ROKID_REMOTE_APP` 标识应用）请求流时才抢占，旧 active 变 `standby` 但保持 WS（补发 config + 关键帧/PLI，不重建上游）；隐藏保留 active/租约至后台宽限到期，明确断开/停止才释放租约并由下一可见页面接手（上游若仍在后台宽限内直接复用）；外部租约占着设备流时本地 Hub 停上游、全部本地窗口 standby，租约释放/过期后自动接手。
- 稳定性：上游 start/stop 竞态有中止守卫（不留僵尸 viewer）；上游断线立即重试一次，之后 0.8s 起指数退避（封顶 15s）；客户端 WS 断线固定 300ms 重连（仅可见窗口）；建连成功即发 PLI 要 IDR，观看中每 5s PLI 保活（`ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS=0` 关闭）；解码队列超 8 帧先丢 delta 并请求新 IDR。
- 停流：点「停止投屏」或切回 scrcpy 时发 `--ez start false`，同时拆掉本地 hub 上游并落「用户停止」闩锁——窗口轮询 / 回前台 / 多窗口自动起流都不会再把流拉起（`/remote/mrc` 的 `userStopped` 可见），只有点「开始投屏」（`manual:true`）恢复；`/remote/mrc` 里可看到 `state/width/height/strategy`。启动/关闭过程中按钮显示「启动中…/关闭中…」且不可交互，状态条以设备真实状态为准（`空闲` 即停止完成）。
- 多窗口策略：以设备端 `/status` 的 `effectiveStrategyId`（`ost-rgb`/`ost-gray`）为唯一权威；轮询发现真实策略与自己的选择不一致就切换并提示「已同步」。
- 回退路径：内嵌播放页 `http://<设备IP>:18080/video` 经同源反代 `GET /remote/mrc/viewer` 加载（端点改写、SSE 关闭、500ms 轮询兜底），只在 localStorage `rokid-remote:mrc-local` 设为 `0`（禁用本地流）时使用；WS 断线不再自动回退 iframe，避免两个 viewer 互踢。
- 前提：设备上的 MRC Server 需包含 release 版 `CAST_CONTROL` 广播接收器与 `/video` 路由（1.5.x 起，见 MRC 仓库 `feat/mrc-video-only`）；不满足时下拉会显示「MRC 画面不可用」并保留 scrcpy 路径。
- 延迟：设备 /status 实测 `cameraImageLatencyMs≈72`、`unityCompositeLatencyMs≈7.6`；本链路只增加 depacketize（~2ms）+ 本地 WS（<1ms）+ 硬件解码。更细的方案选型与实测见 [docs/mrc-multiwindow-fanout-design.md](docs/mrc-multiwindow-fanout-design.md)。

## 交互与相机接管

面板没有测试桥 UI；相机控制直接叠在投屏画面上：

| 操作 | 行为 |
|------|------|
| 单击画面 | 进入交互：`POST /remote/bridge/connect` + `camera.attach` + `input.activate`（记住原模块），位姿从原点起步 |
| 移动鼠标 | 按画面坐标把鼠标射线指向指针位置（`input.pointer`，8ms 合并且只保最新） |
| 左键 | 设备端鼠标左键：选中 / 触发（`input.click_down` / `input.click_up`） |
| 按住右键拖动 | 旋转相机（水平 yaw / 垂直 pitch，pitch 限 ±80°） |
| `W` `A` `S` `D` | 相对当前朝向前后左右移动（1.5 m/s，`Shift` 加速到 4.5 m/s） |
| `Q` `E` | 升降 |
| 鼠标滚轮 | 转发给设备：抓取时调射线距离、UGUI 区域滚动（`input.scroll`） |
| `R` | 控制器位姿归零，视角回默认 |
| 双击 `Space` | 退出相机接管（`camera.detach` + 退出交互） |

窗口失焦/关闭页签会释放接管，切回接管前的交互模块。

## UXR 控制服务（设备端桥）

协议见 [docs/bridge-protocol.md](docs/bridge-protocol.md)；SDK 侧实现在 `rokid_uxr_sdk/Runtime/Scripts/Module/RokidRemote/`。

- 工具：`camera.attach / camera.detach / camera.set_pose`、`viewer.set_pose / viewer.reset`、`sdk.health / sdk.state`、`input.activate / input.deactivate / input.pointer / input.hover / input.click_down / input.click_up / input.scroll / input.press / input.release`、`test_mode.enable / test_mode.disable / test_mode.reset`。
- 设备端监听 `127.0.0.1:47654`，宿主经 `adb forward tcp:47654 tcp:47654` 接入；插件在桥不可达时自动补 forward，并区分「端口没监听 / 超时 / 不可达」。
- 高频指令（指针/悬停/姿态）在服务端 latest-wins 合并，不排队。

离线手测：

```sh
node test/fixtures/mock-bridge.mjs 47654     # ws://127.0.0.1:47654
node --test test/bridge.test.js              # 假 adb + WS 假桥
```

## 命令中心（独立插件）

`plugins/command-center/`（包名 `rokid-remote-command-center`）：通用命令注册表，右侧边栏「命令中心」页签可视化搜索/填参/运行/停止/看输出；agent 通过 `rokid_remote_command` 工具运行同一份命令。数据落盘 `~/.rokid-remote/commands.json`，首次用 ADB/CMD 32 条种子播种；ADB 命令自动加 `-s <serial>`，只运行注册表里的命令，不做任意 shell 透传。

## 设计约束

- **输入进现有链路**：测试模式强制 `InputModuleType.Mouse`，事件仍走 `MouseEventInput → MouseRayPose → MouseRayCaster → EventSystem`，不另造点击系统。
- **相机控父级**：`RKCameraRig` 局部 pose 归 SLAM；测试位姿作用于 `ViewerRoot`（`W = P × H`），`viewer.reset()` 归零。
- **观察者是整体**：`MouseRayInteractor` 不在相机子树内，`ViewerRoot` 需同时覆盖相机与交互器。
- **双轨验证**：系统级（adb 输入 / 真实鼠标）验「用户真能这样操作」，测试模式验「逻辑与空间关系」，两者互不替代。

## 验证

```sh
node --check lib/index.js && node --check lib/client.js && node --check src/device.js && node --check src/bridge.js
node --test "test/*.test.js"
awf check
```

`node --test` 的 session 用例用假 adb + 假 scrcpy server 把「握手 → 帧解析 → 控制包字节」整条链路跑通，不需要真机。

真机手测：

```sh
adb devices                       # 设备在线
node --test "test/*.test.js"
# 打开侧栏页签：画面 ~60fps、单击进入交互、R 归位、双击 Space 退出
adb logcat -s Unity | grep -iE "MouseEventInput|VirtualController|OnTouchEvent"
```

## 当前能力范围

scrcpy 与 MRC 双源投屏（MRC 本地解码 + 多窗口/跨宿主仲裁 + 后台宽限 + Worker/OffscreenCanvas）、Rokid 设备默认 MRC·Gray、设备下拉与信息条（SN 复制 / 电量 / 系统）、刷新（adb 连接检查 + 投屏流重建）、显示来源下拉、画布完整显示 / 1:1、DSH 0.4 右侧栏/会话头图标/左侧栏入口、独立 Web 版、OpenCode 插件、交互注入、相机接管、桥通道、命令中心。

已知限制：

- 直连模式要求宿主与设备同网段；跨网段/多网卡会回退 adb。
- 不支持键盘注入；没有独立测试模式 UI（相机控制叠在投屏画面上）。
- 眼镜屏截图受 `FLAG_SECURE` 影响可能全黑，请以投屏流为准。
- 设备端需安装含 `RokidRemote` 模块的 SDK 构建（47654 才会监听）。
- MRC 依赖设备端 MRC Server 1.5.x（含 `CAST_CONTROL` 与 `/video`）；本机多宿主由独立服务 + 抢占式租约统一协调，跨机器（两台电脑连同一台设备）仍不支持。
