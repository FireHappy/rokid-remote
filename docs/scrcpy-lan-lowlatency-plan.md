# scrcpy 局域网低延迟方案

> 2026-11-25 · 结论先行版 · 对应 DEV-011「交互延迟优化」

## 1. 结论

**推荐：局域网直连 TCP（已实现原型）+ 客户端呈现链路收尾，UDP 作为下一档备选。**

已实测：直连相比现在走 `adb forward` 的通路，帧到达抖动 p95 从 **196ms → 33ms**，p99 从 **280ms → 62ms**，p50 从 **31.5ms → 12.1ms**（同一设备、同一编码参数，相对值口径见 §3）。这是目前最大、最确定的一块收益，且不需要再改客户端画面链路。

下一步优先级：
1. **直连 TCP 转正**（配置开关 `scrcpyTransport=direct`，失败自动回退 adb）——代码已就绪，等一次 DSH 重启后面板实测；
2. **客户端呈现链路收尾**：收到帧 → 解码 → 绘制用 `requestAnimationFrame` 对齐 vsync，去掉 canvas 2D 的额外拷贝（16ms 级）；
3. **UDP 传输（自研 H264 分片 + 简单 ARQ/FEC）**：把重传抖动从内核 TCP 队列里拿掉，目标 p99 < 30ms；
4. 设备端编码参数再压一档（CBR、baseline、无 B 帧、`i-frame-interval` 已经是 1）。

MRC「virtual-only」合层是一条独立的备选路线（见 §6），优势是坐标语义干净、无相机合层；劣势是要改 SDK 并重编 app，且仍要过 WebRTC 的 jitter buffer。建议等直连 TCP + UDP 验证完再评估。

## 2. 延迟分解与现状

端到端链路：

```
app 渲染 → VirtualDisplay 合成 → MediaCodec 编码 → 传输(adb forward / 直连)
        → 浏览器 WebSocket 收包 → VideoDecoder 解码 → canvas 绘制 → 屏幕合成
```

已做的优化（都已提交并在跑）：

| 项 | 内容 | 收益 |
|---|---|---|
| 60fps | `max_fps=60`，帧间隔 33ms → 16.7ms | 拖动/移动类操作明显 |
| frame_meta | `send_frame_meta=true`，按包长切帧 | 去掉 AU 收口等下一帧的 +1 帧（~16–33ms） |
| 左眼裁剪 | `crop=1920:1200:0:0` | 像素减半，编码/传输/解码全线下降 |
| 周期 IDR | `video_codec_options=i-frame-interval=1` | 丢帧后 ~2s 内恢复，不再永久冻结 |
| 控制通道 | `/remote/control` 独立 WS + latest-wins 合并 | 指针 60Hz 不再排队堆积 |
| 指针合并 | move 8ms 合批 | 高频 move 降频，减少桥上排队 |

剩余可压缩项（按量级排序）：

1. **adb forward 的转发队列**（TCP over adbd 的代理 socket）：抖动 p95 约 200ms，是当前最大瓶颈；
2. **浏览器 canvas 绘制**：`drawImage` 到 2D canvas 再等 compositor，最坏多一帧（16ms）；
3. **编码器缓冲**：MediaCodec 默认有 1–2 帧的流水线深度；`max-fps` 与 CBR 可减少波动；
4. **WebSocket 消息拷贝**：大帧（~80KB）在 Node 侧拼接/编码有少量开销（µs 级，可忽略）。

## 3. 实测数据（2026-11-25 11:1x）

条件：Rokid Station3 / 192.168.3.102:5555、display 2（HDMI 眼镜屏）、crop 1920×1200、60fps、8Mbps、`i-frame-interval=1`、`send_frame_meta=true`、8 秒采样、同一台 Mac、同一 WiFi（5GHz）。

口径：以 `frame.pts`（设备 monotonic µs）为基准，用「到达时间 − pts」的最小值归零，得到**相对排队延迟**（不含设备编码前的固定流水线延迟与显示器延迟）。两台机器时钟不同，绝对值不可直接比较，但同一口径下两种传输的差异可信。

| 指标 | adb forward | 直连 TCP | 变化 |
|---|---|---|---|
| 帧率 | 56.8 fps | 56.6 fps | 持平 |
| 关键帧 | 8 | 8 | 持平 |
| 相对延迟 p50 | 31.5 ms | **12.1 ms** | −19.4 ms |
| 相对延迟 p95 | 196.1 ms | **33.1 ms** | −163 ms |
| 相对延迟 p99 | 279.8 ms | **62.0 ms** | −218 ms |
| 相对延迟 max | 312.9 ms | 78.7 ms | −234 ms |
| 帧间隔 p50 | 0.2 ms（成串到） | 16.6 ms（均匀） | 从「突发」变「匀速」 |
| 帧间隔 p95 | 62 ms | 36 ms | 更稳 |

结论：直连把「成串突发」变成了「16ms 匀速」，肉眼感受会差一个档。绝对端到端（眼镜看到 → 屏幕看到）仍需外部测量（高速相机拍计时器），本轮不做承诺，避免未复测就下结论。

## 4. 方案对比

### A. 继续 adb forward + 调参（不推荐作为主路径）
- 改动最小，但 adb 代理的排队抖动无法从根上解决；p95 仍在 150–200ms。
- 只适合做兜底：设备不在同一网段、或局域网直连被防火墙挡住时用。

### B. 局域网直连 TCP（已实现原型，推荐转正）
- 魔改 scrcpy server：新增 `tcp_host` / `tcp_port`，server 反向连回宿主的两个 TCP 连接（顺序：video → control）。
- 宿主侧 `ScrcpySession` 新增 `transport=direct`：本地 `net.Server` 监听临时端口，`adb shell` 起 server 后 accept 两条回连，读 dummy/设备名/宽高，后续协议与 adb 模式完全一致。
- 传输路径：设备 → (TCP) → 宿主 Node，跳过 adbd 的 localabstract 代理。
- 回退：直连失败自动 `transport=adb` 重试一次，面板不会黑屏。
- 待补：防火墙提示、端口白名单、局域网 IP 变化（每次会话重新探测宿主同网段 IPv4）。

### C. 自研 UDP 分片（下一档）
- H.264 access unit 切 NAL 包，每包带 seq/frameId/fragIdx；接收端按 frameId 重组，缺片先等 15ms，然后整帧丢弃（只要最新帧）。
- 不用内核 TCP 的重传队列，丢包由上层用 FEC/关键帧请求兜底（已经有周期性 IDR，恢复成本低）。
- 代价：需要自己处理乱序/丢包/MTU（约 1200B payload），实现量比 B 大 3–5 倍。
- 预期：p99 从 62ms 降到 20–30ms；但帧率稳定性依赖 WiFi 质量。

### D. MRC virtual-only 合层（备选旁路）
- MRC 服务端已经有 `virtual-only` 策略（`MrcCaptureConfig.STRATEGY_VIRTUAL_ONLY="virtual-only"`，`MrcConfigStore` 有 profile，`IMrcSessionManager.setCompositeStrategy` 暴露），SDK 有 `MrcService.SwitchCompositeStrategy` 和枚举，**只差生产者侧渲染实现**（`IsStrategyImplemented` 只放行 ost-*，`Pipeline/` 里没有 `VirtualOnlyCompositeStrategy`）。
- 补上后：MRC 只输出虚拟相机画面（不含物理相机合层），坐标语义就是虚拟相机 viewport，顺带解决「鼠标对不齐」的根；但视频仍走 MRC 的 WebRTC（H.264 + jitter buffer），不保证比直连 TCP 快。
- 成本：SDK ~150 行 + 重编 app（~20 分钟）+ 装包验证；适合作为「scrcpy 实在调不下去」的 Plan B。

## 5. 里程碑与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0（今天） | 直连 TCP 转正（配置开关 + 自动回退 + 文档） | 面板实际跑直连；`/remote/scrcpy` state 里能看 `transport` |
| P1 | 客户端呈现收尾：rAF 对齐 + 离屏/WebGL 绘制 + 去掉多余拷贝 | 面板内注入仪表：收包→画面时间 p95 < 25ms |
| P2 | 编码参数二次调优：CBR、baseline、无 B 帧、`max-fps=60` 固化 | 同场景 p95 不比 P0 差，码率波动 < ±15% |
| P3 | UDP 传输（自研分片 + 最新帧丢弃） | p99 < 30ms、无花屏（丢帧即整帧丢弃） |
| P4 | 端到端外部测量（高速相机）与回归 | 形成可复测的绝对延迟基线 |

## 6. 风险与回滚

- **自定义 server jar**：`vendor/scrcpy-server-direct` 是从 scrcpy v3.3.4 源码打补丁后本地编译（91,837B），与官方 3.3.4 协议兼容；不匹配时立刻回退 adb + 原版 jar。升级 scrcpy 版本需要重新打补丁（补丁在 `docs/` 里记录，见 commit）。
- **安全**：server 反向连宿主，监听 socket 绑定 0.0.0.0 临时端口且仅本次会话；接受顺序固定（video/control），未知连接应立即关闭（待补：来源 IP 白名单 = 设备 IP）。
- **防火墙**：macOS 可能弹允许 Node 入站；被拒时自动回退 adb。
- **IP 变化**：每次会话用 `detectHostIp(serial)` 重新探测同网段 IPv4；探测失败回退 adb。

## 7. 需要拍板

1. 直连 TCP 是否作为默认（我会先把它设为配置 `scrcpyTransport=direct`，失败自动回退，你重启后就能体验）；
2. 是否投入 P3 UDP（预计 1–2 天，收益主要是 p99 稳定）；
3. MRC virtual-only 是否要做（Plan B，需重编 app，解决坐标语义 + 不依赖 adb）。
