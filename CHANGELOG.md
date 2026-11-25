# Changelog

本文件记录 Rokid Remote 的版本变更，格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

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
