# rokid-remote-command-center

Rokid Remote Command Center —— DSH 插件：通用命令注册表。

- 侧栏「命令中心」页签：搜索、分组卡片、就地填参数、运行/停止、实时输出、增删改命令。
- agent 工具 `rokid_remote_command`：list 查看注册表，run 运行一条命令并拿输出，status/stop 跟进；
  agent 只能运行注册表里的命令，不能执行任意 shell。
- 数据：`~/.rokid-remote/commands.json`（`ROKID_REMOTE_COMMAND_FILE` 可覆盖）；首次启动用
  `seed/commands.json` 播种（移植自 master_autotest 的 ADB/CMD 33 条）。
- ADB 命令自动在 `adb` 后插入 `-s <serial>`（注册表里有全局 serial 设置）；
  命令模板里的 `{key}` 用参数替换，缺参数会明确报错而不是静默跑错命令。

## 安装

```sh
cd ~/.dsh/profiles/desktop
pnpm add file:/Users/chenlin/Documents/GitHub/rokid-remote/plugins/command-center
```

然后在 DSH 里安装 bundle（或把 `rokid-remote-command-center` 加入 `dsh.profile.bundles`），重启 DSH。
独立安装，不依赖 rokid-remote 主插件。

## 开发生命周期

- 运行：脚本用 `shell: true`，进程组隔离，停止时 SIGTERM → 2s SIGKILL。
- 输出：按行记录，内存里每条运行最多保留 2000 行；运行记录不落盘。
- 安全边界：注册表是信任边界，能改注册表的人等价于能跑这些命令；插件不提供任意命令执行接口。
