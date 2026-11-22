# Orbit UXR

面向 **DeepSeek Harness（DSH）** 的 UXR 空间交互控制台插件：一块投屏画面 + 一个可开关的 UXR 测试模式。

> 看见空间、控制视角、驱动交互。

## 目标

把「AR 测试」降到和 2D 测试同一个操作面：

- 右侧边栏看设备画面（adb 截屏），点画面 = 设备点击，拖动画面 = 设备滑动；
- 目标 app 接入 UXR Test Bridge 后，可开关测试模式、控制观察者（相机父级）、读取 SDK 状态（射线命中对象 / pointer 状态）；
- 相机控制叠加在 SLAM 之上（`ViewerRoot` 父级偏移），不覆盖、不抢 SLAM 的局部 pose；
- 不依赖 AltTester，不需要改被测应用的数据结构。

## 组成

| 部分 | 位置 | 职责 |
|---|---|---|
| 服务端 | `lib/index.js` | `/orbit/*` 路由：设备状态、截屏、tap/swipe/key、测试桥透传 |
| 设备层 | `src/device.js` | adb 封装（设备发现、截屏、坐标换算、输入注入） |
| 测试桥 | `src/bridge.js` | 本机 loopback 通道，转发 `test_mode.* / viewer.* / input.* / sdk.state` |
| 客户端 | `lib/client.js` | 右侧边栏页签（手写 ModuleLoader chunk，无构建步骤） |

## 路由

```text
GET  /orbit/state                 → { device, bridge }
GET  /orbit/screenshot?serial=    → image/png
POST /orbit/tap        {x,y,normalized?,serial?}
POST /orbit/swipe      {from,to,durationMs}
POST /orbit/key        {keycode}
POST /orbit/connect    {serial}
POST /orbit/bridge     {tool,args}
```

全部走宿主连接认证围栏（`ctx.connection.requestRejection`）。

## 配置

| 环境变量 | 作用 | 默认 |
|---|---|---|
| `ORBIT_SERIAL` | 目标设备 serial（如 `192.168.4.173:5555`） | 读 `~/.orbit-uxr/config.json`，再回退第一台在线设备 |
| `ORBIT_ADB` | adb 可执行文件 | `adb` |
| `ORBIT_BRIDGE_PORT` | UXR Test Bridge 本地端口（需 `adb forward`） | 未设置 = 桥未接入 |
| `ORBIT_BRIDGE_HOST` | 桥地址 | `127.0.0.1` |

## 安装（桌面 profile）

```sh
cd ~/.dsh/profiles/desktop
pnpm add file:/Users/chenlin/Documents/GitHub/orbit-uxr
```

然后把 `orbit-uxr` 追加到 profile `package.json` 的 `dsh.profile.bundles`，重启 DSH。
未安装时也可直接 `node -e` 起本地 HTTP 冒烟测试，见 `test/`。

## UXR 测试桥（待接入）

目标 app 内的最小桥（Unity 侧）需要提供：

```text
test_mode.enable / disable / reset
viewer.set_pose(pose) / viewer.reset()
input.move_delta(dx,dy) / press(button) / release(button)
sdk.state()  → { module, viewer, slam, ray, hover, selected, pointer }
```

插件侧只负责转发，不内嵌 Unity 逻辑；桥可用性由 `POST /orbit/bridge` 的返回体现。

## 设计约束

- **输入进现有链路**：测试模式强制 `InputModuleType.Mouse` 并锁定自动切换，事件仍走 `MouseEventInput → MouseRayPose → MouseRayCaster → EventSystem`，不另造点击系统。
- **相机控父级**：`RKCameraRig` 局部 pose 归 SLAM；测试位姿作用于 `ViewerRoot`（`W = P × H`），`viewer.reset()` 归零。
- **观察者是整体**：`MouseRayInteractor` 不在相机子树内，`ViewerRoot` 需同时覆盖相机与交互器（或在移动后重锚射线）。
- **双轨验收**：系统级（adb 输入 / 真实鼠标）验「用户真能这样操作」，测试模式验「逻辑与空间关系」，两者互不替代。

## 状态

- 阶段：v0.1 骨架（设备画面 + tap/swipe/key 已实现；测试桥为透传占位）
- 待验证：`adb shell input` 注入能否驱动 UXR 的 VirtualController 链路（设备在线后第一步）
