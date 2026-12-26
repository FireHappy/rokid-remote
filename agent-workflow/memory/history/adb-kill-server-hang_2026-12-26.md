# Connection fails: adb kill-server hung → 5037 held by a dead server (2026-12-26)

## 现象
连接设备 ✗ Command failed: adb devices -l
`daemon not running; starting now at tcp:5037` → `ADB server didn't ACK` →
`could not install *smartsocket* listener: Address already in use` (pid 42258, main.cpp:167)

## 实测
- `lsof -iTCP:5037`：只有 1 个 LISTEN — adb pid **48839**（12-25 21:31:24 起，跑了 16h51m），
  但 15+ 个 adb 客户端卡在 `127.0.0.1:5037 SYN_SENT`，最早从 12-25 23:57 起（ppid 1，父进程死了还在等）。
- `sample 48839` 主线程栈：
  `adb_server_main → fdevent Loop → handle_host_request → exit() → __cxa_finalize → adb_server_cleanup()
   → kick_all_transports() → std::thread::join() → __ulock_wait`（卡死在 join，永远退不出去）。
- 日志 `$TMPDIR/adb.501.log`（当时 122MB!）：
  - 23:57:28 `adb server killed by remote request`（插件 watchdog 的 `adbServerRestart()` 触发，见 lib/index.js:606-621）
  - 此前 22:27 起对 192.168.3.216:5555 反复 `Host is down / Operation timed out`，有 transport 线程卡在连接里，
    `exit()` 的 thread join 永远等不到 → 老 server 不退出，监听 socket 不释放。
  - 之后每次新 server 启动都 `could not install *smartsocket* listener: Address already in use`，
    日志每 2s 涨几十行，14 小时灌到 122MB。
- 结论：**adb 33.0.1 的 kill-server 卡死**（老 server 处于「已收到 kill、main 线程卡 exit() join，socket 仍 LISTEN 但不 accept」），
  不是设备/网络，也不是多 server；新 server 起不来是因为 5037 被这个僵尸监听者占着。

## 触发链
DSH 重启 → 旧 adb server 失去本地网络授权（NECP 丢 SYN，见 adb-stale-server-ehostunreach_2026-12-12.md）
→ 设备全不可达 → 12-14 上线的 watchdog 连续 3 次失败后自动 `kill-server` → 老 server 卡死在 exit()
→ 之后所有 adb 调用都「server didn't ACK / Address already in use」→ watchdog 继续重试 → 死循环积累僵尸客户端。

## 立即恢复（已执行）
`kill -9 48839` + `pkill -9 -f platform-tools/adb`（清掉 37 个僵尸客户端）+ 清空 122MB 的 adb.501.log
→ `adb start-server` → `adb devices -l` 显示 `192.168.3.3:5555 device`，`adb shell getprop` 通（RMX5010）。

## 加固实施（DEV-053，2026-12-26，已独立复核 PASS）
1. `adbServerRestart()`（src/device.js:58）在 `kill-server` 后加校验：如果 5037 还被占用、或 start-server 报
   `Address already in use / didn't ACK`，就用 `lsof -ti tcp:5037` 找到 listener pid，**SIGKILL** 后再 start-server
   （kill-server 正常路径不动）。
2. start-server / 所有 adbRaw 失败时不要每 2s 重试泛滥；对 `server didn't ACK` 类错误走「杀僵尸 server」而不是重启循环。
3. 看门狗重启前先确认 `adb devices` 输出有没有 `server didn't ACK / Address already in use`，免得把 hang 当普通断连反复杀。
4. adb.501.log 大小防护：启动时若 > 20MB 截断（本次 122MB）。

## 已实施（DEV-053）
- `src/device.js` `adbServerRestart()`：kill-server → sleep(300) → `adbServerListenerPids(5037)`(lsof) → `killStuckAdbServer()` 用 `ps -o comm=` 确认 comm basename 是 adb 才 `SIGKILL` → sleep(200) → `trimAdbServerLog()`（>20MB 截断 $TMPDIR/adb.<uid>.log、$TMPDIR/adb.log）→ start-server。
- 新增导出 `adbServerListenerPids` / `isAdbExecutable` / `killStuckAdbServer` / `adbServerLogPaths` / `trimAdbServerLog`；4 条新测试（真实 lsof + 真 TCP listener + PATH ps shim）、全量 161/161。
- 关键事实：`ps -o comm=` 对 android platform-tools adb 返回 `adb`（不是全路径）；adb 33.0.1 的 `kill-server` 卡死是 `handle_host_request` 内直接 `exit()` → `adb_server_cleanup` → `kick_all_transports` → thread join，监听 socket 不关。
- 复核 PASS（reviewer-dev053，基线 aef29a6）；非阻塞残留（未修）：端口写死 5037 不跟随 ANDROID_ADB_SERVER_PORT；lsof 错吞成 []；watchdog 丢弃返回值不打 debug；isAdbExecutable 仅 basename；测试未断言 SIGKILL signal。
