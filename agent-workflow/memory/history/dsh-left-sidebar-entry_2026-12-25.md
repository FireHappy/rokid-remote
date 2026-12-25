# DSH 左侧栏插件入口：sidebar.panellist + main（DEV-050）· 2026-12-25

## 需求

老板反馈希望把 Rokid Remote 图标放到 DSH 左侧竖栏（截图已有列表/猫/窗口等图标）。

## 可行性结论

- DSH 0.3.0-rc.5 宿主已公开 slot，无需修改宿主或其他项目：
  - `@deepseek-ai/dsh-client-ui-sidebar` 注册 `sidebar` 列并声明 `sidebar.panellist` list slot（SidebarRoot 用 `id/label/order/icon` 渲染 PanelRow，点击调用 `ctx.layout.selectPanel(id)`）。
  - `@deepseek-ai/dsh-client-ui-layout` 声明 root `main` keyed slot，`sidebar` 选中 id 即 `main` entry key。
  - 已安装插件 Plugins / IM 机器人 / Shader 背景 / dshmarket 都用 `ctx.slots.inject('sidebar.panellist' / 'main')` 注册。
- Rokid Remote 原来只注册右侧栏 `sidebar.right.pane.tab` 与 betterSidebar.registerTab，因此左侧栏无入口；归属 Rokid Remote 插件客户端 `lib/client.js`。

## 实现

- `lib/client.js` `apply(ctx)` 增量注册：
  - `sidebar.panellist`：`{ id: 'rokid-remote', order: 20, label: 'Rokid Remote' }`，图标组件 `SidebarPanelIcon` 复用 `TabIcon`（透传宿主 `size`）。
  - `main`：`key: 'rokid-remote'`，`RokidRemoteMainPanel` 复用 `RokidRemotePanel`，外包 `height:100% + overflow:hidden + 16px/20px` 容器 + `maxWidth:760` 居中；仅 `document.documentElement.dataset.platform === 'darwin'` 时叠加 `--dsh-frame-top-clearance`，避免 Windows titlebar padding 双算。
  - 给 main 面板传稳定 `panelKey: 'rokid-remote-main'`：root `main` 不提供 sessionId，否则 `readSessionKey('')` 每次重启生成随机 `tab-` 会话，导致来源/服务端会话配置丢失。
  - 保留原右侧栏原生 tab / betterSidebar / 标题槽注册；`disposers` 覆盖新增注册并在 dispose 清理。
- 测试 `test/client-tabs.test.js`：fake slots ctx 捕获 `sidebar.panellist`/`main`/右侧栏注册，断言 id/label/order/图标 size、main root 无 sessionId 时 panelKey、betterSidebar 保留、dispose 全清。
- `README.md`、`CHANGELOG.md` 同步。

## 验证

- `awf verify DEV-050` PASS；根测试 156/156；`check_workflow.sh` 通过；独立复核 PASS（含 Medium 小修复审 PASS）。
- 本地 commit `6cf0ce2`，未 push。

## 注意

- 插件更新后需 DSH 重载插件/重启才能看到左侧栏新图标。
- 左侧 main 面板与右侧 tab 若同时打开会生成两个面板实例，scrcpy/MRC 仍按 presence 选唯一 active，另一侧 standby，可接受。
