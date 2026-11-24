# scrcpy 交互控制链路：独立控制 WS + 触摸合并（2026-11-24）

## 问题（review 结论）

触摸和视频帧共用 `/remote/stream` 一条 TCP：一帧 H264 10–30KB 排在触摸 JSON 前面，
WiFi/adb 一抖就队头阻塞，触摸延迟被视频码率绑定（「有时跟手、有时慢半拍」）。
另外三个次级问题：pointermove 每条必发不合并；首点被「接管相机」吞掉；多指/scroll 未支持。

## 改动（commit 见 git log）

- 服务端 `lib/index.js` 新增 `/remote/control` upgrade：只收小消息（touch / bridge control），
  复用同一套 `fence` + `resolveSerial` + `handleClientMessage`/`callBridge`；不注册 hub client（不占视频帧）。
- 客户端 `lib/client.js`：
  - 视频 effect 里同时开 `controlRef` WS（`/remote/control?serial=`），断开 1s 重连（online 时）；
    `sendTouch`/`sendControl` 优先控制通道，旧服务端没有该连接时回落视频 WS。
  - move 16ms 合并（只发最后一次坐标）；down/up 前先 flush，保证顺序。
  - 首点不再被吞：未接管相机时单击=触摸注入；350ms 内双击才接管相机；接管后左键仍走 bridge 鼠标语义。
- 测试：`test/plugin.test.js` 增 `/remote/control` 升级注册断言 + 从控制通道注入 down/up 的端到端断言。

## 验证

- `node --check lib/index.js lib/client.js` OK；`node --test "test/*.test.js"` 42/42 PASS。
- 真机延迟对比：重启 DSH 后做（待确认），触控注入本身仍走 scrcpy control socket，多一条 WS 只省队头阻塞。

## 坑

- 控制 WS 不加入 streamWss、也不能 `hub.removeClient`，否则会误删视频客户端引用。
- 控制 WS 的 `conn` 在 onMessage 里使用时必须已赋值；升级是同步返回的，OK。

## 追加：控制延迟根因（2026-11-24 20:0x）
- 实测：桥单条往返 ~24ms；设备端 20 条连发 41ms（设备不慢）。
- 根因：bridge requestOnClient 串行化 + 客户端 16ms(60Hz) 发 input.pointer → 服务速率 41/s < 60/s，队列随拖动累积（拖越久越卡、松手还漂）。
- 修复：lib/coalesce.js createLatestSender，input.pointer/input.hover/camera.set_pose 只送最新一条（在飞时只覆盖 pending），不再排队；test/coalesce.test.js 覆盖。
- 未验证：真机拖动体感需重启后确认；视频链路延迟仍未量（下一步 max_fps/meta）。
