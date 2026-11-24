# scrcpy 投屏高延迟 / 画面冻结（2026-11-24）

## 现象
老板反馈「延迟比原生 scrcpy 还高很多」「一步一跳」。此前 6s 重开会话的问题已由 5b63c6a 修掉，
重启 DSH 后稳定，但体感延迟仍然明显。

## 证据链（全部实测，非推断）
1. Node WebSocket 探针（带 DSH cookie 直连 /remote/stream）：30fps 帧率正常，但 **12s 内只有 1 个 IDR**（流开头）。
   → scrcpy 编码器在没有 `video_codec_options` 时几乎不发周期关键帧。
2. 浏览器 harness（复刻客户端 skip 门控）：decodeQueueSize 瞬时到 3 就触发 skipRef，
   之后 12s 内只有一个关键帧到达，其余 delta 全被丢 → 画面冻住。
3. 直接对 server 做三组对比（crop=1920:1200，12s 窗口）：
   - 无参数：idr 1 个（341ms）
   - `video_codec_options=i-frame-interval=2`：约 4s 一个 IDR
   - `video_codec_options=i-frame-interval=1`：约 2s 一个 IDR（476/2340/4630/6422/8307/10354ms），码率不变
4. 会话 config 实测 `width=3840 height=1200 cropped=false`：hub 在「显式 displayId」路径跳过
   `_resolveDisplay`，导致 `_cropFor` 拿不到屏幕列表 → 3840 全宽编码（像素×2）。
5. 晚加入客户端：scrcpy 只在流首带一次 SPS/PPS，hub 只回放缓存关键帧，参数集缺失 → 解码器起不来。

## 修复（本地提交）
- `src/scrcpy/session.js`：起 server 带 `video_codec_options=i-frame-interval=1`；
  记录 SPS/PPS（`parser.push` 返回值）；`stop()` 里 `adb shell rm -f <remoteJar>`（原来 jar 只增不减）。
- `src/scrcpy/hub.js`：`ensure()` 即使显式 displayId 也解析一次屏幕（修裁剪）；
  新客户端标记 `needsParams`，`_broadcast` 把 SPS/PPS 并进它收到的第一个关键帧（不再单独发参数集、
  也不再回放旧关键帧）；去掉 lastKey 缓存。
- `lib/client.js`：`MAX_DECODE_QUEUE` 2 → 15；中途新建解码器（收到合并关键帧/参数集）后必须等关键帧，
  避免 "A key frame is required after configure()"。
- 测试：hub 用例改断言「第一个关键帧带 SPS/PPS」；新增「显式 displayId 也裁剪 + 带 i-frame-interval」；
  session 用例断言 `video_codec_options` 与 jar 清理；fake-server 改为只有首帧带 SPS/PPS（贴近真机）。

## 验证
- `node --test "test/*.test.js"` 38/38 PASS。
- 真机（192.168.3.102:5555，display 171）：config 1920×1200 cropped=true；
  晚加入客户端 42ms 拿到首个关键帧，nals=[7,8,5]；IDR 间隔约 2s（2090/4094/6862ms）。

## 部署注意
- `~/.dsh/profiles/desktop/node_modules/rokid-remote` 是快照，pnpm 不会因 file: 内容变化刷新，
  必须手动 cp 覆盖；server 端代码（hub/session）要重启 DSH 才生效（客户端页面刷新即可）。

## 追加（2026-11-24 20:2x）：去 1 帧收口 + 60fps

- 现象：控制链路 latest-wins 合并后，体感仍有 ~100ms 级延迟，用户问「还能优化吗」。
- 探针：send_frame_meta=true 时每包 = [8B PTS][4B size][payload]（PTS 带 0x4000… 标记的是 codec config 包，只有 SPS/PPS，无 VCL）。真机 display_id=2 + crop 1920:1200 实测 5s 275–286 帧 ≈55–57fps（max_fps=60），帧间隔 p50 16.7ms。
- 改动（本次 commit）：session.js 默认 maxFps 60、frameMeta 默认 true，_onMetaVideo 按 meta 头直接出帧（不再等下一帧首 NAL），_emitUnit 扫 NAL 判 IDR/收 SPS/PPS、跳过纯参数集包；fixture 同步写 meta 头；client 指针合并 16ms→8ms；session.test 断言 send_frame_meta=true 与 SPS/PPS 收集。
- 收益：30fps 时 AU 收口多等 33ms → 0；30→60fps 再省半帧量化（~17ms）；指针合并再省最多 8ms。控制链路的 ~24ms 桥 RTT 仍在（设备端丢主线程帧调度，需重编 app 才能省）。
