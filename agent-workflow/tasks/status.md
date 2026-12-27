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
| dev | DEV-054 | P1 | review | lead | 适配 DSH 0.4.0-rc.1：版本声明 + 宿主 API 核查 + 真实重载验证 |

## 等人拍板

| 工作流 | 任务ID | 优先级 | 状态 | Owner | 任务 |
|--------|--------|--------|------|-------|------|
| dev | DEV-008 | P0 | review | lead | 相机控制器（远程控制链路第一里程碑） |
| dev | DEV-054 | P1 | review | lead | 适配 DSH 0.4.0-rc.1：版本声明 + 宿主 API 核查 + 真实重载验证 |

## 待处理

| 工作流 | 任务ID | 优先级 | 描述 | 登记日期 |
|--------|--------|--------|------|----------|
| dev | DEV-006 | P0 | UXR 测试桥接入 + 侧栏测试模式面板 | 2026-11-23（用户指令：UXR 控制的逻辑和 UI 先不做 → 暂缓回 todo；插件侧实现与 mock 桥测试已就位，恢复时直接验收） |
| dev | DEV-009 | P0 | 交互走 WebSocket 直注 SDK 交互层（不经过 scrcpy 注入） | 2026-11-23：来自用户新指令，先立项待办；交互层注入方式已完成初步勘察（见下），未开工 |

## 最近完成

| 工作流 | 任务ID | 优先级 | 描述 | 完成日期 |
|--------|--------|--------|------|----------|
| dev | DEV-053 | P1 | adb kill-server 卡死占住 5037：adbServerRestart 升级 SIGKILL 僵尸 server + 截断超限日志 | 2026-12-26 |
| dev | DEV-044 | P1 | MRC 本地网络权限失效自愈（跨宿主 failover + 一键修复） | 2026-12-25 |
| dev | DEV-045 | P1 | 发版 v1.7.2（本地网络自愈 + 面板修复） | 2026-12-25 |
| dev | DEV-046 | P1 | adb watchdog 重启 adb server 时不再踢掉其它在线设备 | 2026-12-25 |
| dev | DEV-047 | P1 | scrcpy 独立服务 + active/standby 仲裁 + 修复跨宿主清理互杀 | 2026-12-25 |
| dev | DEV-048 | P1 | 发版 v1.8.0（scrcpy 独立服务 + active/standby 仲裁 + adb/清理修复） | 2026-12-25 |
| dev | DEV-049 | P1 | scrcpy 解码器错误自愈后 UI 仍停在「流断开，点此重连」 | 2026-12-25 |
| dev | DEV-050 | P1 | Rokid Remote 入口图标加入 DSH 左侧栏（sidebar.panellist + main 面板） | 2026-12-25 |

*最后更新：2026-12-27 16:50*
<!-- awf:status:end -->
