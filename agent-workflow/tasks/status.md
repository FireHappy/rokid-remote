# 全局状态摘要

<!-- awf:status:begin -->
> 本区块由 `~/.agents/skills/agent-workflow-scaffold/bin/awf status` 生成，请勿手改。
> 数据来源：`tasks/<type>/<ID>.md`（单任务文件；todo/current/done README 为检索视图）。

## 当前进行中

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| dev | DEV-008 | P0 | review | lead | 相机控制器（远程控制链路第一里程碑） |
| dev | DEV-012 | P2 | active | lead | 原生共享纹理解码（IOSurface 零拷贝，多窗口共用一个解码结果） |
| dev | DEV-031 | P1 | active | lead | 回退 DEV-030 性能优化并定位投屏不稳定根因 |
| dev | DEV-042 | P1 | active | lead | MRC 收帧/解码/绘制移入 Worker（OffscreenCanvas） |

## 等人拍板

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| dev | DEV-008 | P0 | review | lead | 相机控制器（远程控制链路第一里程碑） |

## 待处理

| 工作流 | 任务ID | 优先级 | 描述 | 登记日期 |
|--------|--------|--------|------|----------|
| dev | DEV-006 | P0 | UXR 测试桥接入 + 侧栏测试模式面板 | 2026-11-23（用户指令：UXR 控制的逻辑和 UI 先不做 → 暂缓回 todo；插件侧实现与 mock 桥测试已就位，恢复时直接验收） |
| dev | DEV-009 | P0 | 交互走 WebSocket 直注 SDK 交互层（不经过 scrcpy 注入） | 2026-11-23：来自用户新指令，先立项待办；交互层注入方式已完成初步勘察（见下），未开工 |

## 最近完成

| 工作流 | 任务ID | 优先级 | 描述 | 完成日期 |
|--------|--------|--------|------|----------|
| dev | DEV-033 | P1 | MRC 独立本地服务 + 抢占式租约（跨宿主 DSH/OpenCode 统一仲裁） | 2026-12-23：第三轮最终复审 PASS；根测试 124/124、opencode 33/33、awf verify PASS、check_workflow 通过，归档 |
| dev | DEV-035 | P1 | Rokid Remote 配置跟随会话（每会话独立设备/Display/来源/桥配置） | 2026-12-23：最终复审 PASS；根测试 135/135、opencode 33/33、awf verify PASS、check_workflow 通过，归档 |
| dev | DEV-034 | P1 | 多页签独立设备选择 + 同设备唯一流（IP/SN 规范 key） | 2026-12-23：复核 PASS；根测试 135/135、opencode 33/33、awf verify PASS、check_workflow 通过，归档 |
| dev | DEV-036 | P1 | OpenCode 面板会话隔离：内嵌页 URL 携带 OpenCode 会话 ID | 2026-12-23：awf verify PASS（opencode 35/35、根 135/135、check_workflow 通过），归档 |
| dev | DEV-013 | P2 | MRC 多窗口共享（宿主汇聚：WebRTC 上游 → Annex-B → 本地 WS 扇出） | 2026-12-23 |
| dev | DEV-018 | P2 | 独立 Web 版：本机浏览器直开（复用现有路由与面板） | 2026-12-23 |
| dev | DEV-032 | P1 | MRC 多窗口激活仲裁：失焦不断开、只向高优先级页发流 | 2026-12-23 |
| dev | DEV-037 | P1 | 发版 v1.6.0（多页签会话隔离 + MRC 多窗口仲裁/独立服务 + OpenCode 移植） | 2026-12-23 |

*最后更新：2026-12-23 20:56*
<!-- awf:status:end -->
