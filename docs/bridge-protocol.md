# UXR 控制协议（v2，WebSocket）

插件与设备内 **RokidRemote 服务**（SDK 侧，`rokid_uxr_sdk/Runtime/Scripts/Module/RokidRemote/`）
之间的最小协议。服务跑在目标 app 里，只监听设备 `127.0.0.1:<port>`；插件通过 `adb forward`
把它映射到本机 loopback，再用 WebSocket 长连接收发 JSON 文本帧。

```text
DSH 侧栏面板 ──HTTP /remote/bridge──▶ lib/index.js ──WebSocket──▶ 127.0.0.1:<port>
                                                                  │ adb forward tcp:<port> tcp:<remote>
                                                                  ▼
                                                      app 内 RokidRemote 服务 ──▶ UXR SDK / 相机控制器
```

为什么从 v1 的 HTTP 换成 WebSocket：相机控制是 60–90Hz 的位姿小包，需要长连接与低延迟；
HTTP 每次调用都要新建连接，且无法表达「持续驱动 TSF」的语义。

## 帧格式

请求：

```json
{ "tool": "camera.set_pose", "args": "{\"x\":0,\"y\":0,\"z\":-2,\"yaw\":15}" }
```

- `args` 是 **JSON 字符串**（SDK 侧用 `JsonUtility`，不支持字典）；
- 缺省 `args` 视为 `{}`。

成功：

```json
{ "ok": true, "tool": "camera.set_pose", "state": "{\"module\":\"rokid-remote-control\",\"attached\":true,\"x\":0,\"y\":0,\"z\":-2,\"yaw\":15,\"pitch\":0,\"roll\":0}" }
```

失败：

```json
{ "ok": false, "tool": "input.hover", "code": "bridge-bad-args", "message": "缺少参数：dy" }
```

`state` / `data` 也都是 JSON 字符串，插件侧会解析成对象再返回给前端。

## 工具表

| 工具 | 参数 | 说明 |
|---|---|---|
| `sdk.health` | — | 探活：`data` 返回 `{ok,app,version,protocol,tools[]}` |
| `sdk.state` | — | 读取相机控制器状态：`{module,attached,testMode,x,y,z,yaw,pitch,roll}` |
| `camera.attach` | — | 激活相机控制器：`Camera.main` 挂到控制器 TSF 下（TSF 初始位姿为原点），暂停 `RKCameraRig` 写入 |
| `camera.detach` | — | 解除接管：相机还原到原父级/局部 pose，恢复 `RKCameraRig` |
| `camera.set_pose` | `x,y,z`（必填，米）+ `yaw,pitch,roll`（度） | 设置控制器 TSF 位姿；未接管时先自动接管 |
| `viewer.set_pose` | 同上 | `camera.set_pose` 的别名 |
| `viewer.reset` | — | TSF 位姿归零（原点 + identity） |
| `test_mode.enable` / `disable` / `reset` | — | 置/清 `TestModeEnabled` 标志，`reset` 同时归零位姿 |
| `input.activate` | — | 把交互切到 SDK 自带 Mouse 模块（记住原模块，释放时可还原） |
| `input.deactivate` | — | 切回接管前的交互模块 |
| `input.pointer` | `x`,`y`（0..1，左上原点） | 编辑器式指向：Mouse 射线直接指到画面坐标对应位置 |
| `input.hover` | `dx`,`dy`（像素） | 注入鼠标移动增量，驱动 Mouse 射线转动 |
| `input.click_down` / `input.click_up` | — | 鼠标左键按下/抬起（射线选中与触发） |
| `input.scroll` | `dy` | 注入滚轮增量 |
| `input.press` / `input.release` | — | 兼容别名，等价 click_down / click_up |

参数在插件侧先校验（白名单 + 必填 + 类型 + 丢弃未知键），不合法直接返回，不会发起连接。

## 插件侧错误码

| code | HTTP（`/remote/bridge` 路由） | 含义 |
|---|---|---|
| `bridge-bad-tool` | 400 | 工具不在白名单 |
| `bridge-bad-args` | 400 | 参数缺失 / 类型不对 |
| `bridge-not-configured` | 503 | 没配端口，也没 `adb forward` |
| `bridge-unreachable` | 502 | 连不上（forward 在但服务没起、或端口错） |
| `bridge-timeout` | 504 | 超过调用超时（默认 5s） |
| `bridge-bad-response` | 502 | 桥返回不是 JSON |
| `bridge-error` | 502 | 服务内部错误（透传 `message`） |
| `input-unsupported` | 502 | 设备侧明确拒绝（如 `input.*`） |

## SDK 侧实现

见 `rokid_uxr_sdk/Documentation~/modules/rokid-remote-control.md`。要点：

- 纯 C# 的 `TcpListener` + WS 握手/分帧，不依赖 AAR 里的 Java Service；
- `[RuntimeInitializeOnLoadMethod(BeforeSceneLoad)]` 随 app 自动创建宿主；
- 请求排队到主线程执行（2s 超时回 `bridge-timeout`），避免在 socket 线程碰 Unity API；
- 相机接管在 `CameraControllerLayer`：记录原父级 → 停 `RKCameraRig` → 新建原点 TSF → 相机 `SetParent(tsf, true)`，
  首帧不跳变。

## 接入（真机）

1. app 集成 SDK 后启动，服务自动监听 `47654`（可用 `RokidRemoteService.Initialize(port)` 改）；
2. 本机：`adb forward tcp:47654 tcp:47654`；
3. 插件：`POST /remote/bridge/connect {"port":47654}`（内部执行 forward + 探活），
   或写 `~/.rokid-remote/config.json` 的 `bridgePort` / `bridgeRemotePort`；
4. 之后 `POST /remote/bridge {"tool":"camera.attach"}` 即可接管。

端口解析优先级：`ROKID_REMOTE_BRIDGE_PORT`（env）> config `bridgePort` > 未配置；
设备侧端口：`ROKID_REMOTE_BRIDGE_REMOTE_PORT` > `bridgeRemotePort` > 与本地端口相同。

## 手动验证

离线（不需要真机）：

```sh
node test/fixtures/mock-bridge.mjs 47654     # ws://127.0.0.1:47654
node --test test/bridge.test.js              # 参数校验 / 错误码 / 状态推导 / 路由
```

真机：

```sh
adb forward tcp:47654 tcp:47654
node -e '
const ws = new WebSocket("ws://127.0.0.1:47654");
ws.onopen = () => ws.send(JSON.stringify({ tool: "camera.attach", args: "{}" }));
ws.onmessage = (e) => { console.log(e.data); ws.close(); };
ws.onerror = () => console.log("unreachable");
'
adb forward --list
adb forward --remove tcp:47654
```

`camera.attach` 之后应该看到 `attached: true`，并且画面被 TSF 接管（位姿可被 `camera.set_pose` 驱动）；
`camera.detach` 后恢复由 `RKCameraRig` 驱动。

## 旧版（v1，HTTP）

v1 是 HTTP 的 `GET /remote/health` + `POST /remote/tool`，已由 v2 取代；插件保留 `docs/bridge-protocol.md`
历史版本只为对照。若目标是只实现了 v1 的 app，会收到 `bridge-timeout` / `bridge-bad-response`，
不会静默成功。
