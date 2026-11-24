# 2026-11-24 相机接管失败：桥不可达的两个原因

## 现象

面板提示「相机接管失败：WebSocket 连接失败」。`/remote/state` 的 bridge 为
`forwarded:false, reachable:false, error:"forward-not-established"`。

## 排查证据

1. `adb forward --list` 没有 47654；手动 `adb forward tcp:47654 tcp:47654` 秒成功。
2. forward 建好后 `camera.attach` 仍然失败；设备侧 `netstat -ltn` 没有 47654 监听，
   logcat 里 adbd 报 `failed to connect to socket 'tcp:47654': Connection refused`。
3. 目标 app（com.rokid.uxrsample_openxr，2026-11-24 17:08 构建）的
   `assets/bin/Data/Managed/Metadata/global-metadata.dat` 里没有任何 `RokidRemote*`
   类型（`strings | grep -i rokidremote` = 0），说明这个 APK 没编进 SDK 的桥接模块。
   SDK 工作区当时在 `dev_UXR_v4.2`，而模块只在 `feat/rokidremote`
   （`Runtime/Scripts/Module/RokidRemote/`）。
4. 插件侧 bug：`lib/index.js` 的 `callBridgeRecovering()` 里
   `const target = resolveBridgeTarget()` 少了 `await`（33ea3e1 引入）。
   Promise 上取 `.configured` 恒为 undefined，于是恢复逻辑直接 return，
   **永远不会自动补 adb forward**，也吞掉了真实原因。

## 修复（commit 见 git log）

- `lib/index.js`：补 `await resolveBridgeTarget()`，桥不可达时恢复逻辑真正生效。
- `src/bridge.js`：连接失败时先用 net.connect 探测本机端口，区分：
  - 拒绝连接 → `bridge-no-listener`，消息「设备端 <port> 端口没有监听：
    目标 app 未启用 RokidRemote 桥接服务（或该版本不含该模块）」；
  - 超时 → `bridge-unreachable`，提示 adb forward 可能失效。
- 测试：`callBridge` 死端口用例改为断言 `bridge-no-listener` 及消息内容。

## 教训

- 报错信息要把「谁没起」说清楚：WebSocket 连接失败对用户毫无可操作性。
- `await` 漏写会被 try/catch 静默吞掉；异步恢复路径必须有测试覆盖（此次靠路由级
  复现才发现）。
- 设备端模块是否存在，用 APK 的 global-metadata 判定比猜分支可靠。

## 待办

- 目标 app 用 SDK `feat/rokidremote` 分支重编（或把模块合入构建分支），
  设备端才会监听 47654；插件侧已就绪。
