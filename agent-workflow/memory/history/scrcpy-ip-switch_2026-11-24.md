# scrcpy「换 IP 没同步切」故障（2026-11-24）

## 现象
面板里把「设备 IP」改成 192.168.3.10 点「连接」，投屏仍连在旧设备 192.168.3.102:5555 上；
失败信息只出现在底部 log，画面无提示，查看配置也还是旧 IP（或 host 新、serial 旧）。

## 根因
1. `adb connect <不可达 IP>` 会打印 `failed to connect to '...': Operation timed out`，但**退出码仍是 0**。
   `src/device.js` 的 `connect()` 只看 execFile 是否抛错，于是把失败当成功，写回 `serial/host/port`。
2. `/remote/connect` handler 先 `writeConfig({ host, port })` 再 connect，失败时留下半截配置；
   `resolveSerial()` 优先 `conf.serial`（旧值），所以流继续走旧设备——「没同步切」。
3. `test/fixtures/fake-adb.mjs` 的 connect 永远返回 `connected to ...`，失败分支没有测试覆盖。

## 修法（commit 见 git log）
- `connect(serial, { write = true })` 解析输出，`failed to connect|unable to connect|cannot connect` 一律 `ok:false` 且不写配置；
  返回 `ok` 供调用方判断；`reconnect` 定时器用 `done.ok` 决定是否清零退避。
- `/remote/connect` 改为事务式：先 `connect({ write:false })` → `listDevices()` 确认目标 serial 处于 `device` 状态 →
  才写 `serial/host/port`；serial 变了就 `hub.stop(previous)` 停旧会话；失败返回 502 `connect-failed` + 原因。
- 客户端 `doConnect`：成功后立刻 `refreshState()`（页面切到新设备），失败在顶部显示红字「切换设备失败：…」。
- 回归测试：fake-adb 支持 `FAKE_ADB_CONNECT_FAIL=1`；`device.test.js` 断言失败不写配置、成功才写；
  `plugin.test.js` 断言失败返回 502 且配置保持上一次成功的设备。

## 验证
`node --test "test/*.test.js"` 42/42 PASS；`./agent-workflow/check_workflow.sh` 全通过。
live 行为需重启 DSH 后验证（运行中的插件仍是旧代码）。
