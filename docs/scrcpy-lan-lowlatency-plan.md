# scrcpy 局域网低延迟设计

> 主题：scrcpy 投屏的传输与呈现链路设计，重点说明局域网直连 TCP 的选型、实现与回退边界。

## 1. 结论

**采用局域网直连 TCP（direct）+ adb forward 兜底。**

直连相比走 `adb forward` 的通路，帧到达抖动显著降低：同一设备、同一编码参数下，相对延迟 p50 31.5ms → 12.1ms，p95 196.1ms → 33.1ms，p99 279.8ms → 62.0ms，帧间隔从成串突发变为 16ms 级均匀到达。直连失败自动回退 `adb`，面板不会黑屏。

当前传输层由 `src/scrcpy/session.js` 实现（`transport=adb|direct`），默认由配置 `scrcpyTransport` 决定；`ROKID_REMOTE_SCRCPY_TRANSPORT` 仅在直接构造 session 时生效，插件入口只读配置。

## 2. 延迟分解

端到端链路：

```text
app 渲染 → VirtualDisplay 合成 → MediaCodec 编码 → 传输(adb forward / 直连)
        → 浏览器 WebSocket 收包 → VideoDecoder 解码 → canvas 绘制 → 屏幕合成
```

当前已固化的优化：

| 项 | 内容 | 收益 |
|---|---|---|
| 60fps | `max_fps=60`，帧间隔 33ms → 16.7ms | 拖动/移动类操作明显 |
| frame_meta | `send_frame_meta=true`，每包 `[8B PTS][4B size]`，按包长切帧 | 去掉 AU 收口等下一帧的 +1 帧（~16–33ms） |
| 左眼裁剪 | 3840×1200 眼镜屏 `crop=1920:1200:0:0` | 像素减半，编码/传输/解码全线下降 |
| 周期 IDR | `video_codec_options=i-frame-interval=1` | 丢帧后快速恢复，不永久冻结 |
| 控制通道 | `/remote/control` 独立 WS + latest-wins 合并 | 指针 60Hz 不再排队堆积 |
| 指针合并 | move 8ms 合批 | 高频 move 降频，减少桥上排队 |
| 画布呈现 | 等比「完整显示」+「1:1」切换 | 长屏/眼镜屏不截断，可逐像素查看 |

传输链路中的主要瓶颈：

1. **adb forward 的转发队列**（TCP over adbd 代理 socket）：抖动 p95 约 200ms；
2. **浏览器 canvas 绘制**：`drawImage` 到 2D canvas 再等 compositor，最坏多一帧（16ms）；
3. **编码器缓冲**：MediaCodec 默认有 1–2 帧流水线深度；
4. **WebSocket 消息拷贝**：大帧（~80KB）在 Node 侧拼接/编码有 µs 级开销，可忽略。

## 3. 直连与 adb 的实测对比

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

结论：直连把「成串突发」变成「16ms 匀速」。绝对端到端（眼镜看到 → 屏幕看到）仍需外部测量，不以相对数据代替。

## 4. 方案对比

### A. 仅 adb forward + 调参（兜底）
- 改动最小，但 adb 代理的排队抖动无法从根上解决，p95 仍在 150–200ms。
- 适用场景：设备不在同一网段、局域网直连被防火墙挡住、直连失败回退。

### B. 局域网直连 TCP（当前主路径）
- scrcpy server 支持 `tcp_host` / `tcp_port`，反向连回宿主的两个 TCP 连接（顺序：video → control）。
- 宿主侧 `ScrcpySession` 在 `transport=direct` 时用本地 `net.Server` 监听临时端口（绑定同网段 IPv4），`adb shell` 起 server 后 accept 两条回连，读 dummy/设备名/宽高，后续协议与 adb 模式完全一致。
- 传输路径：设备 → (TCP) → 宿主 Node，跳过 adbd 的 localabstract 代理。
- 回退：直连失败自动切 `transport=adb` 并用原版 jar 重试一次。
- 安全：只接受来自目标设备 IP 的回连（其它来源立即断开）；监听端口仅本次会话使用。
- 资源：固定远端 jar 名 `scrcpy-server-<ver>`，启动时写临时文件再 `mv` 原子覆盖；正常 stop 只释放自己的 socket/forward/进程，不无条件 `kill -9` 其它宿主会话，残留清理仅在 `cleanupStale: true` 时执行。

### C. 自研 UDP 分片（不在当前范围）
- 思路：H.264 access unit 切 NAL 包，每包带 seq/frameId/fragIdx；接收端按 frameId 重组，缺片先等 15ms，然后整帧丢弃（只要最新帧）。
- 不依赖内核 TCP 重传队列，丢包由上层 FEC/关键帧请求兜底（已有周期性 IDR）。
- 代价：需自行处理乱序/丢包/MTU（约 1200B payload），实现量约为 B 的 3–5 倍。
- 预期：p99 从 62ms 降到 20–30ms；帧率稳定性依赖 WiFi 质量。

## 5. 配置与行为

- 配置 `~/.rokid-remote/config.json` 的 `scrcpyTransport: "direct"` 开启直连；默认 `adb`。
- 依赖 `vendor/scrcpy-server-direct`（当前基于 scrcpy 5.0.1 源码打 `tcp_host`/`tcp_port` 补丁编译），与官方 `vendor/scrcpy-server` 协议兼容；版本不匹配或直连失败时回退 adb + 原版 jar。
- 宿主 IP 探测 `detectHostIp(serial)`：优先与设备 IP 同网段 IPv4，其次第一个非回环地址；探测失败回退 adb。
- `/remote/scrcpy` 返回会话 `transport` 字段用于诊断。

## 6. 风险与边界

- **自定义 server jar**：升级 scrcpy 版本需同步重打 direct 补丁并更新 `vendor/scrcpy-server-direct` 与 `serverVersion`。
- **防火墙**：macOS 可能弹允许 Node 入站；被拒时自动回退 adb。
- **同网段要求**：跨网段/多网卡可能探测到不可达地址，自动回退 adb。
- **IP 变化**：每次会话重新探测宿主同网段 IPv4；探测失败回退 adb。
- **范围边界**：当前不包含 UDP 传输、设备端编码参数二次调优（CBR/baseline 等）与高速相机绝对延迟测量；客户端保持 WebCodecs + canvas 呈现。
