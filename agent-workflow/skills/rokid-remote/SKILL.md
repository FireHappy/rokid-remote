---
name: rokid-remote
description: 使用 Rokid Remote 插件投屏、控制 Rokid Station3（面板操作 / /remote/* 接口 / 47654 桥工具 / agent 自动化 / 排障）
whenToUse: 当需要投屏、点击/滑动/按键、相机接管、UXR 测试模式，或排查面板黑屏、连不上、桥不通、延迟高时加载；本仓库自身开发也先读本技能
lifecycle: active
last_reviewed: 2026-12-31
review_after: 2027-03-31
---

# Rokid Remote 使用手册（人 + agent）

> 一份「怎么用」的操作手册。仓库结构、设计细节见 `README.md`；本技能只讲**怎么开、怎么点、怎么用命令驱动、出错先看哪里**。

## 0. 60 秒上手

1. 设备（Station3）与 Mac 在同一 WiFi，且已 `adb connect <设备IP>:5555`（默认 `192.168.3.102:5555`）。
2. DSH 桌面端已加载插件（profile：`~/.dsh/profiles/desktop`，依赖 `rokid-remote`），GUI 侧栏出现 **Rokid Remote** 页签。
3. 打开右侧边栏 → 点「Rokid Remote」→ 看到实时画面即成功。
4. 点一下画面 = 进入「相机接管」（此时左键=设备端鼠标），右键拖拽旋转，WASD/QE 移动，R 归位，**双击 Space 退出**。
5. 面板顶部：「连接」按钮用于切换设备 IP，「Display」下拉切换屏幕（眼镜屏一般是 `EXTERNAL 3840x1200`）。

三条自检（在 Mac 上跑）：

```sh
adb devices                                   # 设备在不在
curl -s http://127.0.0.1:<GUI端口>/remote/state  # 需带 cookie，见 §5
node agent-workflow/skills/rokid-remote/scripts/probe.mjs <GUI端口>  # 一次性看 state+scrcpy+桥
```

## 1. 面板能做什么

| 功能 | 操作 | 说明 |
| --- | --- | --- |
| 实时投屏 | 打开页签自动连 | Rokid 设备默认 MRC · Gray，普通设备默认 scrcpy；scrcpy 5.0.1 H264 → WebCodecs 解码 → canvas，默认 60fps、按 Display 原生分辨率编码，只编码左眼 1920×1200 |
| 切换设备 | 顶部输入 `IP` + `端口` → 连接 | 事务式：先连、再校验设备在线，成功才写配置；失败顶部红字，不会留半截配置 |
| 切换 Display | 顶部下拉 | 眼镜屏、内置屏及非工具自建虚拟屏（排除 scrcpy/MRC 自建虚拟屏）；`displayId` 持久化 |
| 触摸注入 | 画面点击/拖动 | 单击进入相机接管前：普通 touch 点击/滑动 |
| 相机接管 | 单击画面 | 左键=设备鼠标、右键拖拽视角、滚轮、WASD/QE 移动、R 归位、双击 Space 退出 |
| 截屏 | 右下角按钮 | 有画面时从 canvas 导出 PNG，无 WebCodecs 时走 `/remote/screenshot` 兜底 |
| 录屏 | 右下角按钮 | 浏览器 MediaRecorder 录制 canvas |

快捷键（接管状态）：`W/A/S/D` 平移、`Q/E` 升降、`R` 归位、`右键拖拽` 旋转、`滚轮` 前后、`双击 Space` 退出。

## 2. 配置

配置文件：`~/.rokid-remote/config.json`（可用 `ROKID_REMOTE_CONFIG` 覆盖），字段：

```json
{
  "host": "192.168.3.102",
  "port": 5555,
  "serial": "192.168.3.102:5555",
  "displayId": 23,
  "bridgePort": 47654,
  "bridgeRemotePort": 47654,
  "scrcpyTransport": "direct"
}
```

- `serial`：adb 设备标识，优先于 host:port。
- `displayId`：要投的屏幕；留空则自动选眼镜屏（EXTERNAL 或 3840×1200）。
- `scrcpyTransport`：`direct`＝server 反向连宿主 TCP（低延迟，推荐）；`adb`＝传统 adb forward；插件入口只读该配置，`ROKID_REMOTE_SCRCPY_TRANSPORT` 仅在直接构造 `ScrcpySession` 时生效。
- 其他环境变量：`ROKID_REMOTE_ADB`（adb 路径）、`ROKID_REMOTE_SERIAL`、`ROKID_REMOTE_BIT_RATE`、`ROKID_REMOTE_MAX_FPS`、`ROKID_REMOTE_SCRCPY_SERVER`。

## 3. 接口速查（`/remote/*`，需 cookie）

| 路由 | 用途 |
| --- | --- |
| `GET /remote/state` | 设备连接、Display 列表、`displayId`、桥状态 |
| `GET /remote/scrcpy` | 当前 scrcpy 会话：`scid/port/width/height/transport/clients/frames` |
| `POST /remote/scrcpy/stop` | 停会话（`{serial?}`，不带则全停） |
| `POST /remote/connect` | `{serial}` 或 `{host,port}`：事务式切换设备 |
| `POST /remote/display` | `{displayId}`：切 Display（会重开会话） |
| `POST /remote/tap` / `swipe` / `key` | 普通触摸/按键注入（非相机接管模式） |
| `GET /remote/screenshot` | PNG 截屏（兜底通道） |
| `POST /remote/bridge` | `{tool, args}` 透传桥工具（agent 最常用） |
| `POST /remote/bridge/connect` / `disconnect` | 手动建立/断开 `adb forward 47654` |
| `WS /remote/stream?serial=&displayId=` | 视频流（面板用） |
| `WS /remote/control?serial=` | 控制通道：`{type:"control",tool,args}` 或原始 scrcpy 触摸帧 |

高频指令走 `latest-wins` 合并：`input.pointer / input.hover / camera.set_pose`（面板拖拽不会排队）。

## 4. 桥工具（设备端 47654，协议 `rokid-remote-control`）

调用：`POST /remote/bridge`，body `{"tool":"camera.attach","args":{}}`；设备侧的 `args` 必须是 **JSON 字符串**（插件会转）。

| 分组 | 工具 |
| --- | --- |
| 测试模式 | `test_mode.enable` / `disable` / `reset` — 输入链路锁定为鼠标 / 恢复自动切换 / 复位 |
| 输入 | `input.activate`、`input.pointer{x,y}`（0..1 左上原点）、`input.hover{dx,dy}`、`input.click_down/up`、`input.press/release`（别名）、`input.scroll{dy}`、`input.deactivate` |
| 相机父级 | `camera.attach` / `camera.detach` / `camera.set_pose{x,y,z,yaw,pitch,roll}` |
| 观察者 | `viewer.set_pose{x,y,z,yaw,pitch,roll}` / `viewer.reset` |
| 状态 | `sdk.state`（鼠标/相机/位姿/screenW/H/pixelW/H/pointerX/Y/rayVp/eyeVp）、`sdk.health`（app/version/tools） |

注意：
- `input.pointer` 的 x/y 是**画面坐标**（0..1，左上原点），SDK 内部按左眼视口转射线；命中位置以设备实际渲染为准，个别 app 的「画出来的位置」与「命中区」会差一点，属 app 侧渲染问题。
- `input.press/release` 与 `click_down/up` 等价，别再等一次「按下」的回包判断命中了。

## 5. agent 自动化配方（本仓库验证过）

### 5.1 拿 cookie（HTTP 需要）

```sh
node agent-workflow/skills/rokid-remote/scripts/dsh-cookie.mjs 127.0.0.1:<GUI端口>
# 输出 /tmp/dsh-cookie.txt（完整 cookie 值），curl 时用 -H "Cookie: $(cat /tmp/dsh-cookie.txt)"
```

cookie 由 `~/.dsh/.credentials.yaml` 的 `client-connection/browser-session` secret HMAC 签名生成，GUI 重启后端口变化需要重新签。

### 5.2 看状态 + 桥探活

```sh
node agent-workflow/skills/rokid-remote/scripts/probe.mjs <GUI端口>
```

### 5.3 端到端冒烟（改完必跑）

```sh
node agent-workflow/skills/rokid-remote/scripts/smoke.mjs <GUI端口>            # 只读体检（复用现有会话）
node agent-workflow/skills/rokid-remote/scripts/smoke.mjs <GUI端口> --fresh    # 从零起流（会打断当前面板）
node agent-workflow/skills/rokid-remote/scripts/smoke.mjs <GUI端口> --concurrent  # 两个客户端并发接入，验「只起一个会话/一个 server」
```

覆盖：鉴权 → 设备/display → config 到达时间 → 帧率/关键帧 → 服务端会话/transport → 截屏 → 桥 →（可选）并发不互踢。退出码非 0 即失败，桥不可达算 skip。

### 5.4 抓眼镜屏真实画面 + OCR 定位按钮

```sh
# 取 display token（id 不是 screencap 的 -d 参数）
adb -s 192.168.3.102:5555 shell dumpsys SurfaceFlinger --display-id
# 例：Display 4625289596199942677 (HWC display 1) port=21 "Rokid Max 3"
adb -s 192.168.3.102:5555 exec-out "screencap -p -d 4625289596199942677" > /tmp/g.png
bash /Users/chenlin/.agents/skills/mac-ocr/scripts/ocr.sh /tmp/g.png        # 文本
bash /Users/chenlin/.agents/skills/mac-ocr/scripts/ocr.sh /tmp/g.png --json # 带坐标（origin 左下）
```

### 5.5 点一个按钮（不依赖面板）

```sh
# 1) 激活相机控制器（否则 hit-test 可能没鼠标射线）
curl -s -H "Cookie: $(cat /tmp/dsh-cookie.txt)" -H 'content-type: application/json' \
  -d '{"tool":"camera.attach","args":{}}' http://127.0.0.1:<GUI端口>/remote/bridge
# 2) 先挪指针，再按下/抬起（顺序很重要，点击用 go 的位置）
curl -s ... -d '{"tool":"input.pointer","args":{"x":0.14,"y":0.452}}' ...
curl -s ... -d '{"tool":"input.click_down","args":{}}' ...
curl -s ... -d '{"tool":"input.click_up","args":{}}' ...
```

### 5.6 直连设备桥（绕过插件版本/白名单，仅本机可用）

`adb forward` 后桥在本机 `127.0.0.1:47654`，Node/浏览器都可以直连：

```js
const ws = new WebSocket('ws://127.0.0.1:47654')
ws.onopen = () => ws.send(JSON.stringify({ tool: 'sdk.health', args: '{}' }))
ws.onmessage = (ev) => console.log(ev.data)
```

用于：验证设备端新工具、绕过还没重启的插件进程、排查 `bridge-bad-tool`。

## 6. 排障手册（按症状）

| 症状 | 先查 | 处理 |
| --- | --- | --- |
| 面板空白/一直「流断开，重连中」 | `/remote/state` 的 `device.connected`；`/remote/scrcpy` 的 `sessions` | 设备掉线先 `adb connect`；有会话但没 clients 检查 WS 鉴权/插件进程 |
| 反复进出面板「闪一下黑」 | 会话日志 `[scrcpy]`；确认已加载当前版本 | 当前实现保证 config 先于帧、客户端等 config 建解码器；仍复现时刷新/重启 DSH 重载插件 |
| 画面全黑但眼镜里有内容 | `dumpsys SurfaceFlinger` 里 `isSecure=true` 的合成层 | secure 层内容 shell 级采集拿不到（screencap/scrcpy 都会黑），只能换画面源或让 app 走非 secure surface |
| 相机接管失败 | `POST /remote/bridge {"tool":"sdk.state"}` | 先看桥是否 `forwarded/reachable`；`bridge-no-listener`＝app 没起桥（app 没集成 RokidRemote 或没运行） |
| `adb ... device not found` | `adb devices`、设备 WiFi | watchdog 每 2s 检查、失败 2s→4s 退避重连；adb server 异常时自动清理重启；也可手动 `adb disconnect <serial> && adb connect <serial>` |
| 点击漂/不跟手 | 设备端是否画了光标；桥 RTT | 面板本地光标已使用兼容回滚逻辑；控延迟优先看 WiFi（5GHz/重传率）与设备负载 |
| 面板改了没生效 | 改的是 `lib/*`（服务端）还是 `client.js`（客户端） | 客户端刷新即可；服务端需重启 DSH |

**部署坑**：桌面 profile 默认以 `link:` 软链安装（`node_modules/rokid-remote` 指向仓库），改完代码重载 bundle 即可生效；若 profile 使用 `file:` 拷贝安装，则需重新 `pnpm install` 或手动 `cp` 覆盖对应文件后再刷新/重启。

## 7. 验证与发版

```sh
node --check lib/index.js && node --check lib/client.js && node --check src/device.js && node --check src/bridge.js
node --test "test/*.test.js"        # 以当前仓库测试输出为准
./agent-workflow/check_workflow.sh  # 账本/框架校验
```

发版：从 `package.json` 读取当前版本（当前为 `1.9.0`，不要从本技能抄旧版本）+ `CHANGELOG.md` → 本地 commit + 注释 tag，**不 push**，推送由用户触发。

## 8. 注意事项

- 不要 `kill` 正在被面板使用的 scrcpy `app_process`；窗口隐藏/无人观看进入后台宽限（默认 5 分钟，到期无可见客户端才停），残留 server 可用 `adb shell ps -A | grep app_process` 定位后清理旧 scid。
- 设备端 app 必须包含 `RokidRemote` 模块（SDK 分支 `feat/rokidremote` 或合并后的分支），否则 47654 永不监听。
- `screencap -d` 要传 `dumpsys SurfaceFlinger --display-id` 里的 display **token**，不是 `displayId`。
- 改 `dev_UXR_v4.2` 之外的临时 SDK 分支打出来的包要记清分支，避免和正式包混淆。
