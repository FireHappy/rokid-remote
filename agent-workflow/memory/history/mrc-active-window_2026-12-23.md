# MRC 多窗口 active 仲裁（DEV-032）· 2026-12-23

## 目标与规则

用户规则：MRC 单上游（设备侧唯一 WebRTC viewer）只把视频流给激活页面，不给隐藏页面；可见页面即使失焦也不主动断开，只有更高优先级窗口请求流时才让出；优先级：可见且 focused 最高（同一窗口多面板按最近交互），都无焦点时按挂载先后（先来后到）。

## 实现

- **`src/mrc/hub.js`**：
  - `subscribe(serial, conn, presence)` / `updatePresence(serial, conn, presence)` 记录客户端 `presence = { visible, focused, since, interactAt, order }`。
  - `_pickActive(entry)`：过滤 `visible !== false && readyState===1`；`focused` 优先；都 focused 时 `interactAt` 大者优先；再按 `since` 小者（先挂载）；再按 `order`。
  - `_selectActive(entry)`：切换 active 时给所有客户端发 `{type:'state', state:'active'|'standby'}`；新 active 调 `_activateClient` 补发 `config`、冷启动补缓存关键帧、热接入请求 PLI（2s 没到 IDR 回退 pendingKey）。
  - 帧只经 `_sendFrame` 发给 `entry.activeConn`；`_broadcast` 仍发 config/state/error 控制消息。
  - `unsubscribe`：移除 active 后立即从剩余可见客户端选下一个（上游不重建）；无客户端时 `reason === 'hidden'` 立即释放，否则走 90s grace。
  - 旧客户端无 presence 参数默认 `visible:true, focused:true`，单个仍 active。
  - 复核修复：每连接 `awaitKey`（新 active 在拿到本代 IDR 前丢弃 delta）；active 切换 `_requestKeyframe(entry, true)` 绕过 1s 节流；`_resetUpstreamCache` 在上游 rebuilt/closed/失败时清空 `pendingKey/keyAt/lastConfig` 并重置客户端等新 key；全部 visible=false 或 close 无 reason 但 presence.visible=false 也立即释放；fallback 2s 先再 PLI 再回退当前代缓存关键帧。
- **`lib/index.js` `/remote/mrc/stream`**：从 WS URL query 读初始 `visible/focused/since/interactAt` 传给 `mrcHub.subscribe`；WS 文本帧新增 `{type:'presence', ...}` → `mrcHub.updatePresence`；仍保留 `{type:'refresh'}` PLI。
- **`lib/client.js`**：
  - 复核修复：收到 config 一律重建 decoder；`state: active`（从 standby 恢复/重连）重置 decoder+gotKey；隐藏 visibility handler 直接 `ws.close(1000,'hidden')`，cleanup reason 用 `docVisibleRef` 快照兜底；
  - 只要可见（`docVisible`）且 MRC 可用/来源 mrc 就保持 WS；失焦不触发 effect 重建（移除旧 focus effect 的 `setMrcNonce` 重建逻辑）；隐藏才 cleanup close reason `hidden`。
  - 维护 `docVisibleRef/docFocusedRef/mrcSinceRef/mrcInteractAtRef`；`window focus/blur`、`visibilitychange`、面板根 `onPointerDownCapture/onFocusCapture` 都发 `presence`；URL 也带初始 presence，重连时用 `streamUrl()` 取最新值。
  - 处理 `state: active/standby` 切换 `mrcStandby`：standby 不画 canvas，占位「其他窗口正在显示 MRC 画面，切到本窗口后自动接管」；隐藏占位「窗口已隐藏，已暂停 MRC 播放」。
  - 自动起流 tick 只允许 `docVisible && !mrcStandby` 的页面触发；轮询仍可在可见页面进行。
- **测试 `test/mrc-hub.test.js`**：21/21 PASS（含复核补充：active 切换强制 PLI+awaitKey 过滤 delta、上游重建清缓存不补旧 key、visible=false 立即释放、无 reason 但 presence.visible=false 按 hidden 释放）；全套 105/105 + opencode 33/33 通过。复核 PASS（复审附带小修：新上游 connected 强制 PLI 并清 `pliAt`；visibility 先 pushPresence 再 close；补 partial hidden 测试）。
- **文档**：README MRC 激活仲裁说明、CHANGELOG Unreleased Added。

## 注意 / 未覆盖

- 跨宿主进程（DSH 面板 vs OpenCode 独立 host）仍各有各的 MrcHub 单例，无法跨进程仲裁；同设备 MRC 仍只应在一个宿主启用。
- 浏览器/webview 的 `focus/blur` 是否严格等于 OS 系统级焦点依赖宿主；同一页面多面板用交互时间补充，但无法读到 OS 前台应用。
