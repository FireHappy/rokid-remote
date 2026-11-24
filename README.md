# Rokid Remote

面向 **DeepSeek Harness（DSH）** 的 UXR 空间交互控制台插件：一块投屏画面 + 一个可开关的 UXR 测试模式。

> 看见空间、控制视角、驱动交互。

## 目标

把「AR 测试」降到和 2D 测试同一个操作面：

- 右侧边栏看设备实时画面（scrcpy H264 流 → WebCodecs 解码到 canvas），点画面 = 触摸注入，拖动 = 滑动；无 WebCodecs 时自动退回 adb 截屏轮询；
- 目标 app 接入 UXR Test Bridge 后，可开关测试模式、控制观察者（相机父级）、读取 SDK 状态（射线命中对象 / pointer 状态）；
- 相机控制叠加在 SLAM 之上（`ViewerRoot` 父级偏移），不覆盖、不抢 SLAM 的局部 pose；
- 不依赖 AltTester，不需要改被测应用的数据结构。

## 组成

| 部分 | 位置 | 职责 |
|---|---|---|
| 服务端 | `lib/index.js` | `/remote/*` 路由：设备状态、截屏、tap/swipe/key、测试桥透传、Display 切换、scrcpy 流与 WebSocket、10s 自动重连 |
| 设备层 | `src/device.js` | adb 封装（设备发现、设备详情、Display 列表、配置持久化、截屏、坐标换算、输入注入） |
| scrcpy | `src/scrcpy/` | 直接说 scrcpy 3.x 协议：会话握手、H264 Annex-B 切分、access unit 组装、触摸注入、display_id 选择 |
| 多播中枢 | `src/scrcpy/hub.js` | 一个设备一条流，多个页签共享；无人观看 20s 后自动停 |
| WebSocket | `src/ws.js` | 极简 RFC 6455 服务端（握手/掩码/分片/ping-pong），不依赖 `ws` 包 |
| 控制通道 | `src/bridge.js` + `src/ws.js` | WebSocket 协议校验 + `adb forward` 通道 + 探活/状态：`camera.* / viewer.* / sdk.* / test_mode.*`（协议见 `docs/bridge-protocol.md`） |
| 客户端 | `lib/client.js` | 右侧边栏页签（手写 ModuleLoader chunk，无构建步骤）：设备详情、Display 下拉、IP:端口连接、截屏/录屏 |

## 路由

```text
GET  /remote/state?serial=         → { device, bridge }
                                    device: connected / serial / ip / port / info{sn,name,model,
                                    manufacturer,android,sdk} / size / displays[{id,width,height}] / displayId
GET  /remote/screenshot?serial=    → image/png（兜底通道）
POST /remote/tap        {x,y,normalized?,serial?}
POST /remote/swipe      {from,to,durationMs}
POST /remote/key        {keycode}
POST /remote/connect    {serial} 或 {host,port}   → adb connect，并写回 ~/.rokid-remote/config.json
POST /remote/display    {displayId,serial?}      → 保存 displayId 并停掉该设备旧投屏会话
POST /remote/bridge     {tool,args}          → 校验后转发测试桥；错误码 bad-tool/bad-args→400，
                                              not-configured→503，timeout→504，其它桥错→502
POST /remote/bridge/connect    {port?,remotePort?,serial?}
                                            → 端口写回配置 + adb forward + 探活 → {forwarded,reachable,health}
POST /remote/bridge/disconnect {port?,serial?} → 拆除 adb forward
GET  /remote/scrcpy                → { sessions: [...] }
POST /remote/scrcpy/stop           → 停会话 {serial?}
WS   /remote/stream?serial=&displayId=&maxSize=&bitRate=&maxFps=
                                  → 下行：{type:'config'} 文本 + [1 字节 key 标记|Annex-B AU] 二进制
                                  → 上行：{type:'touch', action:'down'|'move'|'up', x, y}（0..1 归一化）
```

全部走宿主连接认证围栏（`ctx.connection.requestRejection`）。

## 配置

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `ROKID_REMOTE_SERIAL` | 目标设备 serial（如 `192.168.4.173:5555`） | 读 `~/.rokid-remote/config.json`，再回退第一台在线设备 |
| `ROKID_REMOTE_CONFIG` | 配置文件路径（测试注入用） | `~/.rokid-remote/config.json` |
| `ROKID_REMOTE_ADB` | adb 可执行文件 | `adb` |
| `ROKID_REMOTE_BRIDGE_PORT` | UXR Test Bridge 本地端口（需 `adb forward`；优先于配置） | 未设置则读 config 的 `bridgePort` |
| `ROKID_REMOTE_BRIDGE_REMOTE_PORT` | 设备侧桥端口（forward 的目标） | 与本地端口相同 |
| `ROKID_REMOTE_BRIDGE_HOST` | 桥地址 | `127.0.0.1` |
| `ROKID_REMOTE_MAX_SIZE` | scrcpy 视频长边像素上限 | `1280` |
| `ROKID_REMOTE_BIT_RATE` | 视频码率（bps） | `4000000` |
| `ROKID_REMOTE_MAX_FPS` | 帧率上限 | `30` |
| `ROKID_REMOTE_SCRCPY_SERVER` | scrcpy-server jar 路径 | 仓库 `vendor/scrcpy-server` |
| `ROKID_REMOTE_SCRCPY_VERSION` | server 版本串（须与 jar 一致） | `3.3.4` |
| `ROKID_REMOTE_DEBUG` | 打开 scrcpy/流/重连日志 | 关 |

`~/.rokid-remote/config.json` 记录 `{ serial, host, port, displayId, bridgePort, bridgeRemotePort }`：侧栏「连接」写入
host/port/serial，Display 下拉写入 displayId；服务端每 10s 检查一次该 TCP serial，
掉线自动 `adb connect`（对齐 master 设备模块的重连定时器）。

## 安装（桌面 profile）

```sh
cd ~/.dsh/profiles/desktop
pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote
```

然后把 `rokid-remote` 追加到 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。
未安装时也可直接 `node -e` 起本地 HTTP 冒烟测试，见 `test/`。

## 实时画面（scrcpy 协议直连）

不调用桌面 scrcpy 客户端，直接按协议跟设备说话（`src/scrcpy/session.js`）：

1. `adb push vendor/scrcpy-server` → `/data/local/tmp/scrcpy-server-<ver>_<scid>`
2. `adb forward tcp:<port> localabstract:scrcpy_<scid>`
3. `adb shell CLASSPATH=... app_process / com.genymobile.scrcpy.Server <ver> tunnel_forward=true send_frame_meta=false ... [display_id=<id>]`
4. 先连视频 socket，收到 `1B dummy` 后**立刻再连控制 socket**：server 的
   `DesktopConnection.open()` 会一直阻塞在 control `accept()`，两路都就绪后才在视频
   socket 上发 `64B 设备名 + 4B codec + 8B 宽高`，之后是裸 H264（Annex-B）；
   控制 socket 上没有 dummy，建立后写 `INJECT_TOUCH_EVENT`（32 字节，大端）
5. `scid` 是 8 位 hex，但必须 ≤ `0x7fffffff`：server 用 `Integer.parseInt(scid, 16)`，
   高位为 1 会直接抛 `NumberFormatException`；`adb forward` 的 TCP 监听早于设备端
   abstract socket 就绪，因此握手失败要换连接重试（`_openStream`）

服务端把字节流切成 NAL 再组装成 access unit（一帧延迟，30fps 约 33ms），
每个 AU 前加 1 字节 key 标记后经 WebSocket 推给客户端；客户端用 WebCodecs
`VideoDecoder` 解码并画到 canvas，指针事件按 0..1 归一化回传，由服务端换算成帧坐标注入。

**多屏 / 3D 屏（动态选屏）**：`/remote/state` 用 `dumpsys display` 列出所有 Display，
默认选**眼镜屏**——`type EXTERNAL` 或 3840×1200 的那块（HDMI「Rokid Max 3」），
其次才按面积最大兜底。眼镜屏的 display id 会随插拔/场景变化（实测 2/13/16/19）：
hub 每 3s 用 `dumpsys display` 重新解析，连续两次指向新屏才重开会话（防抖），
所以面板不用手填 id 也能一直跟着眼镜走。侧栏下拉可手动改，写入 config 的 displayId 优先级最高
（但该 id 已不存在时会自动回退到动态选屏）。会话默认按 Display 原生分辨率编码（`max_size=0`），
不再把 3840×1200 压成 1280×400。

**截屏 / 录屏**（画面右下角悬浮按钮）：

- 截屏：实时流下从 canvas `toBlob('image/png')` 下载；无 WebCodecs 时走 `/remote/screenshot`；
- 录屏：`canvas.captureStream(30)` + `MediaRecorder` 下载 WebM（编码是 WebM，不是 MP4）。
- 眼镜立体屏（EXTERNAL / 3840×1200）画面只画**左眼那一半**：解码后按 `w/2` 裁剪再画到 canvas，
  所以截屏、录屏天然就是左半；触摸注入坐标也按左半折算（x/2）回设备。非立体屏仍画整屏。

**离线验证**：`node --test "test/*.test.js"` 里的 session 用例用假 adb + 假 scrcpy server
把「握手 → 帧解析 → 控制包字节」整条链路跑通，不需要真机。

**真机手测清单**（设备回来后按顺序做）：

```sh
adb devices                       # 设备在线
scrcpy --version                  # 3.3.x，与 vendor/scrcpy-server 对齐
node --test "test/*.test.js"
# 打开侧栏页签，看画面是否 30fps 级、点击是否有回馈
adb logcat -s Unity | grep -iE "MouseEventInput|VirtualController|OnTouchEvent"
```

最后一条决定点击是否真的进了 UXR 的输入系统（见「UXR 输入链路」）。

## UXR 控制服务（插件侧通道）

协议 v2 已切到 WebSocket：服务跑在 app 内的 SDK（`rokid_uxr_sdk/Runtime/Scripts/Module/RokidRemote/`），
插件通过 `adb forward` 建立本机→设备端口映射，再用长连接收发 JSON 文本帧。
工具名统一为 `camera.* / viewer.* / sdk.* / test_mode.* / input.*`（`input.*` 目前返回 `input-unsupported`）。
协议细节见 [docs/bridge-protocol.md](docs/bridge-protocol.md)，SDK 侧说明见
`rokid_uxr_sdk/Documentation~/modules/rokid-remote-control.md`。

插件侧能力：

- 端口解析（`ROKID_REMOTE_BRIDGE_PORT` env > config `bridgePort`；设备侧端口可单独指定）；
- `POST /remote/bridge/connect|disconnect`：写配置 + `adb forward tcp:<port> tcp:<remote>` 建立/拆除 + 探活；
- `POST /remote/bridge {tool,args}`：白名单与参数校验后转发 WebSocket，错误码映射到 HTTP（400/502/503/504）；
- `/remote/state` 返回带 2.5s 缓存的 `bridge` 状态（configured / forwarded / reachable / health）。

面板没有测试桥 UI（2026-11-23 按产品意见整体移除）。相机控制直接叠在投屏画面上，按编辑器运行窗口的习惯操作：

| 操作 | 行为 |
|------|------|
| 点击画面 | 接管相机 + 把 SDK 交互切到自带的 Mouse 模块（记住原模块）；点画面以外任意位置即释放并切回原模块 |
| 移动鼠标 | 编辑器式指向：按画面坐标把 Mouse 射线直接指到鼠标位置（`input.pointer`） |
| 左键 | 设备端鼠标左键：选中 / 触发（`input.click_down` / `input.click_up`） |
| 按住右键拖动 | 旋转相机（水平 yaw / 垂直 pitch，pitch 限 ±80°） |
| `W` `A` `S` `D` | 相对当前朝向前后左右移动（1.5 m/s） |
| `Q` `E` | 升降 |
| `Shift` | 移动加速到 4.5 m/s |
| 鼠标滚轮 | 转发给设备：抓取时调射线距离、UGUI 区域滚动（`input.scroll`） |
| 双击 `Space` | 控制器位姿归零（原点 + 无旋转），视角回默认 |

点击画面会自动 `POST /remote/bridge/connect` + `camera.attach` + `input.activate`，位姿从原点起步；焦点离开画面即 `camera.detach` + `input.deactivate`（切回接管前的交互模块）。
现阶段手测走 HTTP 路由或本机假服务：

```sh
node test/fixtures/mock-bridge.mjs 47654     # ws://127.0.0.1:47654
node --test test/bridge.test.js              # 离线回归（假 adb + WS 假桥）
```

## 设计约束

- **输入进现有链路**：测试模式强制 `InputModuleType.Mouse` 并锁定自动切换，事件仍走 `MouseEventInput → MouseRayPose → MouseRayCaster → EventSystem`，不另造点击系统。
- **相机控父级**：`RKCameraRig` 局部 pose 归 SLAM；测试位姿作用于 `ViewerRoot`（`W = P × H`），`viewer.reset()` 归零。
- **观察者是整体**：`MouseRayInteractor` 不在相机子树内，`ViewerRoot` 需同时覆盖相机与交互器（或在移动后重锚射线）。
- **双轨验收**：系统级（adb 输入 / 真实鼠标）验「用户真能这样操作」，测试模式验「逻辑与空间关系」，两者互不替代。

## 状态

- 阶段：v0.1 骨架 + 设备/投屏模块移植（设备详情、Display 动态跟随、原生分辨率投屏、
  截屏/录屏、10s 重连）；控制通道已切 WebSocket（协议 v2），**SDK 侧 RokidRemote 服务已实现**
  （`camera.attach/detach/set_pose`、`sdk.health/state`），待真机联调；面板暂无控制 UI
- 待验证：`adb shell input` 注入能否驱动 UXR 的 VirtualController 链路（设备在线后第一步）；
  真机上 `display_id` 与 `dumpsys display` 的解析结果需按机型核对

## 命令中心（独立插件）

仓库内还有 `plugins/command-center/`（包名 `rokid-remote-command-center`）：通用命令注册表，
右侧边栏「命令中心」页签可视化搜索/填参/运行/停止/看输出，agent 通过 `rokid_remote_command`
工具运行同一份命令。数据落盘 `~/.rokid-remote/commands.json`，首次用 ADB/CMD 32 条种子播种；
ADB 命令自动加 `-s <serial>`，只运行注册表里的命令，不做任意 shell 透传。

安装：`cd ~/.dsh/profiles/desktop && pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote/plugins/command-center`，
再把 `rokid-remote-command-center` 加入 `dsh.profile.bundles` 并重启 DSH。它独立安装，不依赖主插件。
