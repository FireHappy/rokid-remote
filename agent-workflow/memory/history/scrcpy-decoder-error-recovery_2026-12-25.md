# scrcpy 解码器错误自愈后 UI 仍显示「流断开」（DEV-049）· 2026-12-25

## 现象与根因

scrcpy 画面正常出帧，但面板左上角一直显示「流断开，点此重连」。根因：
- `VideoDecoder` error 回调把 `mode` 设为 `error`、`note` 设为「解码失败，正在重建…」，并 `closeDecoder()`/`resetOnKeyRef=true`。
- 下一关键帧在 `onBinary` 重建 decoder 并继续 `drawImage` 出帧，但恢复路径没有任何地方 `setMode('live')`/`setNote('')`；只有 `config` 消息会 setMode('live')。
- overlay 条件 `online && webCodecs && !live && !standby` 因此持续显示。

## 修复

- `lib/client.js` ScreenView effect 增加 `decoderErrorRecovering` / `decoderNoticePending`：
  - `handleDecoderError(error, source)` 统一 error 回调/configure catch/`__rokidForceDecoderError`；校验 `closed` 与当前 decoder 实例归属。
  - 只有当前 decoder 在正常播放态（`!standbyRef && !stoppedRef`）输出首帧时才清重建态并 `setMode('live') + setNote('')`。
  - 所有非 decoder 状态（config/standby/active/server error/end/evicted/open/onclose/cleanup）都清理重建标记；迟到/旧 decoder output 直接丢弃并 close frame，迟到 error 不关闭新 decoder。
  - queueGuard 自动重建提示用 `decoderNoticePending`，新解码器出帧时清除。
  - `__rokidForceDecoderError` 改为走真实 error 路径。
- 测试：`test/client-scrcpy-recovery.test.js` 用 vm + 极简 hooks 挂载真实 ScreenView + 假 WebSocket/VideoDecoder，先复现修复前 overlay 永久流断开，再验证真实 decoder error、第二次错误、旧 decoder 迟到帧、恢复窗口内 evicted、`__rokidForceDecoderError` 自愈后恢复 live 且提示消失。

## 验证

- 修复前复现失败证据：`agent-workflow/memory/cache/DEV-049/repro-before-fix.txt`
- 修复后证据：`agent-workflow/memory/cache/DEV-049/repro-after-fix.txt`
- 根测试 155/155、`check_workflow.sh` 通过；独立复核第一轮 FAIL（迟到 output 覆盖 evicted/ended 状态）→ 修复后第二轮 PASS。
