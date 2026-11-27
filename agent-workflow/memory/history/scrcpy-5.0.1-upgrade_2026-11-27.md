# scrcpy server 升级 3.3.4 → 5.0.1（2026-11-27）

## 背景
长跑不稳定（面板偶发卡死/黑屏、解码队列积压）排查后，老板提议升级 scrcpy 版本再观察。
上游最新 v5.0.1（2026-10-08）；v5.0 有 "Improve video buffering"，v4/v5 还有硬解、编码器约束等修复。

## 做了什么
- 拉 v5.0.1 源码到 /tmp/scrcpy-501，把 direct TCP 补丁（tcp_host/tcp_port）从 3.3.4 移植：
  `Options.java`（tcpHost/tcpPort + parse case）、`ControlChannel.java`（InputStream/OutputStream 构造）、
  `Server.java`（tcpHost 非空走 DesktopConnection.openTcp）、`device/DesktopConnection.java`（Socket + LocalSocket 双路径，TCP_NODELAY/keepalive）。
- 构建：`ANDROID_HOME=~/Library/Android/sdk ANDROID_PLATFORM=36 ANDROID_BUILD_TOOLS=36.0.0 BUILD_DIR=/tmp/scrcpy-build-501 ./server/build_without_gradle.sh` → 100,920 B。
- 仓库 `vendor/scrcpy-server` = 官方 v5.0.1（adb 回退用，733,930 B）；`vendor/scrcpy-server-direct` = 自编译（100,920 B）。
- `src/scrcpy/session.js`：默认 serverVersion 5.0.1；视频头解析兼容 v5 新增的 4 字节 session flags（0x80000000 位），3.3.x 走旧路径。
- `test/session.test.js`：固定 jar 名断言改 5.0.1。

## 验证
- direct：CONFIG 1920x1200 cropped=true，59.9fps，6 关键帧/6s，~1.2Mbps（静态画面）。
- adb：CONFIG 1920x1200，60.4fps（握手重试 3 次属正常 forward 竞态）。
- `node --test` 47/47；`check_workflow.sh` 全通过。

## 注意
- v5 视频头格式变了：设备名(64) + codec(4) + **session flags(4)** + 宽高(8)；靠 flags 最高位自动区分新旧，回退 3.3.4 也能解析。
- 老版本 jar 不再保留；要回退需 git checkout 旧 vendor 文件并改回 serverVersion 3.3.4。
- 解码卡死（WebCodecs 长跑）与本次升级无直接关系，若仍复现继续按 d8a7616 的取证数据定位。
