# DSH 0.4 插件适配：原生右侧栏 API（DEV-054）· 2026-12-27

## 背景

DSH 从 0.3 升级到 0.4.0-rc.1 后，`rokid-remote@1.9.0` 被 `plugin_manager` 报 `incompatible-version`：

- requirements：`@deepseek-ai/dsh-client-locale ^0.3.0-rc.1`、`@deepseek-ai/dsh-client-ui-slots ^0.3.0-rc.1`
- 插件还依赖 `ctx.inject(['betterSidebar'])` 注册右栏，但 0.4 自带原生 `sidebarRight` / `sidebarRightTabs` API。

## 结论与修法

- **版本声明**：`engines.dsh` 改为 `^0.4.0-rc.1`（只保 0.4 系列）；`dsh.client.inject` 两个包 peer 改 `^0.4.0-rc.1`；`@deepseek-ai/cordis ^4.0.5` 覆盖宿主 4.3.0，`react` peer 保留 `^18.2.0 || ^19.3.1`。**不使用 version exemption**。
- **原生 API 迁移**（`lib/client.js`）：`inject` 增加 `sidebarRight` / `sidebarRightTabs`；用 `ctx.sidebarRightTabs.register({ id:'rokid-remote', kind:'rokid-remote', title, guide, ... })` 注册页签类型；会话头入口调用 `ctx.sidebarRight.openTab('rokid-remote')`；移除 `betterSidebar` 注入与分支。
- **保留的 0.4 兼容面**：`sidebar.right.pane.tab` 正文与标题槽、`useTabInfo().tab.visible` 选中态、`sidebar.panellist` / `main` / 会话头 utilities、`ctx.webServer.register/registerUpgrade` 路由、CSS 变量未发现破坏性变化。
- **测试/文档**：`test/client-tabs.test.js` 按 0.4 入口重写；新增 `test/dsh04-compat.test.js` 校验版本声明与原生 API；README/CHANGELOG 增加 0.4 兼容说明。

## 验证

- `node --check` 4 个入口；`node --test "test/*.test.js"`：164 pass / 164 total；`./agent-workflow/check_workflow.sh` 通过；`awf verify DEV-054` PASS。
- 独立只读 child reviewer（reviewer-dev054，基线 `4236ef8`）复核 PASS，仅留动态 aria-pressed 单测非阻塞改进项。
- 真实 DSH 0.4.0-rc.1：`plugin_manager set_bundle rokid-remote=true` 返回 `applied`；`list_plugins` 显示 `enabled=true`、`fiberPhase=active`；`list_bundles` 无 `error`（incompatible-version 消失）。
- UI 实际点击标题栏 Rokid Remote 按钮打开右栏页签，RMX5010（192.168.3.3:5555）scrcpy 实时画面 2780×1264、72fps、丢 0，重置/1:1/截屏/录屏控件可用。证据：`agent-workflow/tasks/dev/done/DEV-054-ui-open.webp`。

## 踩坑

- 源码映射的 `incompatible-version` 不只在 `engines.dsh`：`dsh.client.inject` 的包版本也是门禁；只改 engines 仍会失败。
- DSH 0.4 的 `sidebarRight.openTab(kind)` 是当前会话作用域，不要尝试按 sessionId 打开；页签选中态由宿主 `useTabInfo()` 提供。
- `plugin_manager set_plugin` 不能直接启用行，应使用 `set_bundle` 使 bundle 行经 HMR reconcile 进入运行时。

## 关联

- 任务：`agent-workflow/tasks/dev/done/DEV-054.md`（状态 done，完成日期 2026-12-27）。
- 合入合并提交：`025897a`（main，其后 awf 自动账本提交 `4394114`）；实现 commit：`4236ef8`。
