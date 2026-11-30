# scrcpy 插件整体 review、加固与两起事故（2026-11-30）

## 背景
老板发现投屏反复出问题（「不就是接入了 scrcpy 吗为啥我们问题这么多」），要求整体 review 插件逻辑。
本轮完成 review（自己 + 两个子代理只读复核），落 14 项加固补丁，并归档两起事故的根因。

## 事故 1：升级 5.0.1 后「投屏没了」
- 现象：面板无画面，设备端无 scrcpy server 在跑。
- 根因：我把 profile 里 `vendor/scrcpy-server` 换成了 5.0.1，但运行中的 DSH host 还是旧代码（默认 serverVersion 3.3.4）。
  旧代码 push 5.0.1 的 jar 却传 `Server 3.3.4`，设备端报
  `The server version (5.0.1) does not match the client (3.3.4)`（Options.parse 抛 IllegalArgumentException），会话直接退出。
- 修复：重启 DSH（host 与 jar 同版本）。
- 教训：vendor jar 与 host 代码是耦合的整体；换 jar 必须同一次部署 + 重启验证。
  待办：启动前读 jar 内版本（`strings`/解包 dex）与 serverVersion 比对，不一致直接抛结构化错误而不是等 server 退出。

## 事故 2：侧栏 `onLostPointerCapture is not defined`
- 现象：面板一挂载就报错，画面不渲染。
- 根因：review 补丁给 JSX `canvas`/`img` 加了 `onLostPointerCapture` 属性，但作用域里没有同名 handler（只定义了 `onPointerCancel`）。
- 修复：补 `const onLostPointerCapture = () => releasePointer()`（releasePointer 内已有 `m.down` 守卫，不会重复 click_up）。
- 教训：`node --check` 只查语法，不查未定义标识符；JSX 里引用的每个 handler 都必须有定义。
  以后改 client.js，新增任何 prop 都先 grep 定义处，再刷新页面挂载验证。

## review 结论
### 已修（commit a4fc99e，另 accf063 补上面事故 2）
- P1 安全/资源：direct 监听收窄到宿主机 IP + accept 校验对端；stop() 关 `_directServer` 并销毁 `_directSockets`；配置写入串行 + tmp→rename 原子化。
- P1 注入：命令中心对 `{param}`/`{serial}` 做 shell 转义（adb shell 走双层引号），不再裸拼进 `shell:true`。
- P1 客户端：pointer capture + pointercancel/lostpointercapture 释放；卸载/流重建时 camera.detach + input.deactivate；重连先关旧 ws；`refreshState` 捕获异常；drawImage 异常不再跳过 `frame.close()`。
- P1 服务端：`/remote/scrcpy/stop` 无 serial 改为逐个 stop，不再 dispose hub。
- P2：桥白名单 `hasOwn` + 补 cursor.*；WS 分片总量上限/控制帧 ≤125B/pong 走背压；hub 只有 params 就绪才清 needsParams；restart 递归保 displayId；`/remote/bridge/connect` 默认端口 47654；`input.hover` 移出 latest-wins 合并（增量语义会丢位移）。

### 未修（待拍板/低收益）
- 启动时 kill -9 所有 scrcpy server：会误杀同设备其它会话 → 建议限本设备 + 自己的 scid 前缀。
- serverVersion 与 jar 版本前置校验（事故 1 的治本项）。
- h264 多 slice 帧会被拆成多个 chunk（花屏到下个 IDR），需解析 slice header。
- WS close code 回显 / 强制掩码 / Sec-WebSocket-Version 校验、分片 Buffer.concat O(n²)。
- 桥连接池复用前不判活（现在靠 connect/dispose 时 reset 兜底）。

## 防再犯清单
1. 改 client.js JSX：新增 prop → 先定义 handler → grep 确认 → 浏览器刷新挂载实测。
2. 换 vendor jar / 升级 server：host 与 jar 同版本、同一次部署、重启后再验证；尽快加版本前置校验。
3. 改 host 侧（index/hub/session/ws/device）：部署后必须重启 DSH 才生效，汇报时写清「需重启/需刷新」。
4. 部署四步：cp → cmp 校验 → 标注重启范围 → 重启后复测关键链路。

## 验证口径
- `node --test "test/*.test.js"` 47/47；`plugins/command-center npm test` 12/12；`./agent-workflow/check_workflow.sh` 全通过。
