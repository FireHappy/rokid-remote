## [DOCS-002] 文档检查与同步（README / docs 对齐 v1.5.2）

| 字段 | 内容 |
|------|------|
| 优先级 | P2 |
| 路由 | light |
| 状态 | done |
| Owner | lead |
| 协作模式 | single |
| 来源任务 | 用户指令（2026-12-17）：「文档检查下 同步更新」 |
| 修改范围 | `README.md`；`docs/` 状态与现状描述；不改代码 |
| 分支/工作区 | 本仓库 main（HEAD 99a3f4f，v1.5.2） |
| 依赖 | v1.5.2 代码与 CHANGELOG（6b56d0d，tag v1.5.2） |
| 最近更新 | 2027-01-01 |
| 完成日期 | 2026-12-17 |
| 验证 | 文中路由/参数/默认值逐条对照代码；`./agent-workflow/check_workflow.sh` 通过 |
| 评审策略 | light |
| 登记日期 | 2027-01-01 |
| 评审结论 | none |
| 控制校验 | c6e2dc1e2de967c8 |

### 目标

把仓库文档同步到 v1.5.2 的实际行为：README 的版本号、组成、路由、配置、watcher 与显示策略、MRC 本地解码路径、状态限制；docs 设计文档标注实施状态。

### 验收标准

- README 不再出现过期版本（1.1.1）、过期路由（缺 `/remote/refresh`、MRC 相关）、过期围栏描述、过期 watchdog 退避（5/10/20/30s）、过期选屏/裁剪描述。
- docs 设计文档标注已实施状态与已知差异。
- `./agent-workflow/check_workflow.sh` 通过；本地 commit（不 push）。

### 下一步

- 无（已归档）。

### 结论

README 与 docs 已对齐 v1.5.2 代码行为；核对发现并已按实际行为写入的差异：`ROKID_REMOTE_SCRCPY_TRANSPORT` 仅在直接构造 session 时生效（插件入口只读 config `scrcpyTransport`）；profile 实为 `link:` 安装；设计文档已标注实施状态与 §11 差异。

### Execution Log
- 2026-12-17 14:29 · claim · @维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 · 认领 DOCS-002：按 v1.5.2 代码逐条核对 README/docs 并同步更新
- 2026-12-17 14:32 · archive · @维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 · 文档同步完成并归档：README + docs 对齐 v1.5.2；check_workflow 通过
- 2027-01-01 23:04 · adopt · @维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 · adopt 旧布局 → 扁平布局 tasks/done/DOCS-002.md
