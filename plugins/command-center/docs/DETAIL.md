# 命令中心（rokid-remote-command-center）

## 它解决什么

团队里大量「通用命令」散落在 Wiki、聊天记录和 master 自动化测试工具里：adb 安装 APK、
抓日志、拉截图、改属性、跑 benchmark。命令中心的思路是把它们收进一份可查询的注册表，
开发者从侧栏可视化运行，agent 通过工具运行同一份命令——不用再让 agent 每次现拼 shell。

## 数据结构

`~/.rokid-remote/commands.json`：

```json
{
  "version": 1,
  "serial": "192.168.4.173:5555",
  "commands": [
    {
      "id": "uuid",
      "name": "安装 APK",
      "type": "ADB",
      "command": "adb install -r {apk_path}",
      "params": { "apk_path": "" },
      "description": "覆盖安装调试包",
      "group": "ADB"
    }
  ]
}
```

- `type=ADB`：命令首个 token 是 `adb` 且没写 `-s` 时，自动插入 `-s <serial>`。
- 模板 `{key}`：运行时用 params 替换；`{serial}` 特殊键直接替换为全局 serial。
- 缺参数（模板里有、params 里没有、也没传）会报 `missing-param`，避免跑出一条错误命令。

## 侧栏页签

- 搜索（名称/命令/分组/说明/类型）、分组网格、类型徽标（ADB / CMD）。
- 卡片内就地改参数后「运行」；运行中的命令卡片按钮变「停止」。
- 底部运行面板轮询增量输出，按流区分 stdout/stderr 颜色，跑完显示 exit code。
- 新建/编辑对话框：名称、类型、分组、命令模板、参数（每行 `key=value`）、说明。

## agent 工具 rokid_remote_command

| 参数 | 说明 |
|------|------|
| `action` | `list` / `run` / `status` / `stop`（必填） |
| `id` | run 时的命令 id（list 输出里有） |
| `params` | 覆盖默认参数的对象 |
| `run_id` | status/stop 时的运行 id（run 返回里有） |
| `wait_seconds` | run 等待秒数，默认 20，0 表示立即返回 |
| `from` | status 的输出游标（上次返回的 next） |

示例：`rokid_remote_command {action:"list"}` → `rokid_remote_command {action:"run", id:"…", params:{apk_path:"/tmp/app.apk"}}`。

## 边界

- 注册表是信任边界：能编辑注册表的人等价于能执行这些命令；插件不暴露任意 shell 执行接口。
- 运行记录只在内存（重启清空），注册表才落盘。
- 目前只支持 ADB / CMD 两类；master 的 PYTHON/API 类型依赖其内部工具链，未移植。
