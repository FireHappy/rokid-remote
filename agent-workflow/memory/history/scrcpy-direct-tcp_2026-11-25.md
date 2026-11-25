# scrcpy 局域网直连传输（direct TCP）

## 现象
adb forward 通路（adbd 代理 localabstract）在 60fps/8Mbps 下帧到达成串突发：相对延迟 p95 ~196ms、p99 ~280ms，帧间隔 p50 0.2ms（十几帧挤在一起到达）。

## 根因
adbd 的 TCP 代理把数据从设备 localabstract 转到宿主 tcp 端口，中间多一层 socket 拷贝与调度；高吞吐时排队在 adbd 侧累积，表现为突发到达。转成 server 直接反向连宿主 TCP 后消失。

## 改动
- server（scrcpy v3.3.4 魔改，源码 /tmp/scrcpy-src）：
  - Options 增加 tcp_host/tcp_port；Server 走 DesktopConnection.openTcp；ControlChannel 支持 InputStream/OutputStream；DesktopConnection 支持 java.net.Socket + ParcelFileDescriptor。
  - 构建：server/build_without_gradle.sh（ANDROID_HOME=~/Library/Android/sdk ANDROID_PLATFORM=36 ANDROID_BUILD_TOOLS=36.0.0）→ vendor/scrcpy-server-direct（91,837B）。
  - 连接顺序：video（带 1 字节 dummy）→ control；协议与 forward 模式一致。
- 宿主 ScrcpySession：transport=direct 时本地 net.Server 监听临时端口(0.0.0.0)，accept 两条回连；detectHostIp(serial) 选同网段 IPv4；失败自动回退 adb。
- hub/插件：配置字段 `scrcpyTransport=direct` 才启用（默认 adb），/remote/scrcpy state 暴露 transport。

## 实测（8s，1920x1200 crop，60fps，8Mbps）
adb: fps 56.8, lat p50 31.5 / p95 196 / p99 280ms，gap p50 0.2ms
direct: fps 56.6, lat p50 12.1 / p95 33 / p99 62ms，gap p50 16.6ms

## 教训
- scrcpy 的 codec config 包 PTS 高位是 1<<62 标记（SPS/PPS+IDR 一起发），统计时不能当时间戳，否则基准被拉飞。
- adb mode 与 direct mode 的 dummy 字节/control 连接顺序一致，代码可以复用；但 direct 模式必须先 listen 再 spawn server。
- 自定义 jar 与官方版本号必须一致（3.3.4），否则 Options.parse 客户端版本校验会拒绝。
