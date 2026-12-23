# MRC 独立本地服务 + 抢占式租约（DEV-033）· 2026-12-23

## 背景

DEV-032 只解决了单宿主进程内多窗口 active 仲裁。DSH 与 OpenCode 是两个独立宿主进程，各自 `new MrcHub()` + 各自建 WebRTC 上游；设备侧 mrc-server `maxViewers=1`，会互相 takeover。用户决定：做成**独立服务 + 抢占式租约**，聚焦者可直接抢占，失焦方无竞争时不断流。

## 架构与实现

- **独立服务 `src/mrc/service.js` + `standalone/mrc-service.js`**
  - 本机唯一 MRC gateway 进程，持有 `MrcHub`（每 serial 一路 WebRTC 上游）与 `MrcLease`。
  - 路由：`GET /__rokid-mrc/health`、`GET /__rokid-mrc/state`、`POST /__rokid-mrc/stop {serial, reason}`、`POST /__rokid-mrc/refresh {serial}`（PLI）、WS `/remote/mrc/stream?serial=&visible=&focused=&since=&interactAt=&clientId=&app=&participant=&pid=`。
  - registry：`<配置目录>/mrc-service.json`（配置目录 = `path.dirname(configPath())`，测试由 `ROKID_REMOTE_CONFIG` 隔离；0600，含随机鉴权 token），原子写 tmp+rename；端口默认 45739，占用且已有健康服务则退出，否则回退临时端口。
  - 独立入口用 `mrc-service.lock`（tmp 写完整 JSON 后 `linkSync` 原子创建 + pid 存活检查；持锁进程存活直接 busy exit 0）防并发重复起；SIGINT/SIGTERM 时 `hub.dispose` + 清 registry/lock。
  - `options.createUpstream/resolveBase/port=0/writeRegistry` 供测试注入 fake upstream 与隔离目录。
- **发现 / 按需拉起 / 宿主代理 `src/mrc/service-client.js`**
  - `discoverMrcService()`：`ROKID_REMOTE_MRC_SERVICE_URL` 优先（health + 带 token 探测 `/__rokid-mrc/state`，缺/错 token 视为不可用不 spawn）；否则读 registry + `/__rokid-mrc/health`（失败重试一次，仅 pid 死亡且内容匹配才清陈旧 registry）。
  - `ensureMrcService()`：无健康服务时 detached spawn `node standalone/mrc-service.js`（env 带 `ROKID_REMOTE_CONFIG`、`ROKID_REMOTE_APP`），轮询 registry 最多 ~4-5s；失败返回 null 让宿主 fail-open 回退内嵌 `MrcHub`。`ROKID_REMOTE_MRC_SERVICE=0` 强制关闭独立服务与租约（旧单进程模式）。进程内 single-flight 防并发 spawn。
  - `appLabel()`：`ROKID_REMOTE_APP` → `.app/Contents/` 包名（DSH 为 DeepSeek Harness）→ 进程名推断；`participantId()` = `${app}:${pid}`。`opencode/server.mjs` 顶层 `process.env.ROKID_REMOTE_APP ||= 'OpenCode'`。
  - `buildServiceStreamUrl(serviceUrl, panelUrl, ids)` 显式 set 宿主解析后的 `serial`，删除面板可控的 `ownerId/token`，补 `clientId/app/participant/pid` 与服务 token 指向服务 WS。
  - `mrcControlTarget()` 从 env URL/registry 取控制目标（不经健康探测）；`stopMrcService` / `refreshMrcService` 带 `x-rokid-mrc-token` 调服务 HTTP 控制端点。
- **抢占式租约 `src/mrc/lease.js`**
  - `MrcLease`: 文件 `<配置目录>/mrc-leases/<safe serial>.json`（0600）；`claim` 直接覆盖（抢占）、`renew` 仅 owner 且允许过期瞬时自愈、`release` 仅 owner、`read` 过期视为无主但不删文件（避免 TOCTOU）；claim/renew/release 用 `.lock` 锁文件（tmp+link 原子创建、rename 核对 token 清陈旧锁，等锁超时抛错绝不无锁执行）串行化，原子写 tmp+rename；TTL 默认 5s（`ROKID_REMOTE_MRC_LEASE_TTL_MS`，非法值回退默认），同步 fs 便于 Hub 同步仲裁。
  - owner = `{ id: participant:clientId, app, pid, clientId }`。
- **`src/mrc/hub.js` 租约集成（可选 `opts.lease`，默认 null 保持旧测试行为）**
  - subscribe：生成 `conn.ownerId = participant:clientId`；`_maybePreemptLease(entry, conn)`：从可见 focused 客户端按 interactAt 降序/since/order 取最优，若与当前租约 owner 不同则 `claim` 覆盖抢占；已是 owner 不重复写盘（心跳续租在 `_leaseTick`，默认 500ms）。
  - `_selectActive` 的 lease 分支：租约 owner 是本连接且可见 → active（失焦也保留）；owner 连接仍在但不可见 → 释放租约再选下一个；租约 owner 不是本地已知连接（外部宿主）→ `_applyActive(null)` 全部 standby + `_suspendForLease` 停本地上游清缓存并抑制 `_start`（`_start` 守卫：无 activeConn 或租约 owner 不匹配直接 return）。`_suspendForLease` 递增 `startRun` 并清 `starting`，作废悬挂中的 `upstream.start()`；`_start` finally 仅在 run 未被作废时清 starting，必要时兜底 `_ensureStarted`。
  - 无有效租约时按 focused/interactAt/since 选 active 并代其 claim；`_leaseTick` 负责续租、外部租约抢占时让出、外部租约释放/过期后本地接手并 `_ensureStarted`。
  - `updatePresence`：`visible=false` 且自己是 owner → release 租约；`focused=true` 且可见 → `_maybePreemptLease`；全不可见仍立即 `_release('hidden')`。
  - `unsubscribe`：owner 断开先 release 租约，剩余客户端立即接手；零客户端进入旧 hidden/grace 逻辑，若仍保留上游则保留 leaseTimer 监测外部抢占；`_release` 先清 release/retry timer、带 entry 身份保护删除 map、清 leaseTimer + release 本地租约。
- **`lib/index.js` 接线**
  - `mrcHub` 构造带 `lease: new MrcLease({dir: mrcLeaseDir()})` 与 `participant`（`ROKID_REMOTE_MRC_SERVICE=0` 时为旧行为）。
  - `/remote/mrc/stream` 校验 serial/capabilities/base/userStopped 后：`ensureMrcService()` 成功 → `proxyMrcStreamToService` 升级面板 WS，同时 `new WebSocket(serviceWsUrl)` 连服务；面板→服务文本控制排队/透传，服务→面板文本/二进制原样转发；面板关闭把 close reason（如 `hidden`）透传给服务用于立即释放；服务关闭透传 reason/state 给面板。
  - `/remote/mrc/stop` 用 `mrcControlTarget` + `stopMrcService(token)` 再停本地 hub；`/remote/refresh` 对服务带 token 发 refresh（PLI），仅确认成功才计入 reset。
  - 服务发现失败/无全局 WebSocket/env 服务失效 fail-open 走内嵌 mrcHub 分支，presence 额外带 `clientId/app/participant/pid`；代理收到服务 `state:connected`（1s 节流）调用 `kickReconnect()` 补偿 adb 重连。
- **`lib/client.js`**
  - 每个面板实例稳定 `mrcClientIdRef`（crypto.randomUUID 兜底随机串）加入 WS query。
  - `mrcInteractAtRef` 初始为挂载时间；`window focus` 时刷新 `Date.now()` 再 `pushPresence`，保证新聚焦窗口/被抢占后反抢在 interactAt 上更高。
  - standby 占位文案改为「其他窗口/应用正在显示 MRC 画面，切到本窗口后自动接管」。

## 验证

- 新增 `test/mrc-lease.test.js` 4 例（claim/覆盖、TTL/renew/release、安全文件名、陈旧锁清理+超时抛错）。
- `test/mrc-hub.test.js` 28 例，其中租约相关 6 例（focused 抢占/失焦保留/反抢、owner 隐藏断开交接+释放、外部租约让出与自动接手、starting 悬挂抢占自愈、宽限期外部抢占释放、宽限期 lease-lost 后重订阅防旧 timer 误删、心跳续租/TTL 过期接手）。
- 新增 `test/mrc-service.test.js` 8 例（双宿主 WS 经服务抢占/standby/隐藏交接/lease 文件/grace 释放；HTTP refresh/stop+token 鉴权/未授权 WS；env 缺/错 token fail-open；env 死服务 fail-open；ROKID_REMOTE_MRC_SERVICE=0；package files 含 standalone；detached spawn+registry 复用；local-host 宿主代理转发+省略 serial+presence 身份+hidden 透传）。
- 根测试 124/124，opencode 33/33，node --check 全通过。

## 注意 / 已知边界

- 本机独立服务由第一个需要的宿主按需 detached 拉起（不随宿主退出）；空闲进程常驻，无客户端后 Hub 会按 grace 释放上游，但服务进程本身不自动退出。
- 跨机器（两台电脑连同一台设备）不覆盖：租约与 registry 都是本机 `~/.rokid-remote/`。
- 宿主代理依赖 Node/浏览器全局 `WebSocket`（Node 22+ / Bun 自带），无额外 ws 依赖。
- 独立服务与进程内回退 Hub 共用同一 lease 目录与 ownerId 规则；回退模式下通过 lease 心跳（默认 500ms）发现并被外部抢占，可能有最多一个心跳周期的上游重叠。
- `ROKID_REMOTE_MRC_SERVICE=0` 回退旧单进程行为（不启服务、不启用租约）。

## 复核加固（第一轮 CHANGES_REQUIRED）

- **starting 抢占自愈**：`_start` 用 `startRun` 代际，`_suspendForLease` 作废悬挂 start；`_ensureStarted` 在 `_leaseTick`/`_start` finally 兜底，避免 active 无上游。
- **零客户端宽限期**：`unsubscribe` 在仍有上游时保留租约监测定时器；`_leaseTick` 发现外部租约立即 `_release('lease-lost')`，避免设备双 viewer。
- **发布**：`package.json` files 加 `standalone`；`launchDetached` 启动前检查脚本存在并快速失败。
- **安全**：服务生成随机 token 写入 0600 registry；控制端点和 WS 升级校验 token（health 公开）；Hub/服务忽略客户端 `ownerId`，强制 `participant:clientId`；非回环 host 警告。
- **锁与 registry**：standalone 锁先写 tmp 再 link 原子创建；持锁 pid 存活直接退出不抢锁；非 EEXIST/重试耗尽退 1；discover 健康探测重试一次，仅 pid 死亡才清 registry。
- **代理/控制**：代理显式设置解析后的 serial、清理 ownerId/token；无全局 WebSocket 或 env URL 失效 fail-open 回退内嵌 Hub；stop/refresh 走 `mrcControlTarget`（不依赖健康探测）带 token，refresh 成功才计入 reset；保留 close code/reason、send/error/onopen 守卫、`socket.destroyed` 检查与 ws.js 握手写入保护；服务 `state: connected` 通知宿主 `kickReconnect` 补偿 adb 重连。
- **租约文件**：TTL 非法值兜底；目录锁防 claim/release/read TOCTOU；`read` 不删过期文件，同 owner 过期可 renew 自愈。
- **测试**：补 starting 抢占自愈、宽限期外部抢占释放、心跳/TTL 过期接手、token 鉴权/未授权 WS、env 死服务 fail-open、package files、代理省略 serial 等用例。

## 复核加固（第二轮 CHANGES_REQUIRED）

- **宽限期 lease-lost 误删新 entry**：`_release` 开头 `_clearTimer(entry)` 清 release/retry timer；仅当 `entries.get(serial) === entry` 才删除 map；`_scheduleRelease`/`_scheduleRetry`/`_leaseTick` 回调增加 entry 身份保护；新增 grace lease-lost → 重订阅 → 等待超过旧 graceMs 后新 entry/上游/租约存活测试。
- **租约锁超时不得无锁执行**：`_withLock` 改为 `.lock` 锁文件（tmp+link 原子创建），等锁超时抛 `mrc-lease-lock-timeout`，非 EEXIST 直接抛出；陈旧锁 rename 后比对 token，避免误删刚建立的新锁；新增陈旧锁清理 + 活跃锁超时抛错测试。
- **env 服务 token 校验**：`discoverMrcService` 对 env URL 先 health 再带 token 探测 `/__rokid-mrc/state`（`checkMrcServiceAuth`），缺/错 token 返回 null → 宿主 fail-open 内嵌 Hub；新增对应测试。
- **文档同步**：本节与前文架构段、验证计数已同步更新。
