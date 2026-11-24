# Rokid Remote 交互延迟优化方案

> 2026-11-25 · 基于 2026-11-24 夜对插件 / 服务端 / UXR Test Bridge / MRC 的代码核查
> 结论先行：**感知延迟 ≈ 视频回环延迟，不是控制命令延迟**。控制链路其实已经很快（设备端有 latest-wins），
> 真正拖后腿的是「面板看到画面」这一段 + 「没有本地即时反馈」。按 ROI 排序动手，预计感知延迟可从 ~110ms 降到 ~50ms。

## 0. 传输改造（这次的核心，不只是调参）

目标：**无线段全 UDP**，TCP/WS 只留在 localhost 回环（回环无丢包、无队头阻塞，不产生延迟）。

### 0.1 三条候选

| 方案 | 无线段 | 延迟预估（glass-to-glass） | 改动量 | 风险 |
|---|---|---|---|---|
| **A 自研 UDP 裸流** | H264 分片 over UDP | **20–45ms** | 中（native 分片 + 主机 relay） | 丢包→花屏/IDR 风暴，需帧级丢弃 + 关键帧 FEC |
| B WebRTC 调优 | 已是 UDP/SRTP | 40–60ms | 小（参数） | 浏览器 jitter buffer / pacer 不完全可控 |
| C WebTransport | QUIC datagram | 25–50ms | 中（自签证书 + 服务端） | 浏览器 API 覆盖、证书配置 |

**选 A 为主，B 作为今天就能用的过渡，C 留作备选。**

### 0.2 关键更正（昨天判断有误）

surface 输入只影响**输入侧**；编码器的 **H264 输出 buffer 仍可拿到**（scrcpy 就是 surface 输入 + native 读输出）。所以「MRC/自有编码器输出 H264 旁路到 UDP」是可行的——之前说「surface 模式拿不到裸流，路线 A 不成立」是错的，特此更正。

### 0.3 架构

```
设备：VirtualDisplay/MediaProjection → MediaCodec(surface 输入, KEY_LATENCY=1, no B, CBR)
      → H264 输出 buffer → UDP 分片（frame_id, frag_idx, marker）→ 192.168.3.x:47655
主机：UDP relay（node）→ 只保留最新完整帧 → WS(loopback) → 浏览器 WebCodecs 解码 → canvas
控制：浏览器 → WS(loopback) → relay → UDP（小包、带 seq、双发）→ 设备 bridge → latest-wins
```

- 分片头：`magic|flags|frame_id|frag_idx|frag_cnt|len`；SPS/PPS 随 IDR 前置；关键帧可按 2x 重发。
- 接收端策略：**只解最新完整帧**；不完整帧直接丢，连续丢则通过控制通道请求 IDR（`request-sync`）。
- 编码参数：`KEY_LATENCY=1`、`KEY_OPERATING_RATE=60`、`KEY_MAX_B_FRAMES=0`、CBR、`i-frame-interval=1`（或按需 IDR）；1080p60 起步，必要时 720p60。
- 控制包：≤120B，双发（同一 seq 两份，接收端去重），UDP 丢一个不影响下一帧；不需要 ACK 才能继续。

### 0.4 前提与实测

- 主机 `192.168.3.208`、设备 `192.168.3.102` 同网段 → UDP 直连可行（2026-11-24 夜设备不在线，明天上线先跑 spike）。
- spike 内容：设备端 300 行 native/Java 把 H264 输出打到 UDP，主机 relay + 浏览器解码，跑通即量 glass-to-glass；一天内见结果。

## 1. 先拆成两个数，别再混着谈

| 指标 | 定义 | 现状估算 |
|---|---|---|
| **C 控制生效** | 面板指针事件 → 设备端射线更新（可被渲染） | 8ms(JS 合并) + ~1ms(WS) + 5–20ms(adb forward/WiFi) + ~1ms(bridge) + ≤16.7ms(Update) ≈ **30–45ms** |
| **V 视觉回环** | 设备渲染一帧 → 面板像素更新 | 0–16.7ms(采集) + 10–30ms(编码) + 10–40ms(传输) + 5–15ms(解码) + 5–16ms(呈现) ≈ **30–120ms** |
| **用户感知** | 手一动 → 看到结果 | ≈ V + 设备应用帧（16.7ms）→ **~50–140ms** |

所以：**只优化 C 收益有限，必须同时压 V，并让"看到"不再依赖 V**。

## 2. 今晚核实到的代码事实（决定了方案边界）

1. 设备端已有 latest-wins：`RokidRemoteService.cs:199-216` 高频工具走 `Interlocked.Exchange(ref fastRaw, raw)`，只保留最新值；主线程 `Update()`（`:137-168`）先 `ApplyFast` 再 drain 队列 → **命令不排队，最迟 1 帧后生效**。
2. Bridge 只绑回环：`RokidRemoteWebSocketServer.cs:14/39` `IPAddress.Loopback` → 控制必经 `adb forward`（WiFi adb 的抖动全进来了）。
3. 客户端已有合并：`lib/client.js:620-720` pointer/move 8ms 合并、`camera.set_pose` 60Hz 节流。
4. **MRC 模式下控制是断的**：`lib/client.js:1085-1090` 用全幅 `<iframe>` 嵌 MRC viewer，没有 `pointer-events:none`，也没有覆盖层；指针事件被 viewer 吃掉，面板的 onPointerMove 只挂在 canvas/img 上 → 切到 MRC 后交互不经过我们的链路。
5. 没有本地光标：`cursor` 仅在 CSS 上（`camRef.attached ? 'none' : 'crosshair'`），指针反馈完全依赖视频回环。

## 3. 方案：六步，按 ROI 排

### P0 仪表（0.5–1 天，必做）
不先测就是瞎改。三个打点：
- **C**：面板发 `input.pointer` 时带 `t0`；设备端 `ApplyFast` 后回 `{ok, t1}`（bridge 已有回包通道）；面板算 `C = now - t0`（含网络，正是用户实际等待）。
- **V**：视频帧打时间戳。scrcpy 路：把 `send_frame_meta` 的 `pts` 透传到面板，`requestVideoFrameCallback` 回调里算 `V`；MRC 路：WebRTC `getStats()` 的 `framesDecoded/jitterBufferDelay` + 帧 `captureTime`。
- **HUD**：面板右下角固定显示 `C / V / fps / 丢帧`，可开关（`localStorage`）。

### P1 MRC 低延迟参数（0.5 天，V −20~40ms）
- `RTCRtpReceiver.jitterBufferTarget = 0`（浏览器支持时）
- `playoutDelayHint = 0`（Chrome），关音画同步（`synchronizationSources` 忽略）
- `video.contentHint = 'motion'`
- ICE 只走 host candidate（面板与设备同机/同网，无需 STUN/TURN）
- 编码侧：`baseline` profile、`bitrate-mode=CBR`、`i-frame-interval=1`、无 B 帧；必要时 `1280×720@60`（编码时间 ∝ 像素）

### P2 本地即时反馈（0.5–1 天，感知延迟直接砍到 C 级）★ 最优性价比
- 在视频容器上叠一层 `pointer-events:none` 的 canvas，**本地**画光标（十字/圆点）+ 点击涟漪 + 拖动浅轨迹，指针事件由容器统一捕获后转发。
- 设备端光标可隐藏（或保留，两个光标位置差就是 V 的可视化）。
- 效果：手一动立刻有反馈，眼睛不用等视频；V 再高也只是"背景画面慢"，不是"操作慢"。
- 顺带修复 MRC iframe 抢事件：iframe 加 `pointer-events:none`，事件由外层容器接管。

### P3 设备端 late-latch（0.5 天，C −8~17ms）
- `ApplyFast` 从 `Update()` 移到 `Application.onBeforeRender`（或 `Camera.onPreCull` 注册一次），保证「本帧渲染前」生效。
- 前提：Mouse 模块状态在 `onBeforeRender` 时已就绪（`MaintainMouseModule` 的 0.5s 抢回逻辑不受影响）。
- 收益：省掉「命令在 Update 应用、渲染已过点」的那 0–16.7ms。

### P4 去掉 adb forward（1 天，C −5~20ms + 去抖动）
- `RokidRemoteWebSocketServer` 增加可选 LAN 监听（默认仍只回环）：`ROKID_REMOTE_BIND=lan` 时 bind `0.0.0.0`，带一次性 token（面板生成、随 adb 下发）与来源 IP 白名单；仅 test mode 生效。
- 面板 `bridgeBaseUrl` 支持 `ws://<device-ip>:47654`，失败回落 adb forward。
- 风险：设备与主机同网才可用；token 需随会话轮换。

### P5 预测外推（1–2 天，可选，C −0~17ms）
- 面板 120Hz 采样、仍 8ms 合并；设备端按最近两次 pointer 的速度外推 1 帧再 `SetViewportPoint`，带阻尼与上限。
- 只在「移动中」外推，停止即对齐；可开关。风险=过冲抖动，需真机调参。

### P6 最小 PeerConnection 取代 iframe（2–3 天，承接 DEV-010 B1）
- 不接 viewer UI：`RTCPeerConnection` + `<video>`（或 `VideoFrame` 直出 canvas），`requestVideoFrameCallback` 驱动渲染。
- 同时解决 P2 的事件遮挡与 iframe 额外合成层，V 再省 5–15ms。

## 4. 验收判据

| 项 | 目标 | 方法 |
|---|---|---|
| C | ≤ 30ms（LAN 直连）/ ≤ 40ms（adb forward） | HUD 的 C 分位值（p50/p95，≥200 次拖动） |
| V | ≤ 60ms（MRC 720p60） | 240fps 手机拍「面板毫秒计时器 + 真机画面」；或设备端画已知相位方块、面板解码后测相位差 |
| 感知 | ≤ 80ms | 同上，取"手停到画面停"的帧数 |

## 5. 执行顺序与依赖

1. **今晚已做**：本方案 + DEV-011 立项（代码未改）。
2. 明天：P0 仪表（先拿基线数）→ P2 本地光标 + iframe 事件修复（立刻可感知）→ P1 MRC 参数。
3. 之后：P3 late-latch → P4 LAN 直连 → P6 最小 PeerConnection；P5 视体感决定。

## 6. 风险与前提

- **MRC 起流依赖 app**：18080 只在 app 起流后监听；面板需能提示/触发，不能假设常驻。
- **WiFi adb 抖动不可控**：P4 之前的 C 上下限会被网络吃掉，HUD 要看 p95 不是均值。
- **降分辨率影响观感**：720p 作为可配置项，默认保持原分辨率、先试参数。
- **不能在设备端加"补偿延迟"**：宁可本地先画，也不要在设备侧插帧伪造。
