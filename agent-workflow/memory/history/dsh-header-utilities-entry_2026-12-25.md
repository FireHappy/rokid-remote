# DSH 会话头 utilities 图标入口（DEV-051）· 2026-12-25

## 背景

用户实测 DEV-050「没成功」：截图 403×88 一排 5 个图标（列表、列表圆点、猫、窗口、`...`）仍无 Rokid Remote。DEV-050 误把目标当成左侧栏 `sidebar.panellist` + `main` 面板。

## 根因（verified）

截图那排图标 = DSH 会话头 `conversation.session.header.utilities` list slot（在会话标题右侧、右侧栏页签条左侧），不是左侧栏 panel list：
- 列表 = `dsh-client-ui-session-panel` 的 `SessionPanelToggle`（`IconFlatListOutlineRegular`，order -10；有运行任务时显示「后台任务 N」胶囊）
- 列表圆点 = `dsh-awf-dashboard` 的 `OpenWorkflowButton`（`AwfIcon`，priority 1）
- 猫 = `dsh-logcat-plugin` 的 `LogcatHeaderButton`（priority 2，点击 `better.openTab({type:'dsh-logcat-plugin'},{sessionId})`）
- 窗口 = `dsh-better-sidebar` 的 `BottomDockToggle`（order 10）
- `...` = 宿主 `contextMenu.button` factory

## 实现

- `lib/client.js` `ctx.inject(['betterSidebar'])` 内注册 `conversation.session.header.utilities`：`id: 'rokid-remote-header'`、`priority: 3`、`inject: sessionId => ({sessionId})`；`RokidHeaderButton` 复用 `TabIcon`，点击 `better.openTab({ type: 'rokid-remote' }, { sessionId })`。
- 选中态：模块级 `Map<sessionId, Set<owner>>`（分屏多实例计数）+ 订阅；`RokidRemotePanel` 收到 `visible/tabSessionId` 时上报；better-sidebar 路径传 `tabProps.visible`，原生 `sidebar.right.pane.tab` 路径用 `useTabInfo().tab.visible`。
- 尺寸/间距（用户反馈）：对齐 awf/logcat 的 `Math.round(n * rootFontSize / 14)` 缩放：按钮 `24→27`、`marginLeft 4→5`、`borderRadius 6→7`、图标 `14→16`；根字号不可用回退 1x。修掉了初版 24px/无左边距导致与同行按钮不一致。
- 保留 DEV-050 的 `sidebar.panellist` + `main` 全局面板兼容注册与右侧栏三种 tab 注册。

## 验证

- 回归 `test/client-tabs.test.js`：header slot 注册/priority/inject、图标按钮、点击 openTab、root font-size=16 尺寸/间距、两条右侧栏路径 visible/tabSessionId、dispose 清理。
- 实机 DSH 热重载：图标出现在猫后、窗口前，选中态高亮，尺寸/间距与同行一致。
- 独立复核 PASS（重跑 `node --check lib/client.js`、157/157、`check_workflow.sh`）；awf verify PASS。

## 备注

- 无 better-sidebar 时不在会话头显示入口（与 logcat 行为一致）；未来若移除 better-sidebar 需补原生回退。
