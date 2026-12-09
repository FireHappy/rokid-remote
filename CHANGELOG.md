# Changelog

本文件记录 Rokid Remote 的版本变更，格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Fixed

- scrcpy「显示」下拉只留眼镜屏：`dumpsys display` 里的内置屏（1080×1920）、kaleido 虚拟屏、scrcpy 自建虚拟屏都不再暴露，存在 3840×1200 的 HDMI 眼镜屏时只显示它；没有眼镜屏的普通设备保留可用物理屏（虚拟屏一律不选）。`pickDisplayId` 遇到被过滤的旧配置 displayId 自动回退到眼镜屏。
- MRC「延迟越用越高」：面板 WS 解码没有积压保护，720p/1200p 软解跟不上时 `decodeQueueSize` 越堆越大、画面越来越滞后。现在队列超过 8 帧先丢 delta、并向宿主发 `{"type":"refresh"}` 请求立即出新 IDR（宿主 `MrcHub.requestKeyframe` → RTCP PLI），关键帧到达后恢复；不再让延迟线性膨胀。
- MRC 失焦期间断线自动重连：窗口失去焦点/隐藏时流断开后不再后台自动重连（WS 重试与 iframe 回退都只在前台窗口发生），避免多窗口在后台互抢设备 viewer；窗口重新激活才重建连接。

### Changed


- MRC 本地流（面板 WS 路径）在 DSH 桌面壳（`dsh-app://`）下用 `location.host` 拼 URL，得到非法地址导致 WS 连不上、自动回退内嵌播放页，多窗口时与设备侧 MRC server 的 iframe viewer 互抢（日志表现为每几秒一次 `reason=page-load` + `Viewer takeover`）→ 表现为 MRC 画面"不断重连"。改为与 scrcpy 流/控制通道一致走 `streamOrigin()`（优先 `__DSH_TRANSPORT__.streamBaseUrl`）。
- 多窗口互抢 MRC：同一设备开多个面板窗口时，设备端单 viewer 被反复 `Viewer takeover`，表现为画面每几秒断一次。现在只有**可见且聚焦**的窗口持有 MRC 流并解码：失焦的可见窗口显示「窗口未激活，切到本窗口继续播放」，隐藏窗口显示「窗口未显示，已暂停 MRC 播放」且释放 WS/iframe。切焦点时旧窗口关闭 WS、新窗口重连，宿主 hub 在 90s 宽限内复用上游，设备端不重建编码、不触发 takeover；窗口隐藏/失焦不再向设备广播 `stop`，避免误杀另一窗口正在用的流。

- 第二窗口花屏：热接入（上游已在跑）时 hub 给新窗口补发缓存里的旧关键帧，客户端用旧 IDR 解后续 P 帧、参考帧缺失 → 花屏直到下一个自然 IDR。改为热接入不再补陈旧帧，向设备发 RTCP PLI 请求新 IDR（真机实测 98ms 出关键帧），客户端在关键帧到达前只缓存不喂解码器。
- 花屏自愈兜底：设备→宿主 WebRTC 丢包或编码器降级时，画面会坏到下一个自然 IDR；hub 在有窗口观看期间每 5 秒请求一次新 IDR（`ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS=0` 可关闭），坏画最多持续几秒。
- 窗口隐藏不再保持连接：窗口 `visibilityState=hidden` 时关闭本地 MRC WS 并携带 `hidden` 关闭原因，宿主立即释放设备侧 viewer（不再等 90s 宽限期）；失焦/切窗口仍走宽限期以保证秒切。

- MRC 多窗口策略不同步：多个窗口分别选 `MRC · Rgb` / `MRC · Gray` 时，设备端实际只有一种合成策略，但各窗口标签各记各的（甚至用错策略继续轮询）。现在以设备端 `/status` 的 `effectiveStrategyId`（`ost-rgb`/`ost-gray`）为唯一权威：窗口轮询发现真实策略与自己的选择不一致就切到设备值并提示「已同步」；用户在某窗口显式切换颜色且设备在推流时，由该窗口让设备重启到目标策略，其他窗口轮询后跟随。画面角标也显示真实策略（`HUB · Gray · 1920×1200 · 30fps`）。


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
