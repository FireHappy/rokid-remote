# Changelog

本文件记录 Rokid Remote 的版本变更，格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Changed
- 移除 DSH 左侧栏全局面板入口（`sidebar.panellist` + `main` keyed slot 注册）：Rokid Remote 不再出现在左侧栏 / 「更多」菜单；保留右侧栏 「Rokid Remote」页签与会话头 utilities 图标入口。
- 后台宽限（MRC / scrcpy 统一）：窗口隐藏/所有客户端不可见后不再立即释放上游或停 scrcpy 会话，改为进入后台宽限默认 **5 分钟**（`bgGraceMs`，MRC env `ROKID_REMOTE_MRC_BG_GRACE_MS`、scrcpy env `ROKID_REMOTE_SCRCPY_BG_GRACE_MS`，0 = 立即释放/停，恢复旧行为）；宽限期内在后台**保留租约与 active**（全部窗口隐藏不再降级 standby、不拆画布/解码器，租约由隐藏的 active 续租），其它 focused 可见窗口/宿主出现时仍立即让出租约并让出（不双 viewer）；重新可见/新订阅回来直接复用原上游/会话，不重建；到期且无可见客户端才真正释放/停会话并清 entry。租约类 `MrcLease` 更名为 `DeviceLease`，`src/mrc/lease.js` 迁至 `src/lease.js`（租约目录不变；TTL env 新增通用名 `ROKID_REMOTE_LEASE_TTL_MS`，旧 `ROKID_REMOTE_MRC_LEASE_TTL_MS` 仍兼容）。
- 适配 DSH **0.4.0-rc.1**：`package.json` 增加 `engines.dsh: "^0.4.0-rc.1"`（只声明 0.4.x，不兼容 0.3，不依赖 version exemption）；`dsh.client.inject` 对应的 `@deepseek-ai/dsh-client-locale` / `@deepseek-ai/dsh-client-ui-slots` peerDependencies 升到 `^0.4.0-rc.1`；`react` peer 范围改为 `^18.2.0 || ^19.3.1`（DSH 0.4 宿主 React 19，独立 Web 版保留 React 18）；`@deepseek-ai/cordis` 的 `^4.0.5` 已覆盖宿主 4.3.0，无需放宽。
- DSH 0.4 右侧栏 API 迁移：会话头 utilities 入口改为通过原生 `ctx.sidebarRight.openTab('rokid-remote')` 打开/聚焦当前会话页签，并用 `ctx.sidebarRightTabs.register()` 登记页签类型（`id`/`kind` 均为 `rokid-remote`，含引导入口卡片），移除 better-sidebar 适配与 `ctx.inject(['betterSidebar'])`；`exports.inject` 现为 `['slots', 'sidebarRight', 'sidebarRightTabs']`。正文/标题仍走 `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title` 槽，正文通过宿主注入的 `useTabInfo()` 读取 `tab.visible` 驱动会话头按钮选中态；左侧栏 `sidebar.panellist` + `main` 与 `/remote/*` 路由 API 不变。

### Fixed
- 复核修复（DEV-057）：scrcpy 后台宽限到期停会话后，同一隐藏 WS 重新可见会重建会话但不再武装租约心跳（`_ensureLeaseTimer` 只在 addClient 调用）→ 租约过期、外部宿主 claim 后本地不让出（双 viewer 风险）；`updatePresence` 在有客户端且配置租约时重新 `_ensureLeaseTimer`，并补 3 条回归测试（复活后续租 + 外部 claim 立即让出；两个 Hub 的「全部隐藏保留租约期间外部 claim」立即让出）；同时修复 MRC 主线程重连的旧 socket `onclose` 竞态（connect 内改用局部 `sock` 变量并在 handler 里校验 `ws === sock`，避免 CLOSING 窗口 old socket 把新 socket 置空；补 `let sock = null` 声明，`no-undef` 静态检查通过）；移除 `refreshState` 失败分支里残留的 `setOnline(false)`（`online` 已是派生值，未声明标识符在 strict 模式下会二次抛 `ReferenceError`，导致状态读取失败的错误提示走不到）。
- 切页签回来 MRC 画面黑一下：隐藏窗口不再关闭 MRC WebSocket / 卸载画布 / 拆解码器（`lib/client.js` hidden 时只上报 `presence.visible=false`，不再 `close('hidden')` 也不再按 `docVisible` 卸载 canvas/重建 effect）；`MrcHub` / `ScrcpyHub` 在全部窗口不可见时保留 active 连接、租约续租与上游，不再 `_applyActive(entry, null)` 下发 `state:standby`（客户端因此不 `closeDecoder`），切回页签直接续帧、不重建上游也不重发 config；外部租约 focused 抢占仍立即让出（standby + suspendForLease）。恢复可见时若 WS 已断（如 5 分钟后台宽限到期被释放），客户端立即重连（worker 模式由 presence 唤醒）。
- adb server 异常时自愈不可靠：不再调用可能卡死的 `adb kill-server`（adb 33.0.1 实测 `adb_server_cleanup()` 的 `kick_all_transports()` 阻塞在 `std::thread::join()`，5037 一直被占，之后所有 adb 命令报 `ADB server didn't ACK` / `Address already in use`）——watchdog 每 2s 用 3s `adb devices` 探针检查（daemon 级错误/超时），发现异常直接 `lsof` 找 5037 监听者、`ps` 确认是 adb 后 SIGKILL，再 `adb start-server`（8s 超时）并复验；重启前截断超过 20MB 的 adb server 日志。
- `adb connect` 失败时只对目标 TCP 做 1s 纯探活：不可达视为设备真离线、不动 adb server（修复配置的 TCP 设备长期不可达时反复重启 adb 踢掉其它在线设备）；可达则最多 3 轮「清理重启 → 对全部可达 TCP 设备重新 connect」（轮间 500ms，全成功即停，仍失败下次 tick 继续，不无限循环），并携带已知在线 TCP 设备，避免重启时把它们踢掉。`/remote/connect`、`/remote/refresh` 与 watchdog 均接入该逻辑，`/remote/connect` 失败返回 502、`/remote/refresh` 在 `connected[]` 中如实报告；新增 `adbServerOptions` 注入与单测/集成测试（假 adb + 本地 TCP 监听）。

## [1.9.0] - 2026-12-25

### Added
- DSH 会话头 utilities 图标行入口：`lib/client.js` 在 `conversation.session.header.utilities` 注册「Rokid Remote」图标按钮（与会话面板/工作流/Logcat/工作台开关同一行），点击通过 better-sidebar `openTab` 打开或聚焦右侧栏 Rokid Remote 页签；两条右侧栏页签渲染路径（better-sidebar 原生适配 + 原生 `sidebar.right.pane.tab` 槽）上报 visible 驱动按钮选中态；按钮尺寸/间距与 awf/Logcat 对齐并随宿主 root font-size 缩放。
- DSH 左侧栏入口：`lib/client.js` 通过宿主公开的 `sidebar.panellist` + `main` keyed slot 注册「Rokid Remote」图标与全局面板（复用现有面板，稳定全局 panelKey 避免重启丢会话配置，仅 macOS 桌面叠加窗口 chrome 顶部留白），原右侧栏页签（原生槽 + better-sidebar）保留不变；插件卸载时一并清理注册。

### Fixed
- scrcpy 画面正常出帧但面板一直显示「流断开，点此重连」：`VideoDecoder` error 后进入 error/重建态，后续关键帧重建解码器并恢复画面时没有任何路径把 mode 恢复为 live 或清空错误提示；现在仅当前解码器在正常播放态输出首帧时自动回到 live 并清空提示（迟到/旧解码器帧与 evicted/ended/standby/error 状态不会被覆盖），queueGuard 重建提示也会在新解码器出帧后清除，`__rokidForceDecoderError` 改为走真实 decoder error 路径，新增 headless 状态机回归测试。

## [1.8.0] - 2026-12-25

### Added
- scrcpy 独立本地服务 + 抢占式 active/standby 仲裁：新增 `standalone/scrcpy-service.js` / `src/scrcpy/service.js`（本机唯一 scrcpy gateway，按设备只维护一路 scrcpy 上游；registry `<配置目录>/scrcpy-service.json`，默认端口 45740，控制端点/WS 用随机 token 鉴权；宿主按需 detached 拉起、fail-open 回退进程内 Hub）与 `src/scrcpy/service-client.js`；`ScrcpyHub` 支持 presence（visible/focused/since/interactAt）与抢占式租约（独立目录 `scrcpy-leases/`，与 MRC 租约互不干扰），focused 窗口抢占、失焦保留、隐藏/断开释放，只有 active 收帧，standby 保持 WS 等 config+关键帧；宿主 `/remote/stream` 透明代理到服务（保留控制指令本地处理），`/remote/stream`、`/remote/control` 触摸与 `/remote/scrcpy`、`/remote/scrcpy/stop`、`/remote/refresh`、`/remote/display` 同步服务；面板 scrcpy 流上报 presence 并处理 `state:active|standby`，standby 释放解码器、显示占位，切回自动等关键帧接管。MRC 与 scrcpy 仍完全独立：独立服务/registry/端口/租约/停止，同一设备可同时开启。`ROKID_REMOTE_SCRCPY_SERVICE=0` 可关闭独立服务回退旧单进程模式。

### Fixed
- scrcpy 流反复断开重连/多宿主互杀：`ScrcpySession` 启动前默认不再扫描并 `kill -9` 设备上全部 `com.genymobile.scrcpy.Server`、不再删除全部 `localabstract:scrcpy_*` forward，避免一个宿主/窗口启动把另一个正在使用的会话杀掉；固定文件名 `scrcpy-server-<ver>` jar 是设备级共享资源，正常 stop 不再 `rm -f`、启动也不默认 `find -delete` 其它版本 jar（只释放自己的 socket/forward/进程，固定 jar 由下次 push 原子覆盖），仅在显式 `cleanupStale: true` 时才执行残留清理；单上游由服务与租约保证。
- adb watchdog 在配置的设备长期不可达时会反复 `kill-server/start-server`，把其它在线 transport（含刚连上的新设备）一起踢掉；现在只有没有任何其它在线设备时才重启 adb server。

## [1.7.2] - 2026-12-25

### Fixed
- MRC 本地网络权限失效导致所有客户端 `fetch failed`：独立 MRC 服务检测到 Node fetch `EHOSTUNREACH` 但系统 `curl` 可达时退出让其它健康宿主重新拉起（宿主退出时服务跟随退出）；宿主失败但 curl 可达时不再 spawn 坏服务，并将 `/remote/mrc` 状态委托给 `/__rokid-mrc/device-status`；全部进程失效时 `/remote/mrc` 返回 `local-network-permission` + `repairAvailable`，面板显示「一键修复连接」调用 `/remote/repair/local-network` 安全重启宿主/后台 service。
- 多面板「显示」来源回弹 / MRC WS 重连闪烁：设备端 MRC 策略（Gray↔Rgb）同步切换来源时未写入来源存储，默认来源 effect 按旧值改回、与 tick 反复打架形成循环；现在同步持久化到会话+设备来源表与旧 key（`rememberDeviceSource`）。
- 无设备（无 SN / 电量 / 系统信息）时仍显示一条 `SN —` 信息条：改为仅存在设备信息时才渲染该信息条。

## [1.7.1] - 2026-12-24

### Changed
- MRC 收帧 → 解码 → 绘制整体搬进 Web Worker + OffscreenCanvas：Worker 内自建 WS（`/remote/mrc/stream` 协议、presence/refresh/close reason 语义不变）、`VideoDecoder` 硬件解码、`drawImage` 到转移后的 OffscreenCanvas；主线程每秒只收一条 stats 更新角标，不再逐帧 `drawImage` / 改状态。`Worker`/`OffscreenCanvas` 不可用时自动回退原主线程解码路径；standby 改为覆盖层，隐藏/失焦/停止语义不变（`×` 隐藏立即释放、失焦 90s 宽限）。

### Fixed
- SN 复制在 DSH/OpenCode 嵌入式 webview 点击有反馈但剪贴板为空：新增宿主路由 `POST /remote/clipboard {text}`（macOS `pbcopy` / Windows `clip` / Linux `wl-copy`/`xclip`，`ROKID_REMOTE_CLIPBOARD_CMD` 可覆盖），客户端复制 SN 并行走宿主剪贴板 + 浏览器 Clipboard API + 旧 execCommand 兜底，成功显示「已复制 SN」，失败显示具体原因。

## [1.7.0] - 2026-12-23

### Changed
- Rokid（支持 MRC）设备默认画面来源改为 MRC · Gray：没有显式选过来源时自动切到 MRC；普通设备仍默认 scrcpy（`defaultSourceFor` / `resolveSourceForDevice`）。
- MRC 与 scrcpy 不再互斥：`startMrcStream` 起流（含幂等复用路径）不再调用 `hub.stop(serial)` 停同设备 scrcpy 会话，同一设备 IP 可在不同标签页同时开启 MRC 与 scrcpy（各自独立建流/订阅）。

### Fixed
- 「显示」来源选择没被缓存：首屏 `capabilities` 未到（`mrcSupported=false`）时旧 effect 会把已存的 `mrc:*` 重置成 `scrcpy` 并回写 localStorage；现在等设备状态到位且在线才评估，离线不下结论。来源选择改为按会话 + 设备 serial 记忆（`rokid-remote:sources:<session>`，旧会话级 key 首次迁移）；scrcpy 来源的下拉选中值改以服务端 `device.displayId`（`config.displays[serial]`）为准，切 Display 后立即刷新。

## [1.6.0] - 2026-12-23

### Added
- Rokid Remote 配置跟随会话：服务端新增会话配置 overlay（`<配置目录>/sessions/<safe>-<hash>.json`，读取时全局默认 + 会话覆盖、`displays` 深合并；`/remote/connect` remember、`/remote/display`、`/remote/bridge/connect` 按 `x-rokid-session` 写本会话，不改全局/其它会话）；`resolveSerial(sessionKey)`、`/remote/state`（设备/Display/桥）、桥目标与状态缓存、scrcpy hub Display/transport 解析、MRC/bridge 默认设备全部按会话配置；客户端每个面板/页签生成稳定 sessionKey（DSH sessionId / 浏览器 tab），所有 `/remote/*` 请求带 `x-rokid-session`、scrcpy 视频/控制 WS 与 MRC stream WS 带 `?session=`，`source`/`mrc-local` 存储按会话隔离，设备下拉切换写入本会话配置；无会话 header 的旧客户端与 agent 工具继续兼容全局配置。
- 多页签设备选择隔离 + 同设备唯一流规范 key：客户端选中设备持久化按面板作用域隔离（DSH `sessionId` / better-sidebar `scope.sessionId` / URL `?panel|tab|session=`；无作用域浏览器页签沿用每 tab `sessionStorage`），不同页签可各自切不同设备且不互相覆盖；新增 `deviceStreamKey(serial)`（网络设备 `ip:<ip>`、USB/本地设备 `sn:<serial>`，幂等），scrcpy hub、MRC 服务/MrcHub、租约与 `mrcUserStopped` 闩锁统一按规范 key 聚合，同设备不同 serial 写法（如 IP 不同端口）只建一路流/一个租约，不同设备各自独立；`ScrcpyHub` 增加 `keyFor` 支持（会话仍用实际 adb serial）。
- MRC 独立本地服务 + 抢占式租约（跨宿主 DSH/OpenCode/standalone 统一仲裁）：新增 `standalone/mrc-service.js` / `src/mrc/service.js`（独立服务进程持有唯一 MrcHub 与每设备一路 WebRTC 上游，registry `mrc-service.json` 发现+健康检查，宿主按需 detached 拉起，fail-open 回退进程内 Hub）、`src/mrc/service-client.js`（发现/拉起/宿主 WS 透明代理/应用标识）、`src/mrc/lease.js`（按 serial 原子写租约、TTL + 心跳续租）；`MrcHub` 接入可选租约：可见且聚焦页面立即覆盖抢占、失焦保留租约不断流、隐藏/断开释放并由下一可见页面接手（上游不重建）、外部租约占位时本地停上游并保持 standby、租约释放/过期后自动接手；宿主 `/remote/mrc/stream` 代理透传 presence/refresh/二进制帧/close reason 并附带 `app/participant/clientId`，`/remote/mrc/stop|refresh` 同步独立服务；客户端新增稳定 `clientId`、focus 时刷新 `interactAt` 作为抢占优先级；OpenCode 服务端设置 `ROKID_REMOTE_APP=OpenCode`。加固：服务控制端点与 WS 使用 registry 内 0600 随机 token 鉴权（不接受客户端自带 ownerId 冒充），registry/租约文件 0600，非回环绑定打印警告；`starting` 期间租约抢占/释放可自愈补起上游，零客户端宽限期检测外部抢占立即释放；租约 TTL 非法值兜底、文件操作加目录锁防 TOCTOU；宿主代理保留解析后的 serial、服务不可用（含无全局 WebSocket/显式 URL 失效）fail-open 回退内嵌 Hub，stop/refresh 走控制 token，服务 connected 状态触发宿主 adb 重连补偿；`package.json` 发布文件包含 `standalone/`。
- MRC 多窗口激活仲裁（含复核加固）：`/remote/mrc/stream` WS 客户端上报 `presence`（visible/focused/since/interactAt），`MrcHub` 为同一设备选唯一 active（有焦点优先；多个 focused 按最近交互；都无焦点按挂载先后先来后到），只向 active 发帧，其余可见窗口发 `state: standby` 保持连接；可见失焦不断开，只有更高优先级窗口请求流才让出并补 config + 关键帧/PLI（不重建上游）；active 隐藏时由下一可见 standby 立即接手，全部隐藏才立即释放。客户端所有可见 MRC 页面保持 WS、焦点变化只上报 presence 不重连，并移除重复的 focus effect 重建逻辑。复核加固：active 切换强制 PLI 不受 1s 节流、新 active 拿到本代 IDR 前丢弃 delta（awaitKey），上游重建清空旧 config/关键帧缓存，全部 visible=false 或 close 无 reason 但 presence.visible=false 也立即释放；客户端收到 config/恢复 active 时重建解码器，隐藏时先上报 presence.visible=false 再以 hidden 关闭 WS；上游重建/connected 强制 PLI 不受旧代节流。
- 设备能力配置表 `src/device-profiles.js`：收录 Rokid Station 3（`RG-station3` / `RG_station3` / `station3`），只有命中 Rokid 配置表的设备具备 MRC 与 UXR 控制器能力；普通设备（手机等）默认只走 scrcpy 投屏 + scrcpy 触摸控制。`/remote/state` 返回 `device.capabilities`；非 Rokid 设备 `/remote/mrc*`、`/remote/bridge*` 返回 `mrc-unsupported` / `uxr-unsupported`；客户端隐藏 MRC 来源并让点击/拖动走 scrcpy 触摸注入，不进入相机接管/WASD/滚轮。
- 多页面/多设备隔离：客户端每个面板实例各自持有当前设备 serial（component state/ref，sessionStorage 仅作刷新恢复）并显式给请求带 serial（修复同一页面多面板共享模块级变量仍一起切换）（`/remote/connect {remember:false}` 切设备不改全局配置、不停旧设备 hub）；`config.json` 新增 `displays: { [serial]: displayId }` 按设备存 Display 偏好，`preferredDisplayId` 兼容旧全局 displayId；`/remote/mrc` 与 `/remote/mrc/viewer*` 支持 `?serial=`，桥调用带 serial。同一设备多窗口仍共享 scrcpy/MRC 单例，不同设备各自独立。
- DSH `rokid_remote` agent 工具（`lib/remote-tool.js` + `lib/index.js` 注册）：与 OpenCode 版同一套 action（`state / screenshot / tap / swipe / key / connect / refresh / display / scrcpy_status / scrcpy_stop / mrc_status / mrc_start / mrc_stop / bridge / bridge_connect / bridge_disconnect`），进程内复用已注册的 `/remote/*` 路由；截屏落盘临时目录返回路径。
- 面板「显示」文字标签也做成可点击（与右侧下拉胶囊同一行为），并给按钮加 `type="button"`。

### Fixed
- OpenCode 面板按会话隔离设备选择：内嵌页 URL 增加 `session=<OpenCode sessionId>`（`PanelProps.sessionId`，兜底 `Tabs.List()` 活动 tab），`Tabs.Changed`/会话切换时重建 embed；修复 OpenCode 里所有会话共用同一 embed webview 的 `sessionStorage` 回退 key、切换设备时每个会话同步切换（DEV-036）。
- 设备能力兜底与别名：Rokid 配置表补充 `RG-station3` 名称别名；客户端在旧服务端未返回 `capabilities` 时用同表按 `info.model/name` 兜底识别（Station3 / RG-station3 仍启用 MRC+UXR，手机仍走 scrcpy 控制，不依赖宿主重启即可先让前端行为正确）。
- 普通设备（手机等）scrcpy 触摸控制兜底加固：按下时记录控制通道是否成功注入（`viaControl`），松手/取消优先走 scrcpy control channel（`/remote/control` 或视频 WS）发送 up，控制通道未就绪/失败则回退 HTTP `/remote/tap|swipe`（adb input）；pointercancel/lostpointercapture 会补发 up，避免设备端手指卡在按下态。
- 手机等普通设备误触发「相机接管失败」：客户端缺少 capabilities 时默认按普通设备处理（不启用 MRC/UXR）；ScreenView key 加入设备 serial（切设备彻底重建，清掉上一台 Rokid 设备的相机状态/错误提示与已接管状态）；相机接管提示与错误 note 只在 `uxr` 设备渲染。
- SN 复制按钮：扩大点击区域（整段 SN 可点）并改为同步 `execCommand('copy')` 优先、`navigator.clipboard` 兜底，失败时图标变红并给出提示（修复嵌入式 webview / DSH 桌面端剪贴板 API 被拒时点击无反馈）。
- MRC「设备已在推流、面板却连接不上」：轮询/自动起流按「窗口可见」放行、WS 订阅却又要求窗口聚焦，两套门槛不一致（可见但失焦的窗口把流开起来却连不上 WS）。现在统一为「可见且聚焦」：`docActive = docVisible && docFocused`，失焦走 90s 宽限、隐藏立即释放；暂停提示改为「窗口未激活或已隐藏，已暂停 MRC 播放」。
- adb 断线恢复后重连慢（投屏已恢复但面板长时间显示 SN — / 型号「设备」）：`/remote/state` 发现设备离线、MRC 上游建连成功时立即触发 adb 重连；watchdog 轮询 5s→2s、失败退避 5s/10s→2s/4s；getprop 空结果只缓存 2s 重试（不再钉 60s）；`POST /remote/refresh` 成功后清设备状态缓存。

## [1.5.2] - 2026-12-17

### Added
- 面板「刷新」升级为「检查 adb 连接 + 重置投屏流」：新增 `POST /remote/refresh`——设备在线则跳过 `adb connect`，不在线才补连；随后 scrcpy 会话静默重启（客户端 WebSocket 不断，新会话重新推 config / 关键帧），MRC 上游在跑时请求新关键帧（PLI）；返回 `connected[]` / `reset[]`，adb 失败不抛错。

### Changed
- 刷新结果在按钮下方提示 5 秒；刷新中文字保持「刷新」、图标不旋转；按钮增加 hover / 按下 的视觉反馈。

## [1.5.1] - 2026-12-16

### Changed
- 面板信息条移除「已连接」与连接时长，只保留 SN / 电量 / 系统。
- MRC 画面不再显示「重置」按钮（该按钮只重建 scrcpy 解码器，MRC 下无效）；MRC 覆盖层保留 截屏 / 录屏 / 启停投屏。

### Fixed
- 连接弹框「连接」按钮在暗色主题下白底白字看不清：按钮文字改用 `light-dark(#f9fafb, #0f1115)` 与 `--dsw-alias-brand-primary` 反色（暗色主题该 token 是近白）。

## [1.5.0] - 2026-12-15

### Added
- 独立 Web 版（`standalone/`）：`node standalone/server.js` 后浏览器直开面板，复用全部 `/remote/*` 路由与 scrcpy/MRC 内核，不依赖 DSH 宿主（`npm run standalone`）。
- 设备状态显示电量：`/remote/state` 返回 `battery`（level/scale/percent/status/charging/temperature/voltage，30s 缓存），面板信息条显示电池图标与电量百分比。
- 延迟 HUD 增加流分辨率（`1264×2780 · 上屏 p50 …`），是否被裁剪一眼可见。

### Changed
- 面板设备区按典型布局原型重做：去掉「Rokid Remote」标题，顶栏为状态点 + 设备下拉（`型号 • serial`）+ 刷新；信息条显示 SN（可一键复制）/ 电量（电池图标 + 百分比）/ 系统（`Android 16`）/ 已连接时长；「＋ 通过 IP 连接…」弹框改为从设备按钮下方弹出；显示下拉自定义，选项与分隔点统一为 `•`。
- scrcpy 显示列表放开：面板「显示」列出全部物理屏（内置/外接/眼镜）及非投屏工具的虚拟屏（如 RokidVD），但排除 scrcpy / MRC 自建的虚拟屏——避免眼镜尺寸的 3840×1200 重复出现、以及「自己投自己」的循环；默认选屏策略不变（config 指定 > 眼镜屏 > 面积最大）。
- 面板「显示」下拉：虚拟屏（VIRTUAL）标注「（虚拟）」，眼镜屏标注「（眼镜）」，一眼区分。
- 投屏画布改为「完整显示」：等比适配侧栏可用区域（横向 + 纵向双约束），长屏手机（如 1264×2780）不再因为只按宽度铺满而被侧栏截掉一截；「1:1」仍是逐像素查看并滚动。

### Fixed
- 面板「显示」出现多个 3840×1200「眼镜」项：`usableDisplays` 按 owner/name 识别并排除 scrcpy / MRC 自建虚拟屏，只保留物理眼镜屏与 RokidVD。
- 停止投屏后窗口轮询仍可能把 MRC 自动拉回来：轮询自动起流固定 `manual:false`，不再解锁用户「停止投屏」的闩锁，只有显式点「开始投屏」才恢复。
- 适配 DSH 0.3：`ctx.connection.requestRejection` 已被移除，HTTP 路由/WS 升级改由宿主 WebServer 在入口完成鉴权；插件只在旧宿主上保留自己的围栏（主插件与命令中心一致）。
- 左眼裁剪不再按 `EXTERNAL` 猜测：只认 3840×1200 左右并排的眼镜屏几何特征，单屏设备（普通手机）与外接显示器都直通完整画面。
- `peerDependencies` 的 `dsh-client-locale` / `dsh-client-ui-slots` 抬到 `^0.3.0-rc.1`，否则 DSH 0.3 会以「不兼容」拒绝安装。

## [1.4.1] - 2026-12-10

### Added

- 启停过程可见：点「停止投屏」后按钮与状态条进入「关闭中…」，设备回到 `空闲` 才变回「开始投屏」；启动同理显示「启动中…」且不可交互。
- 用户停止闩锁：显式停止后，窗口轮询 / 回前台 / 多窗口自动起流都不会再把流拉起（`/remote/mrc` 返回 `userStopped`），只有点「开始投屏」恢复。

### Changed

- MRC 重连提速：上游断线立即重试一次（之后 0.8s 起指数退避，封顶 15s）、客户端 WS 断线固定 300ms 重连（仅聚焦窗口）、建连成功即发 PLI 要 IDR。
- 去掉 iframe 自动回退：本地 WS 连续失败只提示并继续重连，不再切回内嵌播放页，避免两个 viewer 互踢造成接管风暴。

### Fixed

- 「停止投屏」点了又自己恢复、设备仍在推流：`/remote/mrc/stop` 同时拆掉宿主 hub 上游并落闩锁；客户端 `mrcStopped` 后不再自动起流，并处理宿主 `state=closed` 广播，停止后按钮/状态立即切到「已停止投屏」。
- 状态条不刷新：停止后立即清掉本地直播状态，按钮/文案跟随设备真实状态收敛（`空闲` 才算停止完成）。

## [1.4.0] - 2026-12-09

### Changed

- 可见窗口继续刷新：窗口失去焦点但未隐藏时不再暂停 MRC 画面（之前只有聚焦窗口持有流，失焦窗口显示「窗口未激活」占位）。现在只要窗口可见就持续解码刷新，隐藏才暂停并释放。
- 失焦断连不自动重连：窗口失焦（仍可见）期间连接断开后不在后台重试，避免后台窗口抢流；回到前台时若流已断，补一次重建。
- 「显示」下拉箭头不再贴边：原生 select 在 macOS 上箭头距右缘仅 ~5px；改为 `appearance:none` + 内联 SVG chevron（right 9px，右侧 padding 24px），视觉留白约 13px。
- 多窗口起流收敛：`POST /remote/mrc/start` 幂等（设备已在同策略推流时直接复用，不再广播重启）并按 serial 串行化并发请求；窗口自动起流 5s 节流；上游断线重试改为指数退避（3s→6s→12s，封顶 15s）。

### Fixed

- 上游 start/stop 竞态：`stop()` 发生在 `start()` 中途（bundle 重载/窗口隐藏/切源）时会中止半成品 PeerConnection，不再留下僵尸 viewer 与新上游抢设备。
- 周期 PLI 保活真正生效（此前 `_armKeepalive` 从未被调用，长跑丢包后花屏只能等自然 IDR）。

## [1.3.0] - 2026-12-09

MRC 本地化版本：面板不再依赖内嵌播放页，由宿主成为设备侧唯一 viewer，经本地 WS 把 H.264 扇出给各窗口用 WebCodecs 解码；多窗口策略/焦点统一，修复断连、花屏与延迟累积。

### Added

- 面板 MRC 本地解码：宿主用 werift 接设备 WebRTC（唯一 viewer），RTP→Annex-B 重组后经 `/remote/mrc/stream` WS 分发给所有面板窗口，由 WebCodecs 解码到 canvas；内嵌 `/remote/mrc/viewer` 仅作回退。新增 `src/mrc/rtp-h264.js`、`src/mrc/upstream.js`、`src/mrc/hub.js`。
- 多窗口共享一路上游：设备端不再被多个 viewer 反复 takeover；最后一窗离开后 90s 宽限内复用，切源/重连不重新编码。
- MRC 画面左上角来源角标：`HUB`/`IFRAME` + 真实策略 + 分辨率 + 帧率。
- 面板可主动请求新 IDR：WS 文本 `{"type":"refresh"}` → `MrcHub.requestKeyframe`（RTCP PLI），用于解码积压跳帧后快速恢复。
- 「显示」下拉只留眼镜屏：过滤内置屏、kaleido 虚拟屏与 scrcpy 自建虚拟屏；存在 3840×1200 眼镜屏时只显示它，无眼镜屏设备保留可用物理屏；旧配置 displayId 自动回退到眼镜屏。

### Changed

- MRC 流归属：只有可见且聚焦的窗口持有流并解码；失焦窗口显示「窗口未激活，切到本窗口继续播放」，隐藏窗口「窗口未显示，已暂停 MRC 播放」；切焦点时旧窗口关 WS、新窗口重连（宿主宽限复用）。
- MRC 多窗口策略以设备端 `/status` 的 `effectiveStrategyId`（`ost-rgb`/`ost-gray`）为唯一权威：轮询发现真实策略与自己的选择不一致就切换并提示「已同步」；用户显式切色且设备在推流时，由该窗口让设备重启到目标策略。
- 花屏自愈：热接入不再补陈旧关键帧，改为请求新 IDR（真机实测 98ms 出帧）；观看期间每 5 秒 PLI 兜底（`ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS=0` 可关闭）。
- 窗口隐藏立即释放设备侧 viewer（WS 关闭原因 `hidden`），失焦仍走 90s 宽限期。

### Fixed
- 宿主单上游不变量：重试/迟到的上游 `closed` 事件不再并发起第二条 viewer（修复两个窗口交替 takeover 的「抢流」循环）。

- DSH 桌面壳（`dsh-app://`）下 MRC 本地流用 `location.host` 拼出非法 WS 地址，连不上后不断回退内嵌播放器、与设备侧 viewer 互抢（表现为每几秒 `reason=page-load` + `Viewer takeover`）。改为与 scrcpy 一致走 `streamOrigin()`。
- MRC 延迟越用越高：面板 WS 解码无积压保护，`decodeQueueSize` 越堆越大。现在队列超过 8 帧先丢 delta 并请求新 IDR，关键帧到达后恢复。
- MRC 失焦断线后自动重连：失焦/隐藏时断线不再后台重连（WS 重试与 iframe 回退只在前台窗口发生），窗口重新激活才重建连接。

## [1.2.0] - 2026-12-09

MRC 视频源与面板打磨版本：接入设备端 MRC 投屏源，改进面板浮层与侧栏图标，修复长时间投屏定格与 MRC 启动时序问题。

### Added

- 面板「显示」来源新增 **MRC · Rgb / MRC · Gray**：经 `adb broadcast com.rokid.mrc.server.CAST_CONTROL` 起停设备端 MRC 投屏，面板内嵌 `http://<设备IP>:18080/video` 纯画面（无 UI/黑边）；scrcpy 与 MRC 切换时自动停掉另一路，避免双编码器抢设备。新增 `GET /remote/mrc`、`POST /remote/mrc/start|stop` 路由。
- MRC 画面与 scrcpy 对齐：右下角悬浮 **重置 / 截屏 / 录屏**（无 1:1），截屏出 PNG、录屏出 WebM（8 Mbps、30fps）。实现方式：新增同源反代 `GET /remote/mrc/viewer`（抓设备 `/video`，改写 `/status`、`/offer` 端点前缀并关闭 SSE，页面自带 500ms 轮询兜底）+ `GET /remote/mrc/viewer/status`、`POST /remote/mrc/viewer/offer` 透传，使 iframe 与面板同源，可从 `contentDocument` 取 `<video>` 绘制到 Canvas 截图/录制。
- MRC 投屏开关合并为同一个按钮：画面右下角在实时时显示 `⏹ 停止投屏`，停止后同一位置变 `▶ 启动投屏`，不再在下方单独出现启动按钮。
- 「显示」下拉的 MRC 选项带分辨率：`MRC · Rgb · 1920×1200`、`MRC · Gray · 1920×1200`（非 MRC 来源时每 10 秒轻量查一次 MRC 状态填值；查不到则保持原样）。
- 面板浮层按钮改用内联 SVG 图标（重置/截屏/录屏/启停），不再依赖字体字形。
- 侧栏入口图标：右侧页签显示 Rokid Remote 眼镜 SVG 图标。
- 画面支持 **1:1（原始像素）/ 适配窗口** 切换；1:1 时窗口较窄可横向滚动查看完整画布，避免缩放涂抹。
- 新增《MRC 多窗口共享（单路上游 + 本地扇出）》设计文档 `docs/mrc-multiwindow-fanout-design.md`（DOCS-001）。

### Changed

- 显示下拉由「Display id 列表」改为来源列表：`MRC · Rgb`、`MRC · Gray`、`SCRCPY · Display <id>（眼镜）`。
- 面板浮层图标尺寸统一为 10px 并垂直居中；录屏中按钮红色高亮并显示 `00:xx` 计时。
- MRC 切换来源（Rgb ↔ Gray）不再打断进行中的流：3 秒内同一 serial 不重复广播，首帧超时自动重试；切换窗口空隙缩短。
- MRC 启动/停止时序收紧：先停旧流再起新流，避免设备端 producer 竞争；启动失败给出可读原因（权限/版本/超时）。

### Removed

- 移除独立 1:1 弹窗查看器（侧栏宽度不足时的临时方案）：1:1 改为主面板内即时切换。

### Fixed

- 长时间投屏后画面定格：关键帧始终补发 SPS/PPS 前缀；客户端缓存最近 codec 配置、参数不全时自拼 SPS/PPS，解码器无输出或出错时自动重建。
- MRC 首帧超时无重试：广播丢失或设备 busy 时自动重试一次并给出可读提示。
- MRC 画面恢复后仍残留「MRC 不可用」提示：画面 live、轮询或切源恢复时清理。
- adb 广播补 `FLAG_RECEIVER_INCLUDE_BACKGROUND`：后台系统应用收不到广播导致 MRC 不启动。

## [1.1.1] - 2026-12-05

热修复：多面板并发重连互杀、截屏坏图。

### Added

- 端到端冒烟脚本 `agent-workflow/skills/rokid-remote/scripts/smoke.mjs`：设备/开流/config 耗时/帧率/关键帧/会话/截屏/桥一条命令验收，`--concurrent` 验证并发接入。

### Fixed

- 多面板同时重连时 `ensure()` 并发起会话：后启动的「清理残留 server」会 `kill -9` 前一个（exit 137），两次 push 又截断同一个 jar（`ClassNotFoundException` / abort 134），表现为「一直在重连」。改为同设备串行 `ensure` + jar 原子推送（临时文件 + `mv -f`）。
- 截屏接口在多显示设备上把 `screencap` 的 `[Warning]` 文本连同 PNG 一起返回，前端拿到坏图；现在按文件签名截掉文本前缀。

## [1.1.0] - 2026-12-05

稳定性与画面质量版本：修掉三类「越用越差」的问题（端口/forward 泄漏、残留编码器堆积、解码队列卡死），补延迟仪表。

### Added

- 延迟 HUD：喂帧→上屏 p50/p95、实时帧率、丢帧数，先有数再优化。
- 面板「重置画面」按钮：重连并清空解码状态。
- 解码卡死取证：记录解码器错误事件与卡住前 60 帧帧头，快照到 `window.__rokidRemoteStall`。
- 使用手册 `docs/`（面板操作 / `/remote` 接口 / 桥工具 / 自动化 / 排障）。

### Changed

- scrcpy server 升级到 5.0.1（direct TCP 补丁移植、视频头 session flags 兼容）。
- 默认码率 4Mbps → 12Mbps：画面一动就糊的问题（每会话仍可传 `bitRate` 覆盖）。
- 客户端上限默认改为不限（多窗口不再互踢），需要限流时用 `ROKID_REMOTE_MAX_CLIENTS`。
- 面板画布固定铺满显示（`width:100%`），去掉 1:1/适配 开关。

### Fixed

- 会话异常结束不释放直连监听与 `adb forward`，导致每次重连残留一个端口（长时间运行后撞端口/连不上）。
- 残留 server 清理取错列（`ps` 第 2 列当作 PID），设备上堆积多个编码器；同时补清残留 forward，stopped 会话客户端自动重连。
- 断线自动重连补全：握手/end 超时兜底、重连代际守卫、离线 3s 轮询。
- 桥断开时 waiter 缺少 reject，未捕获异常会拖崩宿主进程。
- 解码队列持续积压 3 秒自动重建解码器并等关键帧；长时间运行在关键帧处重建（20 分钟/大量丢帧触发），画布 `alpha:false` 防止帧间混合。
- 设备端 jar 改固定文件名，避免 `/data/local/tmp` 堆积历史 scid 文件。
- direct 传输 control socket 补 `error` 监听（read ETIMEDOUT 会拖崩 DSH host）。
- `onLostPointerCapture` 未定义导致侧栏报错；首轮 review 加固（direct 收尾与对端校验、指针捕获释放、配置原子串行写、命令中心参数转义、WS 分片上限）。

## [1.0.0] - 2026-11-25

首个正式版本：Orbit UXR 全量改名 Rokid Remote，投屏/交互/相机接管/设备管理形成闭环。

### Added

- 实时投屏：scrcpy 3.3.4 H264 → WebCodecs `VideoDecoder` → canvas，默认 60fps、按 Display 原生分辨率编码；无 WebCodecs 时回退 adb 截屏。
- 局域网直连传输（`scrcpyTransport: "direct"`）：scrcpy server 反向连回宿主 TCP，跳过 `adb forward`；实测到达延迟 p50 31.5→12.1ms、p95 196→33ms，失败自动回退 adb。
- 控制指令独立 WebSocket 通道 `/remote/control`；指针/悬停/相机姿态 latest-wins 合并，移动指令 8ms 合并。
- 相机接管交互：单击画面进入，右键拖拽旋转，`WASD`/`QE` 移动升降，`Shift` 加速，滚轮，`R` 归位，双击 `Space` 退出。
- 设备端 UXR 桥（RokidRemote，默认 47654，WS v1）：`camera.* / viewer.* / sdk.* / input.* / test_mode.*`，支持指针、按键、点击、滚动等鼠标语义。
- 换设备/IP：`POST /remote/connect` 事务式切换（connect 输出校验 + 在线状态校验后才写配置，失败返回 502 且不留半截配置）。
- 掉线自愈：服务端 5s 巡检 + 5/10/20/30s 退避重连；客户端指数退避重连 + 6s 无帧 watchdog；hub 会话意外结束后按原 displayId 自动重启。
- 重进面板闪黑修复：config 文本先于帧下发，客户端等 config 再建解码器，尺寸不变不重设 canvas。
- 关键帧保障：`video_codec_options=i-frame-interval=1`，晚加入客户端在首个关键帧前补发 SPS/PPS。
- 命令中心独立插件 `rokid-remote-command-center`：命令注册表、侧栏可视化运行、`rokid_remote_command` 工具共用。

### Changed

- **全量改名**：Orbit UXR / orbit-uxr → Rokid Remote / rokid-remote。路由 `/orbit/*`→`/remote/*`、环境变量 `ORBIT_*`→`ROKID_REMOTE_*`、配置目录 `~/.orbit-uxr`→`~/.rokid-remote`、包名与 bundle id、命令工具名 `orbit_command`→`rokid_remote_command`、GitHub 仓库名。
- scrcpy 默认按 Display 原生分辨率编码（`max_size=0`），3840×1200 眼镜屏只编码左眼 1920×1200（带宽减半）。
- 默认 `max_fps=60`、`send_frame_meta=true`（按 meta 头切帧，去掉 AU 收口等下一帧的 +1 帧延迟）。
- 相机接管改为单击进入，不再需要双击；点画面外不再释放（改为双击 Space 退出）。
- `/remote/state` 改为字段级 TTL 缓存 + 同 serial 并发合并（devices 1s / getprop 60s / wm size 30s / dumpsys 10s），避免多页签轮询打满 adb。
- 移除 MRC 视频源方案及相关计划文档（2026-11-25）。

### Fixed

- Display 跟随误判：`resolveDisplay` 返回对象与数字比较，导致运行中会话每 6s 被判定切屏并重开。
- scrcpy 重连风暴：`/remote/state` 每页签 2s 跑 4 条 adb 命令、客户端固定 3s 无限重试、半开 TCP 无兜底。
- 换 IP 假成功：`adb connect` 失败仍返回退出码 0，旧实现写入半截配置、画面继续旧设备。
- 相机接管报错吞原因：`resolveBridgeTarget()` 缺 `await` 导致永远不补 `adb forward`；现在区分「端口没监听 / 超时 / 不可达」。
- 投屏冻屏：编码器无周期 IDR + 客户端解码队列门控过敏感（阈值 2），一次瞬时积压就永久等关键帧。
- 指针越拖越卡：控制请求在桥侧串行排队，60Hz 指针超出服务速率导致队列累积、松手后仍在漂。
- `/remote/scrcpy/stop` 只删会话不关客户端连接，面板停在「流已结束」。

### Removed

- MRC 视频源按钮、iframe 集成、`/remote/mrc*` 路由与相关计划文档。
- 面板「刷新」「停止投屏」按钮与自绘青色指针环（光标交回系统/设备端）。
