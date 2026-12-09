# 全局状态摘要

<!-- awf:status:begin -->
> 本区块由 `~/.agents/skills/agent-workflow-scaffold/bin/awf status` 生成，请勿手改。
> 数据来源：`tasks/<type>/<ID>.md`（单任务文件；todo/current/done README 为检索视图）。

## 当前进行中

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| dev | DEV-008 | P0 | review | lead | 相机控制器（远程控制链路第一里程碑） |
| dev | DEV-012 | P2 | active | lead | 原生共享纹理解码（IOSurface 零拷贝，多窗口共用一个解码结果） |
| dev | DEV-013 | P2 | active | lead | MRC 多窗口共享（宿主汇聚：WebRTC 上游 → Annex-B → 本地 WS 扇出） |
| docs | DOCS-001 | P2 | active | lead | MRC 多窗口共享投屏 · 开发设计文档 |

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
| dev | DEV-011 | P1 | 交互延迟压到最低：scrcpy 局域网直连 + 本地即时反馈 + 仪表 | 2026-11-30 |
| dev | DEV-010 | P2 | 面板第二视频源：只要 MRC 画面（不接整个 viewer） | 2026-11-24：已读 MRC 源码，补「接入评估」小节——视频链路=app 作 producer→MRC WebRTC 编码→浏览器 viewer（18080）；结论：前端为主（最快 iframe 嵌 viewer.html），前置条件=app 须为 MRC producer、需 adb forward、起流入口在 app 侧 |
| dev | DEV-001 | P1 | 移植 master 设备模块与投屏模块（设备信息/多屏/截屏录制） | 2026-11-23 |
| dev | DEV-002 | P1 | 新增命令中心独立插件（命令注册表 + 侧栏可视化运行 + agent tool） | 2026-11-23 |
| dev | DEV-003 | P0 | 修复 better-sidebar 接管右栏后插件页签不显示 | 2026-11-23 |
| dev | DEV-004 | P0 | 修复 scrcpy 投屏连接失败（scid 溢出 + 握手顺序 + 连接竞态） | 2026-11-23 |
| dev | DEV-005 | P0 | 修复投屏黑屏：WebCodecs codec 字符串不合法 | 2026-11-23 |
| dev | DEV-007 | P0 | 修复投屏黑屏：Display 动态跟随（3840×1200 眼镜屏）+ 原生分辨率 + 中途加入无关键帧 | 2026-11-23 |

*最后更新：2026-12-09 15:38*
<!-- awf:status:end -->
