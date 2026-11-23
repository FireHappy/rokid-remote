# 命令中心插件（orbit-command-center）落地结论 · 2026-11-23

## 目标与结果

把 master_autotest 的「命令可视化」做成独立 DSH 插件，放在本仓库 `plugins/command-center/`：

- 侧栏「命令中心」页签：搜索、分组卡片、就地填参、运行/停止、增量输出、新建/编辑。
- agent 工具 `orbit_command`：`list` / `run` / `status` / `stop`，与 UI 共用一份注册表和同一条执行路径。
- 注册表 `~/.orbit-command/commands.json`（`ORBIT_COMMAND_FILE` 覆盖），首次用 32 条 ADB/CMD 种子播种。
- 已安装进桌面 profile（`pnpm add file:` + bundle `orbit-command-center`），DEV-002 已归档。

## 关键实现细节（复用价值高）

1. **DSH webServer 路由以 path 为 key**：同一路径注册 GET 与 POST 会互相覆盖（先注册的 GET 被后注册的 POST 顶掉，表现为 404/405）。
   → 输出轮询用 `GET /orbit/command/output`，运行用 `POST /orbit/command/run`，不要同路径。
2. **工具注册**：普通对象 `{ name, description, parameters: JSON-Schema, output: { schema, render }, execute }`，
   直接 `ctx.tools.register(tool)`；不需要 `@deepseek-ai/dsh-tools` 依赖，注册失败要 try/catch 降级，不能拖垮插件。
3. **客户端 chunk**：`window.__ModuleLoader__.load({ id: '<包名>', factory })`，槽位注册照抄 `lib/client.js`
   （`ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({...}, Component))`），
   颜色只用 `--dsw-alias-*` 变量，无构建步骤。
4. **ADB serial 注入**：首 token 为 `adb` 且命令里没有 `-s` 才插入；插在 `adb` 之后（`adb -s x shell ...`）。
5. **进程停止**：`spawn(shell:true, detached:true)` 后对进程组 `SIGTERM`，2s 未退再 `SIGKILL`；不要只杀 shell。
6. **数据落盘**：tmp + rename 原子写；JSON 损坏时改名 `.broken-<ts>` 再回退种子，避免用户数据被静默覆盖。
7. **输出模型**：按行累计、带行号游标（`from`/`next`），运行记录只在内存，最多 20 条、单次 2000 行。

## 测试方式

- `test/core.test.js`：占位符/缺参/serial 注入/播种/坏文件回退/CRUD/运行输出/停止，11 例。
- `test/plugin.test.js`：假 ctx 收集 `webServer.register`/`tools.register`/`effect`，起真 http server，
  断言围栏 403、save/run/轮询/serial/工具 list+run+status/delete 全链路，1 例。
- 校验：`cd plugins/command-center && node --check lib/core.js && node --check lib/index.js && node --check client.js && node --test "test/*.test.js"`（12/12 PASS）。

## 待确认

- 侧栏页签的**实机加载**未做可视化验证：本会话的浏览器 carrier（Electron）不可用，`plugin_manager` 只报告 `applied`；
  需要人工在 DSH 窗口里确认「命令中心」页签是否出现（未出现则重启桌面应用再试）。
- 种子里的 CMD 命令（如 logcat 重定向）默认 `cwd=$HOME`，产物会落在 HOME；如需固定目录应在命令里写绝对路径。
