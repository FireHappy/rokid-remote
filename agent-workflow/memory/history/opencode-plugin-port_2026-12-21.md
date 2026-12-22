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
10. **DSH 同步结果（2026-12-22）**：DSH 可直接用到的移植优化只有共享 `lib/client.js` 的显示标签点击区（profile link 已生效）。另把 OpenCode 新增的 `rokid_remote` 工具同步到 DSH：`lib/remote-tool.js`（纯工具定义）+ `lib/index.js` 捕获 `registerRoute` 的 handler 到 `localRoutes`，`invokeRoute` 合成 req/res 进程内调用（`localInvokeDepth` 让 fence 放行），`ctx.tools.register` 注册；root 插件 `inject` 加 `'tools'`。测试 `test/remote-tool.test.js`（5 例）覆盖映射/错误/截屏/假 adb 集成；根测试 90/90 PASS。OpenCode 专属优化（host.mjs 生命周期、GUI embed、主题 CSS、RPC）不适用于 DSH。
11. **OpenCode Desktop `ui.embed` 点击无响应**（多轮用户反馈：显示下拉点不开）：同页面在浏览器页签（Browser 引擎）里 Chromium 实测按钮→菜单→选项正常。排除页面逻辑与后端失联（后端宿主已按进程保活），怀疑是内嵌 surface 的 viewport/命中区域不一致（最初用 props.width/height 兜底 480×640 创建，可能和实际面板尺寸不同）。
    → 2026-12-21 最终按用户要求保留侧栏逻辑：恢复 `ui.embed` 面板，不再开 Browser 页签（中间版本 d3a3dd9 曾改为 Browser 页签、e4c61ce 曾做启动器入口，均被用户否决）。
    → 修复尝试 1（a7a0bfe）：等 props 宽高、embed 直接根节点、尺寸变化重建——用户反馈按钮仍无法点击。
    → 最终方案（0.1.3）：查看 OpenCode Desktop 源码（plugin_host/native/embeds/view.rs）和已发布可交互插件 hermes-panel（opencode-hermes-panel）后发现：
        1) `ui.embed` 在 plugin 的 AddPanel（会话侧栏页签）里输入不工作；hermes-panel 是把 `ui.embed` 放进 **`window.right` 槽位的自定义右侧 dock**（外加 `window.overlay` 竖排标签），工作正常。
        2) embed 节点要有稳定 `key`（如 `"rokid-embed"`），渲染树**不要**包 `view.Memo`；`Embeds.CreateAsync` **不传 width/height**（源码默认 640×420 后由 viewport 同步按实际布局自动 resize，传错反而导致坐标/布局不一致）。
        3) 打开面板和窗口重新可见后要调用 `Layout.Focus("rokid-embed")`（focused_embed_tab 焦点集成）。
       → 0.1.3 曾重写为 hermes-panel 同款 window.right 自定义 dock + overlay 标签，但用户希望回到原来的会话侧栏面板（AddPanel）。
       → 0.1.4：回到 AddPanel 会话侧栏页签，但保留 hermes-panel 的可交互写法（embed 带 key "rokid-embed"、不包 view.Memo、CreateAsync 不传固定宽高、面板激活/打开/Layout.Focus）；移除 window.right/window.overlay 槽位。待用户 Reload GUI 插件验证 AddPanel 内点击是否恢复。若仍不行，说明 AddPanel 容器本身屏蔽 ui.embed 输入，下一步考虑原生控件/其他方案。

## 验证

- `node --test "opencode/test/*.test.mjs"`：29/29 PASS（宿主静态/路由/close/复用/端口顺延、工具 18 动作与命令中心、server setup/cleanup、GUI 桩+错误/重试/包装解析、清单）。
- 原有 `node --test "test/*.test.js"`：85/85 PASS；`./agent-workflow/check_workflow.sh` 通过；独立 Web 版 `standalone/server.js` 冒烟通过。
- 实测 live：`opencode api post /api/rpc/rokid-remote/status --data '{"input":{}}'` 返回宿主地址；`tools.rokid_remote({action:'state'})` 返回真实设备状态；`tools.rokid_remote_command({action:'list'})` 可读注册表。

## 待确认

- OpenCode Desktop 窗口内面板的**视觉/内嵌渲染**未人工打开验证（GUI 单测与宿主加载状态已通过）；需人工在会话右侧打开「Rokid Remote」确认 WebCodecs 画面与内嵌窗口交互。
- `~/.config/opencode/plugins/opencode-rokid-remote` 为本机软链，换机器/换目录需按 `opencode/README.md` 重装。
