# Rokid Remote

面向 **DeepSeek Harness（DSH）** 的 UXR 空间交互控制台插件：一块实时投屏 + 可开关的 UXR 测试模式 + 相机父级控制。

> 看见空间、控制视角、驱动交互。

当前版本 **1.1.1**，变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 能力

- **实时投屏**：scrcpy 3.3.4 H264 → WebCodecs `VideoDecoder` → canvas，默认 60fps、按 Display 原生分辨率编码；无 WebCodecs 时回退 adb 截屏轮询。
- **局域网直连**：scrcpy server 反向连回宿主 TCP，跳过 `adb forward`，大幅降低延迟；失败自动回退 adb。
- **设备管理**：设备发现、Display 动态跟随、IP/串口切换（事务式校验，失败可见）、掉线自动重连。
- **交互注入**：点击/滑动/按键注入；单击画面进入「相机接管」，之后左键=设备端鼠标、右键拖拽旋转、WASD/QE 移动、滚轮、R 归位、双击 Space 退出。
- **UXR 桥**：设备端 `RokidRemote` 服务（WS，默认 47654）：`camera.* / viewer.* / sdk.* / input.* / test_mode.*`。
- **命令中心**：独立插件 `rokid-remote-command-center`，命令注册表 + 侧栏可视化 + agent 工具共用同一份命令。

## 组成

| 部分 | 位置 | 职责 |
|---|---|---|
| 服务端 | `lib/index.js` | `/remote/*` 路由：设备状态、截屏、tap/swipe/key、桥透传、Display 切换、scrcpy 流与控制 WS、5s 自动重连（5/10/20/30s 退避） |
| 设备层 | `src/device.js` | adb 封装（设备发现、详情、Display、配置持久化、截屏、坐标换算、输入注入、connect 输出校验） |
| scrcpy | `src/scrcpy/` | scrcpy 3.x 协议：会话握手、H264 Annex-B 切分、AU 组装、触摸注入、display_id 选择、直连传输 |
| 多播中枢 | `src/scrcpy/hub.js` | 一个设备一条流、多页签共享；无人观看 20s 自动停；Display 跟随（3s 复查 + 防抖重开）；会话意外结束自动重启 |
| WebSocket | `src/ws.js` | 极简 RFC 6455 服务端（握手/掩码/分片/ping-pong），不依赖 `ws` 包 |
| 控制通道 | `src/bridge.js` + `src/ws.js` | 桥协议校验、`adb forward` 通道、探活/状态；错误区分 `bridge-no-listener / bridge-timeout / bridge-unreachable` |
| 客户端 | `lib/client.js` | 右侧边栏页签（手写 ModuleLoader chunk，无构建步骤）：设备详情、Display 下拉、IP:端口连接、投屏/控制、截屏/录屏 |
| 命令中心 | `plugins/command-center/` | 独立插件：命令注册表、侧栏运行、`rokid_remote_command` 工具 |

## 路由

```text
GET  /remote/state?serial=         → { device, bridge }
                                    device: connected / serial / ip / port / info / size / displays / displayId / stale
GET  /remote/screenshot?serial=    → image/png（兜底通道）
POST /remote/tap        {x,y,normalized?,serial?}
POST /remote/swipe      {from,to,durationMs}
POST /remote/key        {keycode}
POST /remote/connect    {serial} 或 {host,port}   → 事务式：connect 校验 + 在线校验后才写配置；
                                                    切换成功会停掉旧设备会话，失败返回 502 且不留半截配置
POST /remote/display    {displayId,serial?}       → 保存 displayId 并停掉该设备旧投屏会话
GET  /remote/scrcpy                → { sessions: [{serial, transport, scid, width, height, displayId, clients, frames, bytes, ...}] }
POST /remote/scrcpy/stop           → 停会话 {serial?}
GET  /remote/mrc                   → MRC 状态（LAN 直连设备 18080，不经 adb forward）
POST /remote/mrc/start  {strategy?} → 广播起流（com.rokid.mrc.server.CAST_CONTROL，strategy=rgb|gray），成功后停掉同设备 scrcpy 会话
POST /remote/mrc/stop              → 广播停流
POST /remote/bridge     {tool,args}          → 校验后转发测试桥；错误码 bad-tool/bad-args→400，
                                              not-configured→503，timeout→504，其它桥错→502
POST /remote/bridge/connect    {port?,remotePort?,serial?}
                                            → 端口写回配置 + adb forward + 探活 → {forwarded,reachable,health}
POST /remote/bridge/disconnect {port?,serial?} → 拆除 adb forward
WS   /remote/stream?serial=&displayId=&maxSize=&bitRate=&maxFps=
                                  → 下行：{type:'config'} 文本 + [1 字节 key 标记|Annex-B AU] 二进制
                                  → 上行：{type:'touch', action:'down'|'move'|'up', x, y}（0..1 归一化）
WS   /remote/control?serial=      → 控制专用通道：{type:'control', tool, args} → {type:'control', tool, result}
                                  → 其它二进制帧原样交给 scrcpy 控制 socket
```

全部走宿主连接认证围栏（`ctx.connection.requestRejection`）。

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
| `ROKID_REMOTE_SCRCPY_TRANSPORT` | scrcpy 传输方式：`adb` / `direct` | 读 config 的 `scrcpyTransport`，再回退 `adb` |
| `ROKID_REMOTE_SCRCPY_SERVER` | scrcpy-server jar 路径 | 仓库 `vendor/scrcpy-server`（direct 模式用 `vendor/scrcpy-server-direct`） |
| `ROKID_REMOTE_SCRCPY_VERSION` | server 版本串（须与 jar 一致） | `3.3.4` |
| `ROKID_REMOTE_DEBUG` | 打开 scrcpy/流/重连日志 | 关 |

`~/.rokid-remote/config.json` 记录 `{ serial, host, port, displayId, bridgePort, bridgeRemotePort, scrcpyTransport }`：
侧栏「连接」写入 host/port/serial；Display 下拉写入 displayId；`/remote/connect` 成功后才落盘。
服务端每 5s 检查一次配置里的 TCP serial，掉线自动 `adb connect`（offline/unauthorized 先 disconnect，失败按 5/10/20/30s 退避）。

## 安装（桌面 profile）

```sh
cd ~/.dsh/profiles/desktop
pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote
pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote/plugins/command-center   # 可选：命令中心
```

把 `rokid-remote`（以及可选的 `rokid-remote-command-center`）加入 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。
本仓库以 `file:` 方式安装时，改完代码要重新 `pnpm install` 或直接覆盖 profile 的 `node_modules/rokid-remote/` 再重启。

## 独立 Web 版（浏览器直开）

不启动 DSH 也可以在本机浏览器里用完整面板（复用同一套 `/remote/*` 路由与 scrcpy/MRC 内核）：

```sh
npm install          # 需要 react-dom（devDependency）
node standalone/server.js
# 浏览器打开 http://127.0.0.1:45731
```

- 端口/宿主可用 `ROKID_REMOTE_WEB_PORT`、`ROKID_REMOTE_WEB_HOST` 覆盖。
- 浏览器必须能连到本机服务；截图/录屏走浏览器 Canvas，scrcpy 画面走 WebCodecs，MRC 画面走本机宿主转发。
- 同一台设备同一时刻只允许一个 MRC 观看端（设备端单 viewer）：独立 Web 版和 DSH 面板不要同时拉 MRC。

## 实时画面（scrcpy）

不调用桌面 scrcpy 客户端，直接按协议跟设备说话（`src/scrcpy/session.js`）。

**两种传输：**

- `adb`（默认）：`adb push` → `adb forward` → `adb shell app_process` 起 server，宿主经 forward 连 video/control 两条 socket。
- `direct`（局域网低延迟）：宿主 `net.Server` 监听临时端口，server 用 `tcp_host=<宿主 LAN IP> tcp_port=<port>` 反向连回（video → control）。跳过 forward，延迟显著下降（实测 p50 31.5→12.1ms、p95 196→33ms）；失败自动回退 adb。

切换方式：`~/.rokid-remote/config.json` 写 `scrcpyTransport: "direct"`，或 `ROKID_REMOTE_SCRCPY_TRANSPORT=direct`。要求宿主与设备同网段（宿主按设备 IP 前 3 段选网卡）。

**握手细节：**

1. `adb push vendor/scrcpy-server[-direct]` → `/data/local/tmp/scrcpy-server-<ver>_<scid>`
2. adb 模式 `adb forward tcp:<port> localabstract:scrcpy_<scid>`；direct 模式跳过
3. `adb shell CLASSPATH=... app_process / com.genymobile.scrcpy.Server <ver> tunnel_forward=<bool> send_frame_meta=true max_size= video_bit_rate= max_fps= video_codec=h264 video_codec_options=i-frame-interval=<n> ... [crop= + display_id= + tcp_host= + tcp_port=]`
4. 先连视频 socket，收 `1B dummy` 后再连控制 socket：server 的 `DesktopConnection` 会阻塞在 control accept，两路就绪后才发 `64B 设备名 + 4B codec + 8B 宽高`；direct 模式由 server 主动连回
5. `scid` 是 8 位 hex 且必须 ≤ `0x7fffffff`；forward 的 TCP 监听早于设备端 abstract socket，握手失败要重连重试

`send_frame_meta=true` 时每包带 `[8B PTS][4B size]`，宿主按 meta 切帧（不再等下一帧首 NAL，省 1 帧）；SPS/PPS 随关键帧解析并缓存，晚加入的客户端在首个关键帧前补发参数集。

**多屏 / 眼镜屏**：`/remote/state` 用 `dumpsys display` 列出 Display，默认选**眼镜屏**——`type EXTERNAL` 或 3840×1200 那块（HDMI「Rokid Max 3」），其次按面积最大兜底。眼镜屏 id 会随插拔/场景变化，hub 每 3s 复查、连续两次指向新屏才重开会话（防抖）。侧栏下拉可手动指定，写入 config 的 displayId 优先（不存在时自动回退动态选屏）。

**立体屏裁剪**：3840×1200 的眼镜屏只编码左眼 1920×1200（`crop=1920:1200:0:0`），带宽减半；客户端画左半，触摸/指针坐标按左半折算。

**截屏 / 录屏**（画面右下角悬浮按钮）：截屏从 canvas `toBlob('image/png')`，无 WebCodecs 时走 `/remote/screenshot`；录屏 `canvas.captureStream(30)` + `MediaRecorder` → WebM。

## 实时画面（MRC 备选源）

侧栏「显示」下拉除 scrcpy 的各 Display 外，还有 **MRC · Rgb / MRC · Gray** 两项，用于把画面切到设备端 MRC（Rokid MRC Server）的投屏输出：

- 起流：插件向设备发 `adb shell am broadcast -a com.rokid.mrc.server.CAST_CONTROL --ez start true --es strategy ost-rgb|ost-gray`（不依赖 App 内按钮，也不依赖 producer app）。
- 画面：面板内嵌 `http://<设备IP>:18080/video`（纯视频页：无 UI、无黑边），MRC 服务端自己编码/合层，不经过 scrcpy 的虚拟屏采集。面板侧通过同源反代 `GET /remote/mrc/viewer` 加载该页（端点已改写、SSE 关闭走轮询），因此右下角与 scrcpy 一致提供 **重置 / 截屏 / 录屏**；「显示」下拉里的 MRC 选项显示为 `MRC · Gray · 1920×1200`。
- 停流：点「停止投屏」或切回 scrcpy 时发 `--ez start false`，同时拆掉本地上游并落「用户停止」闩锁——窗口轮询/回前台不会再把流拉起，只有点「开始投屏」恢复；`/status` 里可看到 `state/width/height/strategy`。启动/关闭过程中按钮显示「启动中…/关闭中…」且不可交互，状态条以设备真实状态为准（`空闲` 即停止完成）。
- 前提：设备上的 MRC Server 需包含 release 版 `CAST_CONTROL` 广播接收器与 `/video` 路由（1.5.x 起，见 MRC 仓库 `feat/mrc-video-only`）；不满足时下拉会显示「MRC 画面不可用」并保留 scrcpy 路径。
- 本地解码（v1.3.0+）：宿主用 werift 作为设备侧唯一 WebRTC viewer，把 H.264 经 `/remote/mrc/stream` WS 扇出给所有面板窗口，WebCodecs 解码到 canvas；内嵌播放页只在 `mrcLocal=false`（禁用本地流）时使用，WS 断线固定 300ms 重连、不再自动回退 iframe。多窗口共享一路上游，设备不再被反复 takeover；最后一窗离开 90s 宽限，隐藏窗口立即释放。
- 稳定性：起流幂等 + 同 serial 串行化（多窗口同时接流只广播一次）；上游 start/stop 竞态有中止守卫（不留僵尸 viewer）；上游断线立即重试一次，之后 0.8s 起指数退避（封顶 15s）；客户端 WS 断线固定 300ms 重连（仅聚焦窗口）；建连成功即发 PLI 要 IDR，观看中每 5s PLI 保活，丢包/降级几秒内自愈（`ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS=0` 关闭）。
- 延迟：设备 /status 实测 `cameraImageLatencyMs≈72`、`unityCompositeLatencyMs≈7.6`；本链路只增加 depacketize（~2ms）+ 本地 WS（<1ms）+ 硬件解码。面板 `decodeQueueSize` 超 8 帧先丢 delta 并请求新 IDR，避免队列越堆越慢；再进一步降延迟要动设备端编码/合层（见 DEV-013 设计文档）。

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
- **双轨验收**：系统级（adb 输入 / 真实鼠标）验「用户真能这样操作」，测试模式验「逻辑与空间关系」，两者互不替代。

## 验证

```sh
node --check lib/index.js && node --check lib/client.js && node --check src/device.js && node --check src/bridge.js
node --test "test/*.test.js"
./agent-workflow/check_workflow.sh
```

`node --test` 的 session 用例用假 adb + 假 scrcpy server 把「握手 → 帧解析 → 控制包字节」整条链路跑通，不需要真机。

真机手测：

```sh
adb devices                       # 设备在线
node --test "test/*.test.js"
# 打开侧栏页签：画面 ~60fps、单击进入交互、R 归位、双击 Space 退出
adb logcat -s Unity | grep -iE "MouseEventInput|VirtualController|OnTouchEvent"
```

## 状态与已知限制

v1.0.0：投屏（adb + 局域网直连）、交互注入、相机接管、桥通道、设备管理与重连、命令中心均已可用。

已知限制：

- 直连模式要求宿主与设备同网段；跨网段/多网卡会回退 adb。
- 无键盘注入；测试模式 UI 未做。
- 眼镜屏截图受 `FLAG_SECURE` 影响可能全黑，请以投屏流为准。
- 设备端需安装含 `RokidRemote` 模块的 SDK 构建（47654 才会监听）。
