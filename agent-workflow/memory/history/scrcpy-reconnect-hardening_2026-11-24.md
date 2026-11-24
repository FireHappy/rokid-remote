# scrcpy 重连机制加固 / adb over WiFi 掉线（2026-11-24）

## 现象
老板反馈：adb over WiFi 多次 `device not found`，需要 `adb connect` 才恢复；「卡/重连」体感明显，
怀疑重连机制本身有问题。延迟修复（5977764）之后仍偶发。

## 证据链（代码 + 实测）
1. 每个页签每 2s 轮询 `/remote/state`，而 `deviceState()` 一次跑 4 条 adb：
   `adb devices`、`shell getprop`、`shell wm size`、`shell dumpsys display`（dumpsys 输出很大）。
   3 个页签 ≈ 1.5 req/s × 4 = **6 条 adb 命令/秒**，再加 hub `_reconcileTick` 每 3s 一次 dumpsys
   → WiFi adb 通道被我们自己的轮询打满，反过来挤占 4Mbps 视频流、把 adb 连接挤掉线。
2. 客户端 `ws.onclose` 固定 3s 无限重连，不看 online；设备离线时每个页签仍每 3s 打服务端
   （触发 adb push/start），与 React effect（依赖 displayId/online）重建形成双重重连。
3. `src/ws.js` 服务端没有 ping 心跳：半开 TCP 连接可能挂很久，hub.clients 里留僵尸连接。
4. `hub.stop()` 只删 entry 不关客户端 socket → 面板永远停在「流已结束」（实测）。
5. 会话意外结束（video socket close / server 崩溃）只广播 end、不自动重启 → 黑屏等手动刷新。
6. adb 自动重连固定 10s 间隔、无退避，offline/unauthorized 时也不先 disconnect 清旧 transport。

## 修复
- `src/device.js`：`DEVICE_TTL = { devices:1s, info:60s, size:30s, displays:10s }`；`deviceState(serial,{cache})`
  字段级缓存，失败也缓存（info/size），devices 失败沿用上次列表并标 `stale`，dumpsys 失败保留旧值 2s 后重试；
  新增 `disconnect(serial)`（仅 TCP serial）。
- `lib/index.js`：`deviceStateShared()` 合并同 serial 并发请求；`/remote/state` 走它。
  自动重连 5s 检查 + 5/10/20/30s 退避（成功后清零），offline/unauthorized 先 disconnect 再 connect。
  `/remote/stream` 握手传 `heartbeatMs: 5000`。
- `src/ws.js`：`upgradeToWebSocket` 支持心跳（ping/pong，`heartbeatMs*3` 无 pong → `ws-ping-timeout` fail）。
- `lib/client.js`：删固定 3s；退避重连 1s→10s+抖动，离线时不重试；effect cleanup 用 `closed` 标志防重入；
  2s watchdog：streaming 但 6s 无帧 → 主动 close 重连（治半开 TCP）；`end` 的 stopped/plugin-unload 保持 idle 不重连，
  其它 reason 关连接走重连。
- `src/scrcpy/hub.js`：会话意外结束 → 给客户端补 SPS/PPS 标记 + 按 `displayId` 指数退避自动重启（1s→15s）；
  `stop(serial)` 给每个客户端发 `end/stopped` 并 close(1000)，清 clients/定时器；dispose 清 restartTimer。

## 验证
- `node --test "test/*.test.js"` **41/41 PASS**（新增：deviceState 字段缓存、stop 关闭客户端、意外结束自动重启）。
- `node --check` 五个文件 OK；`./agent-workflow/check_workflow.sh` 全部通过。
- 待真机复测（部署后需重启 DSH）：需要观察重启后 adb 是否还掉线、以及断网恢复时是否自动连回。

## 下一轮（如果比原生还慢）
调 `max_fps`（原生 60 vs 我们 30）与码率——变量，先测再动，别盲调。

## 简化（2026-11-24 晚，老板：太复杂了，急需简化 去掉冗余）
- 判定冗余并删除：
  1. **服务端 WS 心跳**（`heartbeatMs: 5000` + `src/ws.js` 的 ping/pong 计时器）——客户端已有 6s 无帧 watchdog，
     半开连接会先被客户端主动断开，心跳属于第二套检测器，删。
  2. **客户端 `end` 关连接再重连**——服务端会话结束与连接无关，hub 重建会话会在同一条连接上重新推 config；
     `end` 只更新 UI 文案，不关 socket、不进重连循环。
  3. **socket effect 依赖里的 displayId**——显示跟随由 hub 负责；客户端只在开连接时读 `displayIdRef`，
     displayId 变化不再拆连接（之前每变化一次就断流重连，与 onclose 重试叠加）。
  4. **面板「刷新」「停止投屏」两个按钮**——状态本就有 2s 轮询，刷新冗余；停止改为关闭面板后 20s idle 自动停，
     UI 不再暴露。断线/停止后由画面左上角角标「点此重连」（`reopenRef` → `open()`）单点恢复。
- 保留：客户端退避重连（1s→10s+抖动，离线停手）、6s watchdog、hub 会话自动重启（1s→15s）、
  adb 5s 检查 + 5/10/20/30s 退避、`/remote/state` 字段 TTL 缓存 + 并发合并。
- 验证：`node --test "test/*.test.js"` 41/41 PASS；`node --check` 三个文件 OK。
