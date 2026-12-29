# 页签切回黑一下：后台宽限内保留 active（DEV-057）· 2026-12-29

## 需求

用户：不是说 5 分钟不关吗，切页签回来画面会黑一下。

## 根因

- 5 分钟后台宽限只在 Hub 侧按 presence 做了「不立刻释放上游/会话」，但客户端 hidden 时仍 close MRC WS、按 docVisible 卸载 canvas → 切回要重建 WS/解码器/画布等新关键帧，画面黑一下。
- Hub `_selectActive` 在「无可见客户端」时把 activeConn 置 null 并向连接发 `state standby`，客户端收到 standby 就 closeDecoder；切回再发 config + 等新 IDR。

## 实现

- `lib/client.js`：MRC hidden 只上报 presence（不 close WS）；WS effect 不再依赖 docVisible；canvas 常驻（`docActive` 去掉）；恢复可见且 WS 已断 → 立即 wake（主线程 `mrcWakeRef`，worker 走 presence 消息 `!wasVisible && readyState===3` → connect()）。
- `src/mrc/hub.js`：`_pickActive` 无可见客户端时回退 activeConn；`_selectActive` 全部隐藏且租约 owner 本地 → 保留 active/租约 early return；`_leaseTick` hidden-keep 续租；`updatePresence` 不再 hidden 释放租约；外部 owner（claim）仍走 standby + suspendForLease。
- `src/scrcpy/hub.js`：同样在 `_selectActive` 全隐藏 early return；`updatePresence` 不再 `_applyActive(entry,null)` 全隐藏时；`_stopSessionForBackground` 宽限到期只停会话保留 entry/隐藏 WS。
- 宽限到期（bgGraceMs）行为不变：MRC `_release` 删 entry；scrcpy 停会话保留 entry；恢复可见会重新起会话/上游。

## 复核修复（两次 FAIL → PASS）

- F1：scrcpy 宽限到期（`_stopSessionForBackground` → `_clearLeaseTimer`）后同一隐藏 WS 复活 → `updatePresence` → 重新起会话，但 `_ensureLeaseTimer` 只在 addClient 调用 → 租约不再续租 → TTL 过期后外部 claim 不让出（双 viewer）。修：`updatePresence` 末尾 `if (this.lease && entry.clients.size > 0) this._ensureLeaseTimer(entry)`。
- N1：MRC 主线程重连的旧 socket `onclose` 竞态（`connect` 共享闭包 `ws`，wake 在 CLOSING 窗口建新 socket 后旧 onclose 把 ws 置空 → 再次 schedule 生成第三条）；修：connect 用局部 `sock`，各 handler 先 `if (ws !== sock) return`，onclose 才 `ws=null` 并 schedule。
- N1-R1（我引入的回归）：改用 `sock` 后忘了 `let sock = null` → strict 模式 `ReferenceError: sock is not defined` 被 try/catch 吞 → 每 300ms 重试必失败、主线程 MRC 永久黑屏。修：MRC effect 作用域 `let ws = null` 下补 `let sock = null`。**教训：`node --check` 查不出未声明变量，要加 eslint no-undef 检查**：
  `npx --yes eslint@8 lib/client.js --no-eslintrc --env browser,es2022 --parser-options ecmaVersion:2022 --global VideoDecoder --global EncodedVideoChunk --rule '{"no-undef":"error"}'`
- 顺手修：`refreshState` catch 残留 `setOnline(false)`（online 已是派生值）→ 删除。

## 验证

- 全量 186/186 通过（原 183 + 3 新测试）：MRC/scrcpy 两个 Hub 的「全部隐藏保留租约期间外部 claim → 立即让出/standby」、scrcpy「宽限到期后同 WS 复活 → 租约心跳重新武装（续租 + 外部 claim 立即让出）」。
- 独立复核 subagent 两次 FAIL 后 PASS（探针：复活 +750ms lease 仍 DSH:1:a；外部 claim +120ms sessionRunning=false/standby=1）。
- awf merge 时遇到 kit 模板漂移（README.md / AGENTS.md.tmpl）导致 awf check FAIL：从 `~/.agents/skills/agent-workflow-scaffold/templates/` 同步 2 个副本 + `awf bootstrap` 刷新 AGENTS.md 区块（commit 4dcf9da），再 merge 成功（a739bfa）。

## 注意

- 客户端 visibility/wake/worker presence 重连逻辑暂无自动化测试（需要 vm/React 假实现），已记在任务块。
- 文档/注释有几处仍写「hidden 立即释放」的过时说明（lib/client.js 旧注释）。
