# Scrcpy Display 跟随误判导致每 6s 重开会话 · 2026-11-24

## 现象

面板「流断开，重连中…」周期性闪烁、画面反复重启；设备上 `dumpsys display` 的虚拟 scrcpy 屏
`mDisplayId` 每 ~6–7s 变一次（实测 320→321→322、338→339→340→341），而目标眼镜屏始终是 171。

## 根因

`lib/index.js` 注入 hub 的 `resolveDisplayId` 返回对象 `{ displays, displayId }`；
`src/scrcpy/hub.js:_reconcileTick` 却直接 `session.displayId === wanted` 比较
（number 171 vs 对象），永远不相等 → 每 2 个 tick（RECONCILE_MS 3s × DISPLAY_SWITCH_STREAK 2 = 6s）
就 `previous.stop()` + `ensure({ displayId: 对象 })`，`ensure` 又因 `Number.isInteger(对象)` 为假而重新解析，
于是会话无限重启。日志形如 `[scrcpy] display 171 → [object Object]，重开会话`。

这是 DEV-007（Display 动态跟随）引入的回归：原有测试的 resolver 只返回数字，未覆盖对象返回值。

## 修复

- `_reconcileTick`：`resolved` 为对象时取 `resolved.displayId`，统一转 `Number` 再比较，
  比较前排除 `null/undefined`（避免 `Number(null)===0` 误判），真正切屏时传 `{ displayId: wantedId }`。
- 回归测试 `test/hub.test.js`：「resolveDisplayId 返回 { displayId, displays } 时不得误判为切屏」，
  60ms reconcile 下 500ms 内只允许一次启动；切到 19 时仍能重开。

## 验证

- `node --check src/scrcpy/hub.js`；`node --test "test/*.test.js"` 37/37 PASS。
- 单元复现：旧代码在第 2 个 tick 即 `stop()` 且 `ensure({displayId: 对象})`，新代码不再触发。

## 部署坑

desktop profile 的 `file:` 依赖在 `node_modules/rokid-remote` 是**硬链接快照**；`pnpm install`
（含 `--force`）不会因源目录内容变化而刷新它。改完插件源码后要么删掉该目录重装，要么手动覆盖改动文件；
运行中的 DSH 仍持有旧模块，必须重启才生效。
