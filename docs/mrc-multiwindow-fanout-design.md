# MRC 多窗口共享投屏 · 设计文档

> 主题：宿主汇聚设备端 MRC WebRTC 流，按设备单上游、本地 WS 扇出给所有面板窗口。
>
> 一句话：让 MRC 走「宿主一份上游 + 本地 WS 分发」的模型，多个面板窗口共享 1 路 WiFi，消除 viewer 抢占与「黑一下恢复」。

## 1. 背景与目标

### 1.1 问题

- MRC 设备端只允许 **1 个 viewer**（`maxViewers=1`，`MrcViewerHttpServer` 单 `activeViewerId`），第二个 viewer 会 takeover 第一个：
  - 面板表现为「黑一下又恢复」；
  - 多窗口各自向设备拉流会造成设备侧编码/网络 ×N。
- 设备端是 WebRTC（RTP/SRTP），不是 scrcpy 那种裸 H.264 TCP，不能直接复用 scrcpy hub 的输入协议。
- 多宿主（DSH / OpenCode / 独立 Web）各自建上游会互相 takeover，需要跨进程统一仲裁。

### 1.2 目标

1. 同一台机器上 N 个面板窗口共享同一路 MRC 画面，**WiFi 带宽保持 1×**。
2. 宿主（或本机唯一 MRC 服务）是设备眼中唯一的 viewer，不再出现 viewer 抢占/黑闪。
3. 复用现有解码管线（`ScreenView` + `WebCodecs`）：config + 关键帧/增量帧二进制，与 scrcpy 一致。
4. 多窗口与跨宿主按可见性/焦点仲裁：只向 active 窗口发帧，其他窗口 standby 不断连；隐藏窗口进入后台宽限。
5. 策略统一：以设备端 `/status.effectiveStrategyId` 为唯一权威，多窗口自动同步。

### 1.3 非目标

- 跨机器共享：两台电脑连同一台设备仍由设备侧单 viewer 互斥，本机租约不覆盖。
- 音频：MRC 音频走 `/audio` PCM 旁路，本方案不涉及。
- 修改设备端 mrc-server：保持设备端单 viewer 语义与现有接口。

## 2. 方案选型

| 方案 | 做法 | WiFi 带宽 | 改动 | 结论 |
|---|---|---|---|---|
| **A. 宿主汇聚** | 宿主作为唯一 viewer，收 RTP → Annex-B → 本地 WS 扇出 | 1× | 插件新增 `src/mrc/`，设备端不改 | **采用** |
| B. 设备多 peer | mrc-server 支持多 viewer/多 peerConnection | N× | 设备端大改 + 编码 CPU×N | 不做 |
| C. 回退 scrcpy 单路 | 放弃 MRC 画面，走 scrcpy H.264 | 1× | 0 | 仅作兜底 |

选 A 的理由：设备端零改动、带宽 1×、复用已有解码/自愈/可见性策略；代价是插件侧需要纯 JS WebRTC 依赖（`werift`）与 RTP 解包代码。

## 3. 总体架构

```text
┌────────────┐  WebRTC(SRTP) 1 路   ┌──────────────────────────────┐
│ MRC Server │ ───────────────────▶ │ 本机 MRC 独立服务（Node）      │
│ (设备端)    │   H.264 RTP          │  standalone/mrc-service.js    │
│ 唯一 viewer │                      │   └ MrcHub（按 serial 单实例）  │
└────────────┘                      │       ├ upstream.js           │
                                    │       ├ rtp-h264.js           │
                                    │       └ DeviceLease 仲裁      │
                                    │              │ /remote/mrc/stream
                                    │              ├──────┬──────────┐
                                    │              ▼      ▼          ▼
                                    │         DSH 面板  OpenCode 面板  Web 面板
                                    │         (WebCodecs / Worker + OffscreenCanvas)
                                    └──────────────────────────────┘
```

- 设备侧契约：`GET /status`、`POST /offer`、`GET /events`（SSE）、`GET /audio`；本机是设备唯一的 viewer。
- 独立服务进程持有唯一 `MrcHub` 与每设备一路 WebRTC 上游；各宿主面板的 `/remote/mrc/stream` 经宿主透明代理接入。服务监听后把 `{ url, port, pid, startedAt, token }` 原子写入 `<配置目录>/mrc-service.json`（默认端口 45739），宿主按需 detached 拉起并做健康检查；服务不可用时 fail-open 回退进程内 `MrcHub`（`ROKID_REMOTE_MRC_SERVICE=0` 可强制关闭独立服务）。
- 服务控制端点与 WS 使用 registry 内 0600 随机 token 鉴权；registry 与租约文件权限 0600，非回环绑定打印安全警告。
- 解码与渲染在客户端：宿主只转发 Annex-B access unit，不做转码。

## 4. 详细设计

### 4.1 上游：`src/mrc/upstream.js`

职责：建立并维持与 MRC 的 WebRTC 连接，产出 `{ unit, key, ts }` 帧事件。

契约要点：

- 使用 `werift` 的 `RTCPeerConnection`，`codecs: { video: [useH264()] }`，`addTransceiver('video', { direction: 'recvonly' })`。
- **必须 H.264-only**：offer 里若同时含 VP8/VP9，MRC answer 会给 `m=video 0`。
- 非 trickle：等 `iceGatheringState === 'complete'` 后再把 SDP POST 给 `/offer`。
- `/offer` 请求体：`{ sdp, viewerId, viewerLease: "", attemptId, reason: 'manual'|'page-load', expectedMediaGeneration }`。
  - `viewerLease` 必须是**空串**（传 `null` 会被序列化成字符串 `"null"` → 409 `viewer-superseded`）。
  - `reason` 需为 `page-load`/`manual` 才允许 takeover。
  - `expectedMediaGeneration` 从最近一次 `/status.mediaGeneration` 取；首次为 0。
- 收 answer 后 `setRemoteDescription`；`onTrack` 订阅 RTP。
- 健康检查：连接态 `connected` 后若 **3s 无 RTP** → 重建上游（覆盖 MRC 重启/策略切换/看门狗）。
- 重连：断线立即重试一次，之后从 0.8s 起指数退避，封顶 15s；建连成功即发 PLI 要 IDR，观看中每 5s PLI 保活（`ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS=0` 关闭）。
- 生命周期：按设备 canonical key（网络设备 `ip:<ip>`，USB/本地 `sn:<serial>`）单实例；上游 start/stop 有中止守卫，stop 中止半成品 PeerConnection，不留僵尸 viewer；策略（rgb/gray）变化先 stop 旧上游再重建。

### 4.2 RTP → Annex-B：`src/mrc/rtp-h264.js`

- NAL 拆分：`FU-A`（S/E 位重组）、`STAP-A`（拆多个 NAL）、single NAL（type 1/5/7/8）。
- AU 边界：按 RTP 时间戳变化 + NAL 类型（VCL 1/5 后遇新 VCL/SEI 起始）切帧；输出单个 AU 的 Annex-B `Buffer`。
- 参数集：缓存上游收到的 SPS(7)/PPS(8)；每个关键帧（IDR=5）前补 SPS+PPS（与 scrcpy hub 的 `needsParams` 语义一致）。
- `key = 含 NAL type 5`；`ts` 透传 RTP timestamp（供 HUD/延迟统计）。

### 4.3 本地分发：`/remote/mrc/stream` + `MrcHub`

- 路由：`GET /remote/mrc/stream?serial=<serial>&session=<sessionKey>`（宿主负责鉴权与会话解析；代理到独立服务时透传 `app / participant / clientId` 与 presence/refresh/close reason）。
- 连接后先发 config：
  ```json
  {"type":"config","codec":"avc1.…","width":1920,"height":1200,"cropped":true,"deviceWidth":3840,"deviceHeight":1200}
  ```
  `codec` 由 SPS 推导（复用 `src/scrcpy/h264.js` 的 `codecStringFromSps`）。
- 帧二进制格式与 scrcpy 一致：`frame[0] = key ? 1 : 0`，其后是 Annex-B AU。
- 新客户端补参：`needsParams` 的客户端在首个关键帧前拼 `[1] + SPS + PPS + 单元`。
- 文本控制消息：
  - 客户端 → 服务：`{type:'presence', visible, focused, since, interactAt}`、`{type:'refresh'}`（RTCP PLI 请求新 IDR）。
  - 服务 → 客户端：`{type:'config', ...}`、`{type:'state', state:'active'|'standby'}`、`{type:'end', reason}`、`{type:'error', ...}`。
- 上行刷新/下行分发使用 `src/ws.js` 的 `upgradeToWebSocket(req, socket, head, handlers)`。

### 4.4 多窗口 active 仲裁与租约

- 同一设备由 `DeviceLease`（`src/lease.js`，目录 `<配置目录>/mrc-leases/`，TTL 默认 5000ms，env `ROKID_REMOTE_LEASE_TTL_MS`，旧名 `ROKID_REMOTE_MRC_LEASE_TTL_MS` 兼容；scrcpy 使用独立 `scrcpy-leases/`）维护抢占式单例：
  - 租约字段：`owner / app / pid / clientId / TTL`，owner 心跳续租；文件操作带目录锁防跨进程 TOCTOU。
- 仲裁规则：
  - 可见且 focused 的页面请求流 → 立即 claim 覆盖租约抢流；
  - 可见窗口失焦 **不断开、不主动让出**，租约保留；
  - 多个 focused 页面按最近交互 `interactAt`（同窗口多面板）或宿主归属（跨宿主由 `ROKID_REMOTE_APP` 标识）比较；
  - 都没有焦点时按挂载先后 `since` 先来后到选择 active；
  - 只有 active 收帧；其余可见窗口保持 WS 收 `state:standby`，切回时补 config + 等关键帧/PLI 接管，不重建上游；
  - 外部租约占位时本地 Hub 停上游、全部本地窗口 standby；租约释放/过期后自动接手；
  - active 切换强制 PLI 不受 1s 节流；新 active 拿到本代 IDR 前丢弃 delta（`awaitKey`）；上游重建清空旧 config/关键帧缓存。
- 生命周期与宽限：
  - 最后一窗以非隐藏原因离开：90s 宽限期（`ROKID_REMOTE_MRC_GRACE_MS`）内复用上游，超时才关闭；
  - 窗口隐藏且保持 WS（客户端只上报 `presence.visible=false`）：进入后台宽限默认 **5 分钟**（`ROKID_REMOTE_MRC_BG_GRACE_MS`，0 = 立即释放）；期间保留 active 连接、租约续租与上游，不降级 standby、不拆画布/解码器；被外部 focused 窗口/宿主 claim 时立即让出；重新可见直接复用；
  - WS 以 `reason=hidden` 关闭：`unsubscribe` 释放租约，仅上游进入后台宽限 5 分钟，期间新订阅可直接复用；外部 focused 抢占即让出；
  - 宽限期到期且无可见客户端才释放上游并回 idle（保持 WS 的隐藏路径同步释放租约）；
  - 明确断开（`stop` / `released` / 卸载）释放租约，由下一可见页面接手（上游仍可处于后台宽限）。
- 客户端解码队列超 8 帧先丢 delta 并请求新 IDR；Worker/OffscreenCanvas 不可用时回退主线程解码；standby 覆盖层常驻，不卸载画布。

### 4.5 面板侧：`lib/client.js`

- MRC 源走 `ScreenView`，WS 指向 `/remote/mrc/stream`，复用 `onText(config)` 与 `onBinary` 解码/丢帧/HUD 逻辑；优先放到 Web Worker + OffscreenCanvas（WS 收帧 → `VideoDecoder` → `drawImage`），主线程只收 stats 角标。
- 会话与设备来源：Rokid（支持 MRC）设备默认来源为 `mrc:gray`，普通设备默认 `scrcpy`；显式来源按会话 + 设备 serial 缓存，服务端 `device.displayId` 为 scrcpy 选中值权威。
- 可见性/焦点：所有可见 MRC 页面保持 WS 并上报 presence；失焦只上报 presence、不重连、不断流；隐藏只上报 `presence.visible=false`，不关 WS、不卸载画布/解码器；恢复可见若 WS 已断（如宽限期到期）立即重连。
- 重置与起流：`POST /remote/mrc/start {strategy, manual}` 幂等并按设备串行化，不停止同设备 scrcpy；`manual:false`（轮询/自动起流）在用户已停止（`userStopped` 闩锁）时返回 `{ok:false, stopped:true}`，只有显式「开始投屏」（`manual:true`）恢复；`POST /remote/mrc/stop {serial, latch}` 广播停流、拆本地 hub 上游并按 `latch!==false` 落闩锁。
- 策略同步：轮询设备 `/status`，`effectiveStrategyId`（`ost-rgb`/`ost-gray`）与本地选择不一致时切换并持久化来源，提示「已同步」。
- 回退：内嵌播放页 `http://<设备IP>:18080/video` 经同源反代 `GET /remote/mrc/viewer` 加载，仅在 localStorage `rokid-remote:mrc-local` 设为 `0`（禁用本地流）时使用；WS 断线只提示并 300ms 重连，不自动回退 iframe，避免两个 viewer 互踢。

### 4.6 本地网络权限自愈

- 独立服务检测到 Node `fetch` `EHOSTUNREACH` 但系统 `curl` 可达时退出，让其它健康宿主重新拉起；宿主失败但 `curl` 可达时不再 spawn 坏服务，并把 `/remote/mrc` 状态委托给 `/__rokid-mrc/device-status`。
- 全部进程失效时 `/remote/mrc` 返回 `local-network-permission` + `repairAvailable`，面板显示「一键修复连接」调用 `POST /remote/repair/local-network` 重启宿主/后台服务。

## 5. 数据流（时序）

1. 面板选 MRC（Rokid 默认 `MRC·Gray`）→ 若设备未推流则 `POST /remote/mrc/start` → `adb shell am broadcast com.rokid.mrc.server.CAST_CONTROL --ez start true --es strategy ost-rgb|ost-gray`。
2. 面板连 `GET /remote/mrc/stream` → 宿主代理到独立 MRC 服务 → hub `ensure`：读取 `/status` → `/offer`（H.264-only）→ answer → RTP。
3. 上游解包出 AU → hub 按 active/standby 广播（首帧前补 SPS/PPS）。
4. 客户端 `onText(config)` 建/换解码器 → 在 Worker（或主线程）`onBinary` 解码 → canvas。
5. 窗口隐藏 → 只上报 presence；5 分钟后台宽限内回来 → 直接续帧；超时且无可见客户端 → hub 停上游，MRC 回 idle。

## 6. 接口约定

| 接口 | 方法 | 说明 |
|---|---|---|
| `/remote/mrc` | GET | 代理设备 `/status`，返回 `{ok, status, viewerUrl, supported, userStopped, ...}` |
| `/remote/mrc/start` | POST | 幂等起流（`strategy=rgb\|gray`、`manual`、`serial`） |
| `/remote/mrc/stop` | POST | 广播停流 + 拆本地 hub 上游（`latch!==false` 落用户停止闩锁） |
| `/remote/mrc/stream` | WS | 本地分发：config/state 文本 + 二进制帧；presence/refresh 上行 |
| `/remote/mrc/viewer`、`/viewer/status`、`/viewer/offer` | GET/POST | 内嵌播放页回退/调试代理（仅 `mrc-local=0` 使用） |
| `/remote/refresh` | POST | 设备在线检查 + scrcpy 静默重启 + MRC 请求新关键帧（PLI） |
| `/remote/repair/local-network` | POST | 修复 macOS 本地网络权限失效 |

MRC 设备侧契约（不改）：`GET /status`、`POST /offer`、`GET /events`、`GET /audio`。

## 7. 行为约束

1. **多窗口**：两个面板同时选 MRC，都出画面；设备 `/status.viewers` 等效为 1（本机唯一 viewer）。
2. **带宽**：宿主侧 MRC 连接流量 ≈ 单窗口，不随窗口数增加。
3. **延迟**：相对 iframe 方案只增加 RTP 解包（~2ms）+ 本地 WS（<1ms）+ 硬件解码。
4. **切换**：Rgb↔Gray 切换后自动恢复出画面；切回 scrcpy 不残留 MRC 上游；MRC 与 scrcpy 可同设备并行。
5. **断流恢复**：设备 MRC 重启后自动重连并恢复；观看中周期性 PLI 兜底花屏。
6. **隐藏与宽限**：窗口隐藏保留 active/租约与上游至后台宽限到期；focused 抢占立即让出；到期无可见客户端才回 idle。
7. **跨宿主**：本机多宿主共享同一独立服务与租约，聚焦抢占、其它窗口 standby 不断连。

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| `werift` 纯 JS 依赖 | profile 需安装依赖；体积/兼容 | 锁定 `werift@0.29.3`；服务不可用 fail-open 回退进程内 Hub |
| RTP 解包（FU-A/STAP-A/边界）错误 | 花屏/卡帧 | 单测用真实抓包/构造流回放；关键帧校验 SPS/PPS |
| MRC 30fps / 9Mbps 编码固定 | 上限低于 scrcpy 60fps | 接受设备端参数；后续评估 MRC 参数 |
| 单 viewer 语义 | 用户内嵌 iframe 会触发 takeover | 面板默认本地流；仅显式关闭本地流时使用 iframe |
| 上游重连导致黑屏 | 切策略/设备重启 | 宽限 + 快速重连 + 保留最后一帧/画布 |
| 跨进程竞态 | 双 viewer / 互踢 | 独立服务 + token 鉴权 + 抢占式租约 + 目录锁 |
| 本地网络权限失效 | 所有客户端 `fetch failed` | 服务 failover + 状态委托 + 面板一键修复 |

## 9. 关键代码位置

- 上游/解包/中枢：`src/mrc/upstream.js`、`src/mrc/rtp-h264.js`、`src/mrc/hub.js`
- 独立服务与宿主代理：`src/mrc/service.js`、`src/mrc/service-client.js`、`standalone/mrc-service.js`
- 租约：`src/lease.js`；本地网络探活：`src/mrc/local-network.js`
- 路由与启动串行化：`lib/index.js`（`/remote/mrc*`）
- 客户端：`lib/client.js`（来源默认/Worker/OffscreenCanvas/presence/策略同步）
- 单测：`test/mrc-rtp-h264.test.js`、`test/mrc-hub.test.js`、`test/mrc-viewer.test.js`、`test/mrc-service.test.js`、`test/mrc-upstream.test.js`、`test/lease.test.js`、`test/local-network.test.js`
