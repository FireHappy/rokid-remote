## [DOCS-001] MRC 多窗口共享投屏 · 开发设计文档

| 字段 | 内容 |
|------|------|
| 优先级 | P2 |
| 路由 | full |
| 状态 | done |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 用户指令（2026-12-09）：「这个需求你先按照工作流的文档整理一篇开发文档 我先看看」 |
| 修改范围 | 新增 `docs/mrc-multiwindow-fanout-design.md`；不改代码；关联 DEV-013（实施任务） |
| 分支/工作区 | 本仓库；只本地 commit，不 push |
| 依赖 | DEV-013 spike 结论（werift 收 H.264 RTP 可行）；现有 `src/scrcpy/hub.js` 广播协议、`src/ws.js` 升级器、MRC `/offer`+`/status` 契约 |
| 最近更新 | 2027-01-01 |
| 完成日期 | 2026-12-23 |
| 验证 | 文档内 `file:line` 引用逐条核对；`./agent-workflow/check_workflow.sh` 通过 |
| 评审策略 | full |
| 登记日期 | 2027-01-01 |
| 评审结论 | none |
| 控制校验 | 8f25f7d4db25ad96 |

### 目标

把「MRC 也走 scrcpy 那种单上游 + 本地分发」的方案写成可评审的开发文档：背景、方案选型、架构与模块、接口契约、验收标准、里程碑与风险。

### 验收标准

- 文档落在 `docs/`，结构覆盖：背景/目标、现状问题、方案对比、总体架构、详细设计、接口、验收、里程碑、风险。
- 关键结论均有代码或实测出处（`file:line`、日志、spike 数据），未验证项标注「待确认」。
- 与 DEV-013 的修改范围一致，不引入 mrc-server 改动。

### 下一步

- 邀请用户评审文档；按评审意见修订后归档（`docs/` 长期知识，不复制 memory）。
- 评审通过后由 DEV-013 按 Phase 1→3 实施。

### Execution Log
- 2026-12-09 15:38 · research · @维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 · 完成《MRC 多窗口共享投屏 · 开发设计文档》初稿：方案 A（宿主汇聚：werift 上游 → RTP→Annex-B → 本地 WS 扇出），含契约/接口/验收/里程碑/风险，引用 hub.js/ws.js/index.js/client.js 与 spike 数据。
- 2026-12-23 15:00 · archive · @维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 · 复盘确认完成：设计文档已落地并被 DEV-013 实施，归档
- 2027-01-01 23:04 · adopt · @维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 · adopt 旧布局 → 扁平布局 tasks/done/DOCS-001.md
