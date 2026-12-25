# scrcpy 独立服务 + active/standby 仲裁（DEV-047）· 2026-12-25

## 背景

多面板反馈 scrcpy 流反复断开重连；设备端 `scrcpy server` 被宿主反复拉起。旧 `ScrcpySession._start()` 每次启动都会：
- `ps ... | kill -9` 设备上全部 `com.genymobile.scrcpy.Server`
- `adb forward --remove` 全部 `localabstract:scrcpy_*`
- 启动时异步 `find /data/local/tmp -name 'scrcpy-server-*' -delete` 其它版本
- 会话结束 `rm -f` 固定名共享 jar

跨宿主（OpenCode / DSH）或并发启动时互相杀掉正在使用的 server/forward/jar，形成断线重连循环。同时 scrcpy 只有宿主内 `ScrcpyHub` 单上游广播，跨宿主无全局仲裁，且同宿主每个窗口也各自解码。

## 实现

- **止血**：`src/scrcpy/session.js` 的残留 server/forward/jar 清理全部默认关闭，仅显式 `cleanupStale: true` 执行；正常 stop 只释放自己的 socket/forward/进程，固定名 `scrcpy-server-<ver>` jar 由下次 push 原子覆盖（不 rm），避免停旧会话删掉新会话 jar。
- **独立服务**：
  - `src/scrcpy/service.js`：本机唯一 scrcpy gateway，持有 `ScrcpyHub`；registry `<配置目录>/scrcpy-service.json`（0600，随机 token，`x-rokid-scrcpy-token` 或 `?token=` 鉴权；health 公开），默认端口 45740；HTTP `/__rokid-scrcpy/{health,state,stop,refresh,touch}` 与 WS `/remote/stream`；WS 透传 `displayId/session/maxSize/bitRate/maxFps` 与 presence 身份。
  - `standalone/scrcpy-service.js`：独立入口（lock + pid 检测、registry 去重、父宿主退出时若仍有其它宿主客户端在线则保留，最后一个客户端离开再退出）；必须注入 `resolveDisplayId`（`displayList` + 配置偏好，返回 displays 供 crop）与 `resolveTransport`（config `scrcpyTransport`），否则默认 standalone 路径会丢 Display 跟随/眼镜裁左眼/direct。
  - `src/scrcpy/service-client.js`：env URL 或 registry 发现（registry 分支也要 `checkScrcpyServiceAuth` token 验证，失败 fail-open）、按需 detached 拉起、stop/refresh/touch/state 辅助、宿主代理 WS URL 构造；`ROKID_REMOTE_SCRCPY_SERVICE=0` 关闭独立服务回退内嵌。
- **active/standby + 抢占租约**：
  - `ScrcpyHub` 在 `lease` 或 `activeArbitration=true` 时进入 active 模式；复用 `MrcLease` 但独立目录 `scrcpy-leases/`、独立 TTL env `ROKID_REMOTE_SCRCPY_LEASE_TTL_MS`，lease key 用规范设备 key（`ip:<ip>`/`sn:<serial>`）。
  - presence `{visible, focused, since, interactAt}`：focused 可抢占，失焦保留，隐藏/断开释放；外部租约占位本地停会话、全部 standby，租约释放/过期本地接手。
  - 只有 active 收帧；新 active/新会话/display 重开发送 config 时必须 `needsParams=true`，关键帧前丢弃 delta；standby 保持 WS 收 `state:standby`。
  - 所有客户端不可见/只剩隐藏客户端/maxClients 驱逐 active 且无可见客户端时立即停会话，不让设备空跑；零客户端宽限期沿用 20s。
  - `handleClientMessage` active 模式校验发送方 conn/ownerId 必须是 active；standby 不能注入触摸。
  - `_reconcileTick` await `resolveDisplay` 后校验 entry/session 仍有效，防竞态误停新会话。
- **宿主接线 `lib/index.js`**：`/remote/stream` 优先代理到独立服务（control 指令在宿主本地处理，其余 presence/touch/refresh/帧透传），失败 fail-open 回退内嵌 Hub；`/remote/control` 触摸按连接顺序转服务 HTTP（带 ownerId）或本地 Hub；`/remote/scrcpy` 服务状态合并；`/remote/scrcpy/stop|refresh`、`/remote/display` 同步服务与本地 Hub；`/remote/mrc/*` 完全不动，MRC 与 scrcpy 各自独立服务/registry/端口/租约/停止，**同设备可同时开启，互不排斥**。
- **客户端 `lib/client.js`**：ScreenView 维护 presence 身份与时间（focus/blur/visibility/pointerdown capture），WS query + `presence` 消息上报；处理 `state:active|standby`：standby 关闭解码器、显示占位、不因 watchdog 断链，切回 active/config 刷新 `lastFrameRef` 并等关键帧；`/remote/control` 带 `clientId`。

## 复核中发现并修复的坑

1. standby 超过 6s 后切回 active，config/state active 必须刷新 `lastFrameRef`，否则 2s watchdog 会按旧帧时间误断链。
2. standalone 服务不能只 `createScrcpyService({log,port})`；必须注入 Display/transport 解析，否则生产默认路径丢 Display 跟随、眼镜裁左眼、direct。
3. 新会话 config 要重置 `needsParams`，只清 `lastConfig` 不够；旧 active 在旧会话收过 key 后会放行新会话 delta。
4. `addClient` 在 active 模式下也要处理「无 active / 全是隐藏客户端」路径，否则 maxClients 驱逐或宽限期隐藏接入会留下 session 空转。
5. touch 注入必须校验发送方 ownerId，不能只看「entry 有 active」；控制 WS 需带 clientId 并与流 WS 的 participant 对齐。
6. 固定名共享 jar 不能 stop 时删除/启动时删其它版本，否则重连/多版本仍互删。
7. registry 发现只做 health 不够，token 不一致要 fail-open 内嵌 Hub。
8. `_reconcileTick` await 后要重新校验 entry/session。

## 验证

- 根测试 153/153、opencode 35/35、`node --check` 7 文件、`awf verify DEV-047` PASS、`check_workflow.sh` 通过。
- 独立复核第一轮 FAIL → 修复全部 H/M + L → 第二轮 PASS（含 /tmp 最小复现 A-E）。
- 新增 `test/scrcpy-service.test.js`：双宿主 active/standby/lease、隐藏/驱逐停会话、display 重开等关键帧、touch owner 校验、token 鉴权/refresh/touch/stop、宿主代理/displayId 透传、standalone 默认路径 Display/crop、registry wrong token fail-open、MRC+scrcpy 同设备共存。

## 已知边界

- 旧前端若不刷新、`/remote/control` 不带 clientId，active 模式下 touch 会被拒；刷新页面/重启宿主加载新前端即可。
- 跨机器（两台电脑连同一台设备）仍不在租约/服务协调范围。
