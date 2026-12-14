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
| dev | DEV-018 | P2 | active | lead | 独立 Web 版：本机浏览器直开（复用现有路由与面板） |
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
| dev | DEV-021 | P1 | scrcpy 显示列表排除自建虚拟屏 | 2026-12-14：完成归档——单测 82/82；真机显示列表 = 内置 0 / RokidVD 39 / 眼镜 60 |
| dev | DEV-019 | P1 | adb watchdog：断连自动重连 + adb server 自动重启 + adb 路径解析加固 | 2026-12-14 |
| dev | DEV-020 | P1 | scrcpy 显示列表放开：面板暴露全部有效 display | 2026-12-14 |
| dev | DEV-017 | P1 | 发版 v1.4.1（MRC 停止闩锁 / 启停按钮态 / 重连提速） | 2026-12-10 |
| dev | DEV-014 | P2 | 发版 v1.2.0（package.json + CHANGELOG + 注释 tag） | 2026-12-09 |
| dev | DEV-016 | P1 | 发版 v1.4.0（MRC 稳定性/延迟收尾 + 面板打磨） | 2026-12-09 |
| dev | DEV-011 | P1 | 交互延迟压到最低：scrcpy 局域网直连 + 本地即时反馈 + 仪表 | 2026-11-30 |
| dev | DEV-010 | P2 | 面板第二视频源：只要 MRC 画面（不接整个 viewer） | 2026-11-24：已读 MRC 源码，补「接入评估」小节——视频链路=app 作 producer→MRC WebRTC 编码→浏览器 viewer（18080）；结论：前端为主（最快 iframe 嵌 viewer.html），前置条件=app 须为 MRC producer、需 adb forward、起流入口在 app 侧 |

*最后更新：2026-12-14 19:44*
<!-- awf:status:end -->
