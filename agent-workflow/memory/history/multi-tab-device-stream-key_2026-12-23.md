# 多页签独立设备选择 + 同设备唯一流 key（DEV-034）· 2026-12-23

## 需求

用户：不同页签可以切不同设备；同一个设备的流必须唯一，用 IP 或 SN 管理。

## 实现

- **规范流 key `deviceStreamKey(serial)`**（`src/device.js`）：
  - `ip:port` / `ip:x` → `ip:<ip>`（网络设备按 IP，忽略端口）
  - 其它（USB/本地 serial 即 SN）/ `sn:x` → `sn:<serial>`
  - 幂等，空串返回 `''`。
- **ScrcpyHub**：构造 `keyFor`（`lib/index.js` 传 `deviceStreamKey`）；`entries` 按规范 key 聚合，entry 保留实际 adb serial（无运行会话时按最新可达 raw serial 更新）给 `ScrcpySession`/Display 解析；`ensure/addClient/removeClient/handleClientMessage/stop/reset` 统一 `_key()` 查找。同设备不同 serial 写法共享一条 scrcpy 会话。
- **MRC**：
  - `src/mrc/service.js` WS/`stop`/`refresh` 入口与 `lib/index.js` `/remote/mrc/stream` 宿主代理、嵌入式 hub 分支、refresh/stop、`mrcUserStopped` 闩锁、`mrcStartJobs` 并发键统一用 `deviceStreamKey`；`mrcBase`/服务默认 `resolveBase` 同时识别 `ip:<ip>` 规范 key 与 `ip:port`。
  - 服务/MrcHub 的 entries/租约文件 key 变为 `ip:<ip>` 或 `sn:<serial>`，同设备多页签共享一个 entry/lease/上游，不同设备各自独立。
- **客户端页签隔离**（`lib/client.js`）：
  - `readPanelKey(props)`：优先级 URL `?panel`/`?tab` > props `panelKey/sessionId/scope.sessionId/panelId` > URL `?session=` 兜底。
  - `serialStorageKey(panelKey)`：有作用域写 `rokid-remote:serial:<scope>`（不写共享 legacy key）；无作用域沿用 `rokid-remote:serial`（普通浏览器页签 sessionStorage 按 tab 隔离）；`?serial=` 显式固定优先。
  - DSH better-sidebar 传 `sessionId` prop；原生 slot 包装组件按 sessionId key remount；两个注册路径都能按页签记住各自设备。
  - 导出 `readPanelKey/readPageSerial/savePageSerial/serialStorageKey` 供 vm 单测。

## 验证

- `test/device-key.test.js` 2 例：deviceStreamKey 规则/幂等；ScrcpyHub `_entry` 同 IP 不同端口共享 entry、不同设备独立。
- `test/client-tabs.test.js` 2 例（vm 加载 client chunk）：sessionId/scope 存储隔离不覆盖 legacy；URL ?panel/?serial 优先级。
- `test/mrc-service.test.js` +1 聚合例（同 IP 不同端口共享 1 entry/上游/租约；不同 IP 独立）；原有用例按规范 key 更新。
- 根测试 135/135（含 DEV-035 会话配置用例）通过。

## 注意

- 同一物理设备同时通过 USB SN 与 TCP IP 连接时，按当前规则会分别得到 `sn:` 与 `ip:` 两个 key（按“用 IP 或 SN 管理”二选一，不做跨传输 SN↔IP 反查合并）；如未来需要跨传输强制合并，再用设备 `info.sn` 作为主键并调整多设备假 adb fixture。
- 旧版已写入的 lease 文件名（raw serial）不会被新规范 key 读取；旧服务重启后通常无残留租约。
- 升级兼容：宿主发往独立 MRC 服务的 proxy WS / stop / refresh 仍传**原始 serial**，由新版服务入口统一 `deviceStreamKey` 归一化（避免新宿主 + 旧常驻服务收到 `ip:` key 无法解析）；但旧宿主 + 新服务的跨版本组合及旧 lease 文件仍不共享归属，升级时需重启所有宿主与独立 MRC 服务。
- 复核加固：ScrcpyHub 无运行会话时 `ensure` 用最新 raw serial 覆盖 `entry.serial`，启动失败且无客户端时清理失败 entry；`deviceStreamKey` 处理 `ip:`/`sn:` 空值/空格/端口；客户端 `props.sessionId` 优先于通用 URL `?session=`；README `/remote/connect` 说明同步。
