# scrcpy 反复重连：并发 ensure 互杀 + jar 截断（2026-12-05）

## 现象
面板一直「流断开，重连中」；服务端日志显示 direct 起流后 server 秒退：
`scrcpy-server-exit:137`（SIGKILL）/ `:134`（abort）。显示 41 单独起流却正常（82 帧、error null）。

## 取证
- 设备 crash buffer：`Abort message: 'No pending exception expected: java.lang.ClassNotFoundException: com.genymobile.scrcpy.Server'`，栈在 `art::ClassLinker::FindClass → JNI FindClass → AndroidRuntime::startReg → app_process` → CLASSPATH 的 jar 在启动瞬间缺失/被截断。
- 137：`_start()` 的「清理残留 scrcpy server」会 `kill -9` 设备上**所有** `com.genymobile.scrcpy.Server`。
- `/remote/scrcpy` 显示 `clients: 2`：两个面板连接几乎同时 addClient → 两个 `ensure()`。
- `hub.ensure()` 的 `entry.pending` 去重是在 `await this._resolveDisplay()` / `await resolveTransport()` **之后**才赋值 → 并发调用都能穿过检查，各自 `new ScrcpySession()` 并 `start()`：一个的清理杀掉另一个（137），两个又都 push 同一个 jar 路径（truncate 窗口 → ClassNotFound/134）。
- 排除：设备 MemAvailable 4GB、Thermal 1、dmesg 无 OOM；display 41 单跑正常。

## 修复
1. `src/scrcpy/hub.js`：`ensure()` 改为 per-entry 串行链（`entry.chain`），真正工作下沉到 `_ensureOnce()`，移除 `entry.pending` 去重。
2. `src/scrcpy/session.js`：jar 推送改原子——push 到 `scrcpy-server-<ver>.tmp-<scid>` 再 `adb shell mv -f` 到最终路径，避免 truncate 正在使用的 jar。
3. 测试：`test/hub.test.js` 新增「并发 ensure 只启动一个会话」；`test/session.test.js` 断言临时文件名 + mv；`test/fixtures/fake-adb.mjs` 支持 `mv -f`。

## 验证
- `node --test "test/*.test.js"` 49/49 PASS；`plugins/command-center npm test` 全过；`check_workflow.sh` 通过。
- 真机单会话（停掉 hub 后）display 41 direct 正常：config 3840x1200、82 帧、error null。

## 教训
- 「清理残留 server」这种全局 kill 必须和会话启动串行化，否则自己杀自己。
- 设备端共享文件（jar）的更新必须原子（临时文件 + mv）。
- 并发窗口要看 `pending` 赋值前有没有 await —— 有 await 就等于没有锁。
