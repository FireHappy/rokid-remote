# MRC 多窗口共享投屏 · 开发设计文档

> 状态：已实施（v1.3.0 落地本地解码，v1.4.x–v1.5.x 补齐策略同步 / 停止闩锁 / 重连提速）｜原始设计 2026-12-09｜同步 2026-12-17｜Owner：lead｜关联：DEV-013（实施）、DOCS-001（本文档）
>
> 一句话：让 MRC 也走「宿主一份上游 + 本地 WS 分发」的模型，多个面板窗口共享 1 路 WiFi，彻底去掉 viewer 抢占与「黑一下恢复」。
>
> 实现与原始设计稿的差异见 [§11 实施结果](#11-实施结果2026-12-17-同步)，以代码为准。

## 1. 背景与目标

### 1.1 现状

- 面板的 MRC 源目前用 `iframe` 嵌 `http://<device>:18080/video`，每个窗口各自建立一条 WebRTC 会话。
- MRC 设备端只允许 **1 个 viewer**（`maxViewers=1`，`MrcViewerHttpServer` 里单 `activeViewerId`），第二个 viewer 会 takeover 第一个：
  - 面板侧表现为「黑一下又恢复」；实测日志见 §9.2。
  - 多窗口时每个窗口仍各自向设备拉流 → 设备侧编码/网络 ×N（若放开 maxViewers）。
- 设备端是 WebRTC（RTP/SRTP），不是 scrcpy 那种裸 H.264 TCP，无法直接复用 scrcpy 的 hub。

### 1.2 目标

1. 同一台机器上 N 个面板窗口共享同一路 MRC 画面，**WiFi 带宽保持 1×**。
2. 不再出现 viewer 抢占/黑闪：宿主是设备眼中唯一的 viewer。
3. 复用现有解码管线（`ScreenView` + `WebCodecs`）：config + 关键帧/增量帧二进制，与 scrcpy 完全一致。
4. 策略统一：**按可见性停**（隐藏/折叠/滚出视口才停），与 scrcpy 一致。

### 1.3 非目标

- 跨机器共享：两台机器仍需设备侧租约/单 viewer 互斥（另议）。
- 音频（MRC 音频走 `/audio` PCM 旁路，本方案不涉及）。
- 修改 mrc-server：本方案不改设备端，保持单 viewer 语义。

## 2. 方案对比

| 方案 | 做法 | WiFi 带宽 | 改动 | 结论 |
|---|---|---|---|---|
| **A. 宿主汇聚（本方案）** | 宿主扮演唯一 viewer，收 RTP → Annex-B → 本地 WS 扇出 | 1× | 插件新增 `src/mrc/`，mrc-server 不改 | **推荐** |
| B. 设备多 peer | mrc-server 支持多 viewer/多 peerConnection | N× | 设备端大改 + 编码 CPU×N | 不做 |
| C. 回退 scrcpy 单路 | 放弃 MRC 画面，走 scrcpy H.264 | 1× | 0 | 仅作兜底 |

选 A 的理由：mrc-server 零改动、带宽 1×、复用已有解码/自愈/可见性策略；代价是插件侧多一个纯 JS WebRTC 依赖与 RTP 解包代码。

## 3. 总体架构

```text
┌────────────┐  WebRTC(SRTP) 1 路   ┌──────────────────────────────┐
│ MRC Server │ ───────────────────▶ │ 宿主插件（Node）               │
│ (设备端)    │   H.264 RTP          │  src/mrc/upstream.js           │
│ 唯一 viewer │                      │   ├ RTP 解包 → Annex-B AU 切帧  │
└────────────┘                      │   └ MrcHub（按 serial 单实例）  │
                                    │        │ /remote/mrc/stream     │
                                    │        ├──────────┬───────────┐  │
                                    │        ▼          ▼           ▼  │
                                    │  面板窗口A     面板窗口B     面板窗口C
                                    │  (WebCodecs 解码，同 scrcpy)      │
                                    └──────────────────────────────┘
```

- 设备侧：`GET /status`、`POST /offer`、`GET /events`（SSE）契约不变；宿主是设备唯一的 viewer。
- 宿主侧：一个 `MrcSession`/设备，N 个本地面板客户端；解码与渲染在浏览器，宿主只做转发。

## 4. 详细设计

### 4.1 上游：`src/mrc/upstream.js`

职责：建立并维持与 MRC 的 WebRTC 连接，产出 `{ unit, key, ts }` 帧事件。

契约要点（均由 spike 验证，见 §9.1）：

- 使用 `werift` 的 `RTCPeerConnection`，`codecs: { video: [useH264()] }`，`addTransceiver('video', { direction: 'recvonly' })`。
- **必须 H.264-only**：offer 里若同时含 VP8/VP9，MRC answer 会给 `m=video 0`。
- 非 trickle：等 `iceGatheringState === 'complete'` 后再把 SDP POST 给 `/offer`。
- `/offer` 请求体：`{ sdp, viewerId, viewerLease: "", attemptId, reason: 'manual'|'page-load', expectedMediaGeneration }`。
  - `viewerLease` 必须是**空串**（传 `null` 会被序列化成字符串 `"null"` → 409 `viewer-superseded`）。
  - `reason` 需为 `page-load`/`manual` 才允许 takeover。
  - `expectedMediaGeneration` 从最近一次 `/status.mediaGeneration` 取；首次为 0。
- 收 answer 后 `setRemoteDescription`；`onTrack` 订阅 RTP。
- 健康检查：连接态 `connected` 后，若 **3s 无 RTP** → 重建上游（MRC 重启/策略切换/看门狗）。
- 生命周期：
  - 按 serial 单实例（`MrcHub._entry(serial).upstream`）；
  - 首个客户端订阅时启动，最后一个客户端离开后 **宽限期 90s** 再关闭（带宽不增，切窗口秒回）；
  - 策略（rgb/gray）变化 → `stop` 旧上游 → 重建（设备端会重建 `mediaGeneration`）。

### 4.2 RTP → Annex-B（`src/mrc/rtp-h264.js`）

- NAL 拆分：`FU-A`（S/E 位重组）、`STAP-A`（拆多个 NAL）、single NAL（type 1/5/7/8）。
- AU 边界：按 RTP 时间戳变化 + NAL 类型（VCL 1/5 后遇新 VCL/SEI 起始）切帧；输出单个 AU 的 Annex-B `Buffer`。
- 参数集：缓存上游收到的 SPS(7)/PPS(8)；每个关键帧（IDR=5）前补 SPS+PPS（与 scrcpy hub 的 `needsParams` 语义一致）。
- `key = 含 NAL type 5`；`ts` 透传 RTP timestamp（供 HUD/延迟统计）。

### 4.3 本地分发：`/remote/mrc/stream` + `MrcHub`

- 路由：`GET /remote/mrc/stream?serial=<serial>&strategy=rgb|gray`（`lib/index.js` 新增，参照 `/remote/stream` 的 `fence`+`resolveSerial`+`upgradeToWebSocket` 写法）。
- 连接后先发 config（参照 `src/scrcpy/hub.js:275` 的 payload）：
  ```json
  {"type":"config","codec":"avc1.…","width":1920,"height":1200,"cropped":true,"deviceWidth":3840,"deviceHeight":1200}
  ```
  `codec` 由 SPS 推导（`src/scrcpy/h264.js` 的 `codecStringFromSps` 可复用/改造）。
- 帧二进制格式与 scrcpy 完全一致：`frame[0] = key ? 1 : 0`，其后是 Annex-B AU（`src/scrcpy/hub.js:157-164`）。
- 新客户端补参：`needsParams` 的客户端在首个关键帧前拼 `[1] + SPS + PPS + 单元`（复用 hub 逻辑）。
- 复用 `src/ws.js:88` 的 `upgradeToWebSocket(req, socket, head, handlers)`。

### 4.4 会话与生命周期（`src/mrc/hub.js`）

- 结构对齐 `ScrcpyHub`：`entries: Map<serial, {upstream, clients:Set, pending, idleTimer, frames}>`。
- `ensure(serial, {strategy})` 串行化（沿用 per-entry promise，防并发重入）。
- 无客户端宽限期 90s；宽限期内切窗口不重建上游。
- `stop(serial)`：关闭上游、通知客户端 `{type:'end',reason:'stopped'}`。
- 与 `lib/index.js` 现有 MRC 路由的关系：
  - `GET /remote/mrc`、`POST /remote/mrc/start|stop` 保留（面板/调试仍可用）；
  - `/remote/mrc/stream` 连接时：若未 streaming → 调 `mrcBroadcast(start)` → 等 `/status` live → 建上游；
  - `/remote/mrc/viewer`、`/viewer/status`、`/viewer/offer` 为 1.4.6 的 adb 调试代理，保留。

### 4.5 面板侧（`lib/client.js`）

- MRC 源不再嵌 iframe，而是走 `ScreenView`，WS 指向 `/remote/mrc/stream`：
  - 复用现有 `onText(config)`（`lib/client.js:564-576`）与 `onBinary` 解码/丢帧/HUD 逻辑；
  - `screenNonce`/`mrcStrategy` 变化时重挂 WS。
- 可见性暂停：`visibilitychange` + `IntersectionObserver`（面板被折叠/滚出视口）→ 关 WS；回来重连（<0.2s，因上游有宽限期）。
- 回退：`ROKID_REMOTE_MRC_SOURCE=iframe` 或 WS 连续失败 2 次 → 回退 iframe，并记日志。

### 4.6 与现有 MRC 广播起流的关系

面板切到「MRC · Rgb」时：`POST /remote/mrc/start {strategy}`（已有）→ 设备 `connected` → 面板建 `/remote/mrc/stream` → 上游 `ensure` 复用已起的流。
若 `/status` 已是 streaming 且策略一致，则跳过 start。

## 5. 数据流（时序）

1. 面板选 MRC·Rgb → `POST /remote/mrc/start` → `am broadcast`（带 `-f 0x01000000`）→ MRC 起流。
2. 面板连 `GET /remote/mrc/stream` → hub `ensure`：`/offer`（H.264-only）→ answer → RTP。
3. 上游解包出 AU → hub 广播给全部客户端（首帧前补 SPS/PPS）。
4. 客户端 `onText(config)` 建/换解码器 → `onBinary` 解码 → canvas。
5. 窗口隐藏 → 关 WS；90s 内回来 → 直接收流（上游还在）；超时 → hub 停上游，MRC 回 idle。

## 6. 接口约定

| 接口 | 方法 | 说明 |
|---|---|---|
| `/remote/mrc` | GET | 现有：代理 `/status`，返回 `{ok,status,viewerUrl}` |
| `/remote/mrc/start` | POST | 现有：广播起流（`strategy=rgb\|gray`） |
| `/remote/mrc/stop` | POST | 现有：广播停流 |
| `/remote/mrc/stream` | WS | **新增**：本地分发（config 文本 + 二进制帧） |
| `/remote/mrc/viewer*` | GET/POST | 现有：调试代理（可保留） |

MRC 侧契约（不改）：`GET /status`、`POST /offer`、`GET /events`、`GET /audio`。

## 7. 验收标准

1. **双窗口**：两个面板同时选 MRC·Rgb，都出画面；设备 `/status.viewers` 等效为 1（宿主唯一 viewer）。
2. **带宽**：`/proc/net` 或 `ifstat` 观测宿主侧 MRC 连接流量 ≈ 单窗口（≈4.7Mbps），不随窗口数增加。
3. **延迟**：相对 iframe 方案增加 ≤ 20ms（RTP→WS→解码）。
4. **切换**：Rgb↔Gray 切换后 5s 内恢复出画面；切回 scrcpy 不残留 MRC 上游。
5. **断流恢复**：设备 MRC 重启后 5s 内自动重连并恢复。
6. **隐藏停**：窗口隐藏/折叠后 WS 关闭，90s 后上游停止，MRC 回 idle。
7. **回退**：WS 失败 2 次后自动回退 iframe 可出画面。

## 8. 里程碑

| 阶段 | 内容 | 估算 |
|---|---|---|
| Phase 1 | `src/mrc/upstream.js` + `rtp-h264.js`：稳定出帧、关键帧带 SPS/PPS | 0.5–1 天 |
| Phase 2 | `src/mrc/hub.js` + `/remote/mrc/stream` + 面板接入 | 1–1.5 天 |
| Phase 3 | 宽限期/可见性/回退/测试与双窗口真机验证 | 0.5–1 天 |

## 9. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| `werift` 为新增依赖（纯 JS） | profile 需 `pnpm install`；体积/兼容 | 锁定版本；失败回退 iframe |
| RTP 解包（FU-A/STAP-A/边界）实现错误 | 花屏/卡帧 | 单测用真实抓包回放；关键帧校验 SPS/PPS |
| MRC 30fps / 9Mbps 编码固定 | 上限低于 scrcpy 60fps | 先接受；后续评估 MRC 参数 |
| 单 viewer 语义 | 宿主成为唯一 viewer，用户 iframe 会触发 takeover | 面板同一时间只走一种源；切换前 stop 旧上游 |
| 上游重连导致黑屏 | 切策略/设备重启 | 宽限期 + 快速重连 + 保留最后一帧 |
| 设备 MRC 不支持灰度直出（1.4.5） | Gray 实际回落 Rgb | 文档标注；1.4.6+ 再评估 |

## 10. 附录：事实与证据

### 9.1 spike（2026-12-09）

- 脚本：`/tmp/mrc-sfu/upstream.mjs`（`werift@0.29.3`）。
- 8s 结果：4027 个 RTP 包、4.66MB（≈4.7Mbps）、237 帧、SPS/PPS/IDR 齐全；`pc.connectionState=connected`。
- 关键日志：`[track] codec video/H264`。

### 9.2 viewer 抢占日志（「黑一下恢复」根因）

```text
15:12:52.933 RokidMRC: Offer request: viewerId=e848c4d0-… attemptId=14 reason=page-load lease=none
15:12:52.933 RokidMRC: Viewer takeover: previous=b5ead1d9-… next=e848c4d0-…
15:12:52.933 RokidMRC: Released 1 stale viewer event stream(s)
```

### 9.3 代码位置

- 广播/帧格式：`src/scrcpy/hub.js:157-164`、`:275`
- WS 升级器：`src/ws.js:88`
- MRC 路由与 helper：`lib/index.js:153-200`、`:503`、`:524`、`:599`、`:633`、`:666`、`:691`
- 客户端 config/解码：`lib/client.js:564-576`
- 现有 MRC 设计记录：`agent-workflow/memory/history/rokid-remote-mrc-video_2026-12-09.md`

## 11. 实施结果（2026-12-17 同步）

- **已实施**：v1.3.0 起默认本地解码——宿主用 werift 作为设备侧唯一 WebRTC viewer，经 `/remote/mrc/stream` WS 把 Annex-B AU 扇出给所有面板窗口，WebCodecs 解码到 canvas。实现位于 `src/mrc/upstream.js`、`src/mrc/rtp-h264.js`、`src/mrc/hub.js`；单测 `test/mrc-rtp-h264.test.js`、`test/mrc-hub.test.js`、`test/mrc-viewer.test.js`。
- 与原始设计稿的差异（**以代码为准**）：
  - **不再自动回退 iframe**（1.4.1 起）：WS 失败只提示并 300ms 重连；内嵌播放页仅在 localStorage `rokid-remote:mrc-local=0` 时手动使用（§4.5 的 `ROKID_REMOTE_MRC_SOURCE=iframe` / 失败 2 次自动回退未落地；§7 验收 #7 被此策略取代）。
  - 可见性：隐藏窗口立即释放（WS 关闭 reason `hidden`）；v1.3.0 失焦仍占宽限，v1.4.0 起「可见（含失焦）持续刷新，仅隐藏释放」。
  - 重连/保活：上游断线立即重试一次，之后 0.8s 起指数退避（封顶 15s）；建连成功即发 PLI 要 IDR，观看中每 5s PLI 保活（`ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS=0` 关闭）；客户端解码队列超 8 帧先丢 delta 并请求新 IDR；客户端 WS 断线固定 300ms 重连（仅可见且聚焦窗口）。
  - 起流：`/remote/mrc/stream` 只带 `serial` 参数（无 `strategy`），只负责订阅；起流由面板轮询 `/remote/mrc` 后调 `/remote/mrc/start` 触发（幂等 + 同 serial 串行化 + 用户停止闩锁 `userStopped`，自动起流 `manual:false` 不拉起，只有点「开始投屏」`manual:true` 恢复）。
  - 多窗口策略：以设备端 `/status` 的 `effectiveStrategyId`（`ost-rgb`/`ost-gray`）为唯一权威，轮询发现不一致就切换并提示。
  - 新增 `POST /remote/refresh`：scrcpy 会话静默重启（客户端 WS 不断）、MRC 上游请求新关键帧（PLI）。
  - 旧 `/remote/mrc/viewer*` 路由保留为回退/调试路径。
- 真机验证（2026-12-09 起）：双窗口共享一路上游、切换策略/切回 scrcpy、停止闩锁、隐藏释放均已走通；`v1.5.2` 为本文档同步时的版本。
