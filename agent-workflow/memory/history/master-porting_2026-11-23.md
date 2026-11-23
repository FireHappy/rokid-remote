# master 设备/投屏模块移植为 DSH 插件

- 背景：把 `master_autotest`（PySide6）的 device + scrcpy 模块移植进 orbit-uxr（DSH 插件），对应 [DEV-001]。
- 结论 / 技术决策：
  - 设备层沿用 adb 直连：一次 `getprop`（`[key]: [value]` 行解析）+ `wm size` + `dumpsys display`，不再引入 adbutils；显示选择逻辑对齐 master「取面积最大的 Display」。
  - 投屏沿用已有 scrcpy 3.x 直连协议，只补 `display_id=` server 参数与 hub 的「displayId 变化即停旧会话」；不引入 myscrcpy。
  - 配置持久化落在 `~/.orbit-uxr/config.json`（`serial/host/port/displayId`，`ORBIT_CONFIG` 可覆盖，测试注入用）；10s 重连只处理含 `:` 的 TCP serial，避免 USB 设备被反复 connect。
  - 截屏/录屏放浏览器侧：canvas `toBlob` 出 PNG；`captureStream + MediaRecorder` 出 WebM（非 MP4），勾「仅左半」用离屏 canvas 裁 `w/2` 对齐 master 的 3D 左眼录屏。
- 踩坑与规避：
  - `awf verify` 的 `| 验证 |` 字段**不要写反引号**：awf 用 `bash -c "$cmd"` 执行，反引号会被当命令替换，表现为 `exit=127`、`bash: ✔: command not found`。
  - 测试注入：`src/device.js` 的 adb 路径/配置路径改为函数内读 env（`ORBIT_ADB`/`ORBIT_CONFIG`），否则模块加载即固化，集成测试互相污染。
  - `fake-adb.mjs` 需支持 `getprop`/`dumpsys display`/`wm size` 分支并记录 argv，才能断言 `display_id=` 真的进了 server 参数。
  - DSH 侧栏页签需重启/刷新页面才可见；服务端路由注册可用 `curl /orbit/state` 返回 403（认证围栏）验证插件已加载。
- 验证：`awf verify DEV-001` PASS（node --check ×5 + `node --test "test/*.test.js"` 24/24）；安装后 `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:63155/orbit/state` → 403。
- 关联任务：tasks/dev/current/DEV-001.md（review）。
