# rokid-remote 接入 MRC 视频源（2026-12-09）

## 现象与目标
老板要在面板「显示」下拉里直接选 MRC 视频源（MRC·Rgb / MRC·Gray），只显示画面，不再要独立窗口/弹窗；同时保留 scrcpy。

## 结论
- MRC 可通过 adb 广播后台起流，起流本身 ≈1s（广播→starting）。
- 面板集成已实现并提交（62fc8b2 功能 + f096522 提速）。
- 运行中的 DSH host 仍是旧代码，面板自动起流需重启一次 DSH（服务端修复 f86c329 未热加载）。

## 广播契约（MRC Server，1.4.5 + video-only patch）
```
adb shell am broadcast -a com.rokid.mrc.server.CAST_CONTROL \
  -f 0x01000000 --ez start true --es strategy ost-rgb
adb shell am broadcast -a com.rokid.mrc.server.CAST_CONTROL -f 0x01000000 --ez start false
```
- receiver：com.rokid.mrc.server/.cast.CastControlReceiver（exported，uid 0/1000/2000 校验）。
- `/video`：纯视频页（全屏、object-fit cover、无 UI），WebRTC 复用 /offer + /events SSE。

## 插件实现
- lib/index.js：GET /remote/mrc、POST /remote/mrc/start|stop；start 走 `adb shell am broadcast ... -f 0x01000000`，成功后 hub.stop(serial)。
- lib/client.js：显示下拉 = MRC·Rgb / MRC·Gray / SCRCPY·Display N；MRC 模式 1s 轮询、流 connected 后才挂 iframe、带「重连画面」。

## 真机限制（1.4.5）
1. 1.4.5 缺 `android:sharedUserId=android.uid.system` → adb 覆盖装报 INSTALL_FAILED_UID_CHANGED；需 5b5c397 补丁（worker 已加），正式发布应进系统镜像。
2. 1.4.5 无 CAMERA 权限：gray 直开相机兜底不可用，Rgb 可用。
3. adb 广播必须 `-f 0x01000000`（Android 后台广播限制），否则“result=0 但不生效”。
4. producer 活跃时 stop 后约 15ms 可能被拉回；切 scrcpy 前需确认 producer 不在。
5. 1.4.5 /status 无 fallback 字段；插件不依赖。
6. MRC viewer 走 LAN 18080，设备 IP 变更需重新填 host。

## 待验证
重启 DSH 后：面板切 MRC·Rgb → 自动起流 → 画面出现 → 切回 scrcpy 自动停流。

## 端到端验证（2026-12-09 12:02，GUI 49216，浏览器实测）
- 面板「显示」下拉已含 `MRC · Rgb` / `MRC · Gray` / `SCRCPY · Display N`（client 已热更新，无需重启 host）。
- 选 `MRC · Rgb`：面板自动 POST /remote/mrc/start → MRC 0.4s 内 connected（1920×1200@30），iframe `http://192.168.3.102:18080/video` 挂载；截图裁剪 iframe 区域 mean 44.2 / std 32.6 / 18321 色 → 真实画面。
- 切回 `SCRCPY · Display 0`：scrcpy 会话 5dc56fe8（direct，1080×1920）起流；MRC 侧 stop 被面板/查看器回收（已知限制，切走时由客户端发 stop，producer/viewer 活跃时可能被拉回）。
- 未再出现「独立窗口」弹窗逻辑。
