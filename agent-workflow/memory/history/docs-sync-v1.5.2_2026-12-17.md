# 文档同步到 v1.5.2（2026-12-17，DOCS-002）

## 背景
README 停在 v1.1.1，docs 设计稿仍写「草案」；代码已到 v1.5.2。用户要求「文档检查下 同步更新」。

## 这次查出的文档漂移类型（以后同步文档逐项过）
1. 版本号/能力总览过期：README 首行「当前版本 1.1.1」，缺 MRC 本地解码、`/remote/refresh`、独立 Web、设备电量、SN。
2. 路由清单漏项：`/remote/refresh`、`/remote/mrc/stream`（WS）、`/remote/mrc/viewer*` 三条回退路由；`/remote/mrc/start` 的 `manual`、`/stop` 的 `latch`、`userStopped` 语义。
3. 围栏描述过期：DSH 0.3 起 `ctx.connection.requestRejection` 已移除，宿主 WebServer 入口鉴权（旧宿主保留 `fence(req)`）。
4. watchdog 退避写错：README 写 5/10/20/30s，代码是 5s interval、失败 5s→10s、连续 3 次失败 + 30s 冷却重启 adb server。
5. 选屏策略过期：现在保留所有有效屏，仅排「工具型虚拟屏」（owner/name 含 mrc|scrcpy）；`pickDisplayId` 偏好 EXTERNAL 或 3840×1200（眼镜屏）再取最大。
6. 裁剪规则过期：只按显示 3840×1200 裁成 1920×1200（不再看 EXTERNAL）。
7. env 变量名存实亡：`ROKID_REMOTE_SCRCPY_TRANSPORT` 只在直接构造 `ScrcpySession` 时生效，插件入口 `resolveTransport` 只读 config `scrcpyTransport`。文档按实际写。
8. 安装方式过期：profile 现在是 `link:` 软链（不是 `file:` 拷贝）；改完代码重载 bundle 即可。
9. 设计文档状态没更新：「草案（待评审）」→「已实施」+ 追加 §11 写清与设计稿的差异（不再自动回退 iframe、失焦不断流/隐藏释放、重连 0.8s 起指数退避、PLI 5s、解码队列 8 帧、起流幂等 + 闩锁、effectiveStrategyId 权威）。

## 做法
- 先全量读 README + docs，再对代码 `grep` 逐条验证（路由定义在 `lib/index.js`，显示/电池/设备在 `src/device.js`，MRC hub 常量在 `src/mrc/hub.js`，client 行为 grep `lib/client.js`）。
- 版本号从 `package.json` 取；CHANGELOG 对照每版 Added/Changed 补齐 README 缺的能力。
- 改完 `./agent-workflow/check_workflow.sh`；归档时先 `awf log --type archive` 再移动文件（已归档任务拒绝追加日志，需先移回 current 再移回 done）。
