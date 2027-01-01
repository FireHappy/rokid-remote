# 全局状态摘要

<!-- awf:status:begin -->
> 本区块由 `awf task status` 生成，请勿手改。
> 数据来源：`tasks/<type>/<ID>.md`（单任务文件；todo/current/done README 为检索视图）。

## 当前进行中

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| task | DEV-058 | P1 | running | 维护 Rokid Remote（DSH 插件）：scrcpy 投屏、设备输入注入、UXR 测试桥与相机父级控制 | 移除左侧栏全局面板入口（Rokid Remote 不再出现在侧栏更多菜单） |
| dev | DEV-008 | P0 | review | lead | 相机控制器（远程控制链路第一里程碑） |
| dev | DEV-012 | P2 | active | lead | 原生共享纹理解码（IOSurface 零拷贝，多窗口共用一个解码结果） |
| dev | DEV-031 | P1 | active | lead | 回退 DEV-030 性能优化并定位投屏不稳定根因 |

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
| dev | DEV-057 | P1 | 页签切回黑一下：后台宽限期内保持 active 流（MRC 客户端隐藏不再断 WS，Hub 保留 active） | 2026-12-29 |
| dev | DEV-056 | P1 | adb 掉线自愈同步：3 秒探针 + TCP 探活 + 最多 3 轮清理重启重连 | 2026-12-29 |
| dev | DEV-055 | P1 | 后台宽限：MRC/scrcpy 窗口隐藏后保留 5 分钟上游 + 被 focused 抢占即让出；MrcLease 更名 DeviceLease | 2026-12-29 |
| dev | DEV-054 | P1 | 适配 DSH 0.4.0-rc.1：版本声明 + 宿主 API 核查 + 真实重载验证 | 2026-12-27 |
| dev | DEV-053 | P1 | adb kill-server 卡死占住 5037：adbServerRestart 升级 SIGKILL 僵尸 server + 截断超限日志 | 2026-12-26 |
| dev | DEV-052 | P1 | 发版 v1.9.0（DSH 会话头图标入口 + 左侧栏入口 + 解码器自愈修复） | 2026-12-25 |
| dev | DEV-051 | P1 | 会话头 utilities 图标行缺少 Rokid Remote 入口（DEV-050 目标面误判） | 2026-12-25 |
| dev | DEV-050 | P1 | Rokid Remote 入口图标加入 DSH 左侧栏（sidebar.panellist + main 面板） | 2026-12-25 |

*最后更新：2027-01-01 09:56*
<!-- awf:status:end -->
