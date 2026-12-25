# MRC 本地网络权限失效自愈（DEV-044）· 2026-12-25

## 现象与根因

OpenCode/DSH App 重启后，长期常驻的后台宿主/MRC 独立服务可能失去 macOS「本地网络」隐私权限：
Node/Bun `fetch` 访问设备 `http://<device>:18080` 报 `EHOSTUNREACH / fetch failed`，而系统
`/usr/bin/curl` 对同一地址仍返回 200。所有客户端共享同一 MRC 服务，只要该服务/宿主失去权限，
DSH/OpenCode 全部面板都会 MRC 不可用；旧服务还会作为孤儿进程一直保留。

## 实现

- **`src/mrc/local-network.js`**：`isLocalNetworkBlockedError`（code/cause/消息识别 EHOSTUNREACH/ENETUNREACH/EHOSTDOWN）+ `probeUrlWithCurl`（macOS `/usr/bin/curl -fsS` 探测）。
- **服务 failover**：
  - `MrcHub` 新增 `onStartError(serial,error)`；上游 start 失败时触发。
  - `src/mrc/service.js` 检测 `onStartError` 为本地网络错误且 curl 探测同一设备 `/status` 可达 → `onLocalNetworkBlocked` 回调（仅触发一次）；新增 token 保护端点 `GET /__rokid-mrc/device-status?serial=`（服务侧 fetch 设备 `/status`，失败返回 `{code:'local-network-blocked'}` 或 `device-status-failed`）。
  - `standalone/mrc-service.js` 传入回调 → 关闭服务并退出（清 registry/lock），让其它健康宿主重新拉起；同时 `ROKID_REMOTE_MRC_PARENT_PID` 监控父宿主，父进程退出时服务退出，避免孤儿残留。
- **宿主侧**：
  - `lib/index.js` `mrcStatus` 遇到本地网络错误时用 curl 探测：curl 可达则标记 `mrcHostNetworkBlocked=true`，优先请求独立服务 `/__rokid-mrc/device-status`（健康服务可用时 `/remote/mrc` 照常返回；否则返回 `code:'local-network-permission'`、`repairAvailable`、带修复提示）。
  - `/remote/mrc/stream` 的 `ensureMrcService({ spawn: !mrcHostNetworkBlocked })`：坏权限宿主不再拉起新的坏服务；若健康宿主已拉起服务则直接复用。
  - 新增 `POST /remote/repair/local-network`（JSON content-type + 仅 blocked 时可用）：detached shell 执行停后台 service（OpenCode 用 `opencode service stop`）、pkill 旧 MRC 服务、osascript 退出并 `open -a` 重开对应 App，恢复权限。
- **客户端**：`/remote/mrc` tick 读取 `repairAvailable`，MRC 错误区显示「一键修复连接」按钮；点击 POST repair route 后显示「正在重启宿主以恢复本地网络权限…」。

## 注意

- `isLocalNetworkBlockedError` 仅在 curl 可达时判定权限问题；设备真的离线/AP 隔离不会误杀服务或显示修复按钮。
- 修复按钮重启 App 会短暂断开当前会话/面板，属于预期；多宿主场景下若 DSH 健康，服务退出后可由 DSH 侧自动重新拉起健康服务。
- 旧版已运行的服务进程没有自愈代码，需要重启一次宿主/服务加载新版。

## 复核加固（第二轮）

- blocked 状态不再陈旧：`mrcStatus` 每次失败先清零 `mrcHostNetworkBlocked`，仅 curl 可达才置 true；记录 `mrcHostPermissionErrorAt`，`/remote/repair/local-network` 仅接受 120s 内新产生的 `local-network-permission` 才执行；客户端 `mrcRepairAvailable` 每次按 payload 重算。
- 权限失效时 `/remote/mrc/start` 直接返回 `code:'local-network-permission'`，不广播/不轮询；客户端 tick 遇该 code 早退、不自动起流、不覆盖为「启动超时」；兼容 `error` 为字符串的错误文本。
- 修复 route 增加 30s 服务端冷却（并发/多面板只执行一次）与 `child.on('error')` 日志；修复脚本直接 `kill <当前宿主 pid>` 再兜底 `opencode service stop`，不依赖 GUI PATH。
- service `device-status` 检测到本机权限失效时也调用 `reportLocalNetworkBlocked`，无上游时同样触发退出 failover。
- `/remote/mrc/stream` 首次连接前做 3s TTL 的可达性/权限探测，避免 blocked 未写入就 spawn 坏服务；内嵌 `mrcHub` 补 `onStartError` 更新 blocked 标志。
- README 重复 line 清理；提示文案按 `repairAvailable` 区分是否显示“一键修复连接”。
