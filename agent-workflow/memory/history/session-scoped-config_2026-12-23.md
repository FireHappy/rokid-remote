# Rokid Remote 配置跟随会话（DEV-035）· 2026-12-23

## 需求

用户：rokid-remote 配置应该跟随会话；每个会话可能有不同设置，需要远程不同设备。全局 `~/.rokid-remote/config.json` 不适合做所有会话的共享状态。

## 实现

- **会话配置层 `src/device.js`**
  - 目录：`<配置目录>/sessions/<safe>-<sha1(key)>.json`；`normalizeSessionKey` 去换行/限长 200。
  - `readConfigForSession(key)`：读全局 `readConfig()`，有会话 key 时深合并覆盖（顶层浅合并 + `displays` 对象深合并）。
  - `writeConfigForSession(key, patch)`：有 key 只更新会话文件（tmp+rename，复用 configWriteChain 串行）；无 key 退回 `writeConfig(patch)`（旧客户端/agent 工具兼容）。
  - `resolveSerial(sessionKey)`：env > 会话配置 serial > host:port > 在线设备。
- **服务端 `lib/index.js`**
  - `sessionKeyOf(req,url)`：HTTP header `x-rokid-session`（encodeURIComponent，服务端 decode）或 URL `?session=`。
  - `/remote/state`：按 session 读配置；`deviceStateShared(serial, sessionKey)` 把 config 传给 `deviceState` 计算会话级 displayId（probes 缓存仍按 serial 共享，inflight key 为 serial|session）；`bridgeState(sessionKey)` 缓存按会话。
  - `/remote/connect` remember 写会话；`/remote/display` 读写会话 displays；`/remote/bridge*` 目标/状态/端口写读会话；`resolveSerial(session)` 贯穿 screenshot/tap/swipe/key/refresh/display/mrc/start/stop/viewer/stream/control；`capabilitiesForSerial(serial, session)`。
  - `resolveDisplayFor(serial, sessionKey)` 与 `resolveTransport(serial, sessionKey)`；ScrcpyHub `_resolveDisplay(serial, sessionKey)`/`resolveTransport(serial, sessionKey)`，`addClient(overrides.sessionKey)` 记 `entry.sessionKey`，ensure/reconcile/restart/reset 均传 sessionKey。
  - `/remote/stream`、`/remote/control` 从 URL `?session=` 读配置；`/remote/mrc/stream` 默认 serial 也按 session 解析（MRC 设备 key 仍按 IP/SN 全局唯一）。
- **客户端 `lib/client.js`**
  - `readSessionKey(panelKey)`：DSH sessionId/panelKey 直接作为会话 key；无作用域浏览器页签在 sessionStorage 生成稳定 `tab-*` key。
  - `requestJson(url, init, sessionKey)` 合并 `x-rokid-session`（保留原 headers）；`getJson/postJson` 增加 sessionKey 参数；组件内 `apiGetJson/apiPostJson`，ScreenView 用 `sGetJson/sPostJson` 并给 `/remote/stream`、`/remote/control` WS 加 `session=`；截图 fetch 也带 session header。
  - `source` 与 `mrc-local` 的 localStorage key 按 sessionKey 隔离（首次无值 fallback 旧全局 key）；设备下拉切换 `/remote/connect` 用 remember:true（带 session header 时写会话配置而非全局）。
- **兼容性**：无 session header 的旧客户端、agent 工具、CLI/standalone 仍走全局 `config.json`；`/remote/connect {remember:false}` 行为不变（仅当前面板，不写配置）。

## 验证

- 新增 `test/session-config.test.js`：会话覆盖/深合并/隔离/resolveSerial/全局兼容。
- `test/multi-device.test.js` +1 路由集成：session A remember 连接 DEVICE_B 不改全局；无 serial 时 A 解析到 DEVICE_B、无会话走全局；B 的 Display 0 不影响其它会话/全局（全局保持 2）。
- `test/client-tabs.test.js` +1：`x-rokid-session` header（保留 content-type）、tab sessionKey 稳定、特殊字符编码。
- 根测试 135/135、opencode 33/33、awf verify DEV-035 PASS、check_workflow 通过。

## 注意

- 会话配置文件会随 DSH session 数量累积（小 JSON，必要时可后续加清理策略）。
- 物理设备流仍全局唯一（DEV-034 IP/SN 规范 key + DEV-033 MRC 租约），会话只隔离配置/选择；同一设备被两个会话同时观看时共享同一流，Display 偏好按最后接入会话/显式 displayId 覆盖，不保证同设备多 Display 并发（单设备单 scrcpy 会话限制）。
- mrcUserStopped 停止闩锁仍按设备全局（停流是设备级动作，避免其它窗口自动把设备流拉起）。

## 复核加固（第二轮）

- WS `/remote/stream`、`/remote/control` 的 control 指令改走 `makeSessionBridgeCaller(sessionKey, serial)`：按会话配置解析 bridge target，2s 缓存 + 配置/端口变化自动刷新，不再落到全局 bridge 端口/错误设备；新增 `test/session-config.test.js` WS 会话桥集成测试（有会话配置成功、无配置返回 bridge-not-configured 且不触碰 mock bridge）。
- `bridgeState(sessionKey, serial)` 用本次实际 serial 覆盖目标设备检查 forward；`/remote/bridge/connect` 状态同样带已解析 serial；`callBridgeRecovering` 先解析 serial 再构造 target。
- 客户端 MRC stream WS 增加 `session=` 且 MRC effect deps 含 sessionKey；所有 `capabilitiesForSerial` 调用补 sessionKey；`sessionKeyOf` header decodeURIComponent、query 直接使用已解码值并统一 normalize；ScreenView effect/takeShot deps 补 sessionKey。
- README / memory 旧描述同步（remember:true 写会话、readPanelKey 优先级、entry.serial 更新语义）。
