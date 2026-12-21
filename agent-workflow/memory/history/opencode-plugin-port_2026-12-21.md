# OpenCode 插件移植（opencode-rokid-remote）· 2026-12-21

## 目标与结果

把 Rokid Remote 移植为 OpenCode V2 插件，放在仓库 `opencode/` 子包（独立 `package.json`，DSH 侧不变）：

- 服务端 `opencode/server.mjs`：直接导出 `{ id: 'rokid-remote', setup(ctx) }`（`Plugin.define` 是恒等函数，不必依赖 `@opencode/plugin`），
  在 OpenCode server 进程内启动本机 Web 宿主，注册工具 `rokid_remote` / `rokid_remote_command` 与 RPC `rokid-remote.status`。
- 本机宿主 `lib/local-host.js`：从 `standalone/server.js` 抽出，统一挂 `/remote/*` + 命令中心 `/remote/command/*` + 静态面板；独立 Web 版与 OpenCode 插件共用。
- Desktop GUI `opencode/gui/`（contract `1.22`）：`capabilities = ["embeds", "server-rpc"]`；命令 `/rokid-remote` 打开面板，
  首次渲染 RPC 取宿主地址 → `Embeds.CreateAsync({ url })` → `ui.embed({ embed, w:'full', h:'full', grow:1 })`；失败显示重试 + `System.OpenExternal` 回退。
- 已软链安装：`~/.config/opencode/plugins/opencode-rokid-remote -> 仓库/opencode`，`/api/plugin` 显示 features `{server:true,rpc:true,gui:true}` active。

## 关键坑位（复用价值高）

1. **软链加载时 Bun 保留软链路径解析相对导入**：`opencode/host.mjs` 静态 `import '../lib/local-host.js'` 会报
   `Cannot find module`。必须用 `realpathSync(fileURLToPath(import.meta.url))` 求真实仓库根，再 `await import(pathToFileURL(...))` 动态导入内核。
2. **OpenCode 插件目录自动发现**：`~/.config/opencode/plugins/<dir>` 会同时加载服务端入口与 `./gui-experimental`；`opencode plugin list` 只列 GUI/本地包时以 `/api/plugin` 为准。
3. **RPC HTTP 契约**：`POST /api/rpc/<id>/<method>` 请求体必须是 `{"input": {...}}`（客户端 SDK 自动包）；响应体是 `{"output": {...}}`。
   GUI 侧 `Server.RpcAsync` 的 `res.json` 可能带 `{output}` 包装，解析时兼容两种形态。
4. **工具返回 content**：服务端插件 `editor.add({ name, description, input, execute })`，`execute` 返回 `{ content: string }`；Code Mode 里 `await tools.xxx()` 直接得到该字符串。
   `input` 用普通 JSON Schema 对象即可；`execute` 抛 `Error` 作为工具错误。
5. **多 OpenCode server 共存**：桌面端/CLI 等可能各有 server 进程。**不要跨进程复用宿主**（试点：曾经复用另一位 OpenCode 进程的 45731 宿主，对方退出后本进程宿主与工具全部 502/连接拒绝）。现在每个 server 进程自己持有宿主：首选 45731，占用时只复用「同 pid」宿主（`GET /__rokid-host` 返回 `{name, pid, port}`），否则顺延端口；`server.mjs` 默认 `keepAlive`，插件热重载/location 卸载不关闭宿主与投屏会话；`ensureHost` 单飞防并发 setup 起多个宿主；热重载时动态导入 `lib/local-host.js` 带 `?mtime=` 尝试绕过 Bun 模块缓存（注意：常驻进程内已缓存的旧模块可能仍需重启 OpenCode server 才完全刷新）。
6. **OpenCode Desktop GUI 测试**：`gui/init.js` 保持 CommonJS（子包不要设 `"type":"module"`），服务端用 `.mjs`；单测用 `Module._load` 桩 `@opencode/plugin` / `@opencode/ui`。
7. **面板内嵌地址会变**：host 端口可能随进程变化；GUI RPC 返回的 json 可能带 `{output}` 包装；面板 `onFocus` 会重新询问 RPC 并在 URL 变化时重建 embed（旧面板也能自愈）。
8. **cmd 运行状态枚举**：命令中心 `CommandCenter` 结束状态是 `done`（不是 `completed`）。
9. **显示下拉**：「显示」文字标签也做成按钮可点（之前只有右侧胶囊按钮可点）；已在 Chromium 浏览器实测按钮→菜单→选项链路正常。
10. **独立 Web 面板主题适配**：`standalone/app.css` 变量移到 `:root`，支持 `html[data-theme="dark"]`（OpenCode GUI 传 `?theme=dark|light`，`Theme.Changed` 自动重新导航）与 `@media (prefers-color-scheme: dark)`（独立打开跟随系统）；深色 bg `#151515` / text `#ededed` 对齐 OpenCode 深色主题。已在 Dark 模式截图验证。
11. **OpenCode Desktop `ui.embed` 点击无响应**（两轮用户反馈：显示下拉点不开）：同页面在浏览器页签（Browser 引擎）里 Chromium 实测按钮→菜单→选项正常；说明是 Desktop 嵌入 webview 的输入转发/焦点问题，不是页面逻辑（后端宿主失联问题已在 2fd3845 修掉，主题在 7c18109 适配）。
    → GUI 改为 `Browser.OpenAsync({ url })` 在会话侧栏打开浏览器页签，不再用 `ui.embed`；`capabilities=["embeds","server-rpc"]`，`/rokid-remote` 打开，reload 命令复用/重载已开页签，Browser 不可用回退 `System.OpenExternal`，RPC 失败用 `Toast.Error`。

## 验证

- `node --test "opencode/test/*.test.mjs"`：29/29 PASS（宿主静态/路由/close/复用/端口顺延、工具 18 动作与命令中心、server setup/cleanup、GUI 桩+错误/重试/包装解析、清单）。
- 原有 `node --test "test/*.test.js"`：85/85 PASS；`./agent-workflow/check_workflow.sh` 通过；独立 Web 版 `standalone/server.js` 冒烟通过。
- 实测 live：`opencode api post /api/rpc/rokid-remote/status --data '{"input":{}}'` 返回宿主地址；`tools.rokid_remote({action:'state'})` 返回真实设备状态；`tools.rokid_remote_command({action:'list'})` 可读注册表。

## 待确认

- OpenCode Desktop 窗口内面板的**视觉/内嵌渲染**未人工打开验证（GUI 单测与宿主加载状态已通过）；需人工在会话右侧打开「Rokid Remote」确认 WebCodecs 画面与内嵌窗口交互。
- `~/.config/opencode/plugins/opencode-rokid-remote` 为本机软链，换机器/换目录需按 `opencode/README.md` 重装。
