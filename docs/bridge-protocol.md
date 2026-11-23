# UXR 测试桥协议（v1）

插件与「目标 app 内的 Test Bridge」之间的最小 HTTP 协议。桥跑在目标 app 里（Unity 侧），
监听设备上的一个 TCP 端口；插件通过 `adb forward` 把它映射到本机 loopback，再用
`POST /orbit/bridge` 调用。插件不内嵌任何 Unity/SDK 逻辑，只做协议与状态。

```text
DSH 侧栏面板 ──POST /orbit/bridge──▶ lib/index.js ──fetch──▶ 127.0.0.1:<port>
                                                              │ adb forward tcp:<port> tcp:<remote>
                                                              ▼
                                                    目标 app 内 Test Bridge ──▶ UXR SDK
```

## 端点

### `GET /orbit/health`

探活用。返回：

```json
{
  "ok": true,
  "app": "orbit-test-bridge",
  "version": "1.0.0",
  "protocol": 1,
  "tools": ["test_mode.enable", "sdk.state"],
  "device": { "serial": "192.168.3.102:5555", "displayId": 2 }
}
```

`tools` 用于前端显示桥能力；`protocol` 与插件 `BRIDGE_PROTOCOL = 1` 对齐，不匹配时插件仍放行
但面板会显示实际版本。

### `POST /orbit/tool`

请求：

```json
{ "tool": "viewer.set_pose", "args": { "x": 0, "y": 1.6, "z": -2, "yaw": 15, "pitch": -10 }, "protocol": 1 }
```

成功：

```json
{ "ok": true, "tool": "viewer.set_pose", "state": { "viewer": { "x": 0, "y": 1.6, "z": -2 } } }
```

失败（HTTP 4xx/5xx 或 `ok:false` 均可）：

```json
{ "ok": false, "tool": "viewer.set_pose", "error": { "code": "bridge-error", "message": "sdk not ready" } }
```

`state` 为桥侧最新状态快照（可选）；`sdk.state` 用 `data` 返回结构化状态，面板直接展开：

```json
{ "ok": true, "tool": "sdk.state", "data": { "module": "uxr", "testMode": true, "viewer": {...}, "slam": "tracking", "ray": { "hover": "Cube", "selected": null } } }
```

## 工具表

| 工具 | 参数 | 说明 |
|---|---|---|
| `test_mode.enable` | — | 开测试模式：输入锁定鼠标、射线走测试链路 |
| `test_mode.disable` | — | 关测试模式，恢复自动输入切换 |
| `test_mode.reset` | — | 关测试模式并清空测试位姿 |
| `viewer.set_pose` | `x,y,z`（必填，米）+ `yaw,pitch`（度，可选） | 设置相机父级（ViewerRoot）位姿 |
| `viewer.reset` | — | 相机父级位姿归零 |
| `input.move_delta` | `dx,dy`（必填） | 按单位平移指针 |
| `input.press` | `button`（必填，如 `trigger`/`grip`/`primary`） | 按下指针按钮 |
| `input.release` | `button`（必填） | 抬起指针按钮 |
| `sdk.state` | — | 读取 SDK 状态 |

参数在插件侧先校验（白名单 + 必填 + 类型 + 丢弃未知键），不合法直接返回，
不会发起 HTTP 请求。

## 插件侧错误码

| code | HTTP | 含义 |
|---|---|---|
| `bridge-bad-tool` | 400 | 工具不在白名单 |
| `bridge-bad-args` | 400 | 参数缺失 / 类型不对 |
| `bridge-not-configured` | 503 | 没配端口，也没 `adb forward` |
| `bridge-unreachable` | 502 | 连不上（forward 在但桥没起、或端口错） |
| `bridge-timeout` | 504 | 超过调用超时（默认 5s） |
| `bridge-bad-response` | 502 | 桥返回不是 JSON |
| `bridge-error` | 502 | 桥内部错误（透传桥的 `error.message`） |

## 接入（目标 app 侧）

1. 在 app 内起一个极小 HTTP server（Unity 可用 `HttpListener`，注意线程与主线程派发），
   监听固定端口（默认 `47654`），实现上面两个端点；
2. 每个工具调用切回主线程执行 UXR SDK 的对应 API，结果写 `state`/`data`；
3. 启动后在日志打印 `listening on 47654`，便于对端口；
4. 插件侧：侧栏「UXR 测试桥」区填端口 → 「桥接」（自动 `adb forward`）→ 状态变「就绪」。

插件端口解析优先级：`ORBIT_BRIDGE_PORT`（env）> `~/.orbit-uxr/config.json` 的 `bridgePort`
> 未配置。设备侧端口：`ORBIT_BRIDGE_REMOTE_PORT` > `bridgeRemotePort` > 与本地端口相同。
面板「桥接」会把两个端口写回配置，便于下次回填。

## 手动验证

面板手测不需要真机桥：先起本机假桥（协议同款，返回固定状态）：

```sh
node test/fixtures/mock-bridge.mjs 47654    # 打印 mock UXR Test Bridge: http://127.0.0.1:47654
```

侧栏「UXR 测试桥」填 47654 → 「桥接」→ 状态变「就绪 · v1.2.3」，再点测试模式 / 应用位姿 / SDK 状态。

手动 curl：

```sh
curl -s http://127.0.0.1:47654/orbit/health | jq .
adb forward tcp:47654 tcp:47654
curl -s -X POST http://127.0.0.1:47654/orbit/tool \
  -H 'content-type: application/json' \
  -d '{"tool":"test_mode.enable","args":{},"protocol":1}' | jq .
adb forward --list     # 确认 tcp:47654 在列表里
adb forward --remove tcp:47654
```

离线回归：`node --test test/bridge.test.js`（用 `test/fixtures/mock-bridge.mjs` + 假 adb，
不依赖真机）。
