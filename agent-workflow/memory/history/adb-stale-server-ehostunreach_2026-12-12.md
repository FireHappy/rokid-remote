# 切换设备失败「No route to host」：adb server 卡死（2026-12-12）

## 现象
面板点「切换设备」失败：`连接到 192.168.3.102:5555 失败：failed to connect ... No route to host`。
底部 log 只有这一句，页面不回连、`adb devices` 为空。

## 关键排查结论（实测）
- `ping 192.168.3.102` 正常（6–12ms），ARP 有 `ac:86:d1:57:4a:d1 on en0`，本机 192.168.3.208 同网段。
- `nc -vz 192.168.3.102 5555` **成功** → 设备、网络、端口全都正常。
- 默认 adb server（5037，pid 66874，16:09 起）对所有连接返回 EHOSTUNREACH；
  **另起一个干净 server**（`adb -P 5038 start-server` → `connect`）立刻 `connected`，`shell getprop` 回 `RG-station3`。
- 结论：故障在 **本机 adb server 进程**，不在设备/网络/插件代码。`kill-server && start-server` 后 5037 恢复正常，
  插件（走 PATH 里的默认 adb）随即可用。

## 根因（内核日志证据，2026-12-12 16:19 复现点）
**不是设备、不是网络、也不是「多个 adb server」——是旧 adb server 进程被 macOS 本地网络策略拒了。**

- 机器上同时只有 **1 个** adb server（5037，`lsof` 仅一个 LISTEN），另有 4 个 adb **二进制**
  （SDK 33.0.1-8253317、Unity 30.0.4-6686687、两个项目内拷贝）；它们协议同为 1.0.41，
  实测 Unity 版连同一个 5037 server 不报版本不匹配、不互踢。多 server 只有在 `-P`/`ADB_SERVER_SOCKET`
  分端口时才会出现，且症状不是 EHOSTUNREACH。
- 时间线（`log show --predicate 'eventMessage CONTAINS ":5555"'`）：
  - 16:09 adb server pid 66874 由**上一轮 DSH 实例**拉起，长连接正常（ESTABLISHED 637s，100MB 收）。
  - 16:19:39 DSH 主进程重启（当前 pid 74941）。
  - 16:19:43.229 旧长连接 FIN_WAIT_1；16:19:43.483 起每次新连接都是
    `tcp drop outgoing ... reason: NECP`，`SYN in/out: 0/0`，`error: 65`(EHOSTUNREACH) —— 一个 SYN 都没发出去。
  - 16:22:56 `kill-server && start-server`（新 server pid 79293，归属当前 DSH）后立刻 connected。
- 机制：本地网络权限（TCC/NECP）按「responsible process」归属；adb server daemonize 后父进程变 launchd，
  一旦拉起它的 DSH 实例退出并重启，旧 server 的授权归属失效 → 新 SYN 全部被 NECP 丢弃 → adb 报 No route to host。
  `nc`/新起进程能通，是因为它们归属当前活着的 DSH 实例。

## 修法（已执行，非代码改动）
```sh
adb kill-server && adb start-server && adb connect 192.168.3.102:5555
```

## 建议的代码加固（未实施）
1. 插件启动时（或每次 connect 前）比较 adb server 的启动时间与本进程启动时间：server 更老 → 直接 `kill-server`，
   让当前 DSH 重新拉起（这是本故障的精确触发器，DSH 每次重启后都会命中）。
2. `connect()` 失败且输出/errno 命中 `No route to host|EHOSTUNREACH|Operation timed out` 时，自动
   `kill-server`+`start-server` 重试一次，再失败才向用户报错。
3. 连接前先做一次 TCP 5555 探测（net.connect，800ms），把「设备离线」与「本机 adb server 被策略拒」在 UI 上分开提示。
4. 回归测试用 fake-adb 注入 `FAKE_ADB_CONNECT_FAIL=NOROUTE` 覆盖自愈分支。
