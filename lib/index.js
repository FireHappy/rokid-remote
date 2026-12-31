// Rokid Remote —— 服务端（cordis 插件）
//
// 只读/输入路由（全部走宿主连接认证围栏）：
//   GET  /remote/state                 → { ok, device, bridge }（设备详情/Display 列表/displayId）
//   GET  /remote/screenshot?serial=    → image/png
//   POST /remote/tap        {x,y,normalized?,serial?}
//   POST /remote/swipe      {from,to,durationMs,normalized?,serial?}
//   POST /remote/key        {keycode,serial?}
//   POST /remote/connect    {serial} 或 {host,port}
//   POST /remote/display    {displayId,serial?}  → 切 Display 并重开该设备投屏会话
//   POST /remote/bridge     {tool,args}  → 校验后转发 UXR Test Bridge（未接入时 bridge-not-configured）
//   POST /remote/bridge/connect         → 写端口 + adb forward + 探活 {serial?,port?,remotePort?}
//   POST /remote/bridge/disconnect      → 拆除 adb forward
//   GET  /remote/scrcpy                → scrcpy 会话状态
//   POST /remote/scrcpy/stop           → 停掉会话 {serial?}
//   GET  /remote/stream (WebSocket)    → H264 实时流 + 触摸注入（query 支持 displayId）
//
// 说明：实时画面与控制走 scrcpy 协议（见 src/scrcpy/）；adb 只作为兜底通道
// （截图/单次 tap）。UXR SDK 侧的测试模式（相机父级、Ray 控制、SDK 状态）
// 由目标 app 内的 Test Bridge 提供，插件只负责本地通道转发。
//
// 自动重连：与 master 的设备模块一致，每 10s 检查一次配置里的 TCP serial，
// 掉线就重新 adb connect（只处理 host:port 形态，USB/模拟器交给 adb 自己）。

import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import {
  adbRaw,
  connect,
  deviceState,
  deviceStreamKey,
  disconnect,
  displayList,
  ensureAdbServerHealthy,
  healAdbConnections,
  keyevent,
  listDevices,
  parseSerial,
  pickDisplayId,
  preferredDisplayId,
  readConfig,
  readConfigForSession,
  resolveSerial,
  screencap,
  screenSize,
  swipe,
  tap,
  writeConfig,
  writeConfigForSession,
} from '../src/device.js'
import {
  DEFAULT_BRIDGE_PORT,
  bridgeForward,
  bridgeStatus,
  bridgeUnforward,
  callBridge,
  listForwards,
  resetBridgeClients,
  resolveBridgeTarget,
} from '../src/bridge.js'
import { ScrcpyHub } from '../src/scrcpy/hub.js'
import { upgradeToWebSocket } from '../src/ws.js'
import { MrcHub } from '../src/mrc/hub.js'
import { isLocalNetworkBlockedError, probeUrlWithCurl } from '../src/mrc/local-network.js'
import { DEFAULT_LEASE_TTL_MS, DeviceLease } from '../src/lease.js'
import { mrcLeaseDir } from '../src/mrc/service.js'
import { scrcpyLeaseDir } from '../src/scrcpy/service.js'
import {
  buildScrcpyServiceStreamUrl,
  ensureScrcpyService,
  fetchScrcpyServiceState,
  refreshScrcpyService,
  scrcpyControlTarget,
  stopScrcpyService,
  touchScrcpyService,
} from '../src/scrcpy/service-client.js'
import {
  appLabel,
  buildServiceStreamUrl,
  ensureMrcService,
  mrcControlTarget,
  participantId,
  refreshMrcService,
  stopMrcService,
} from '../src/mrc/service-client.js'
import { createLatestSender } from './coalesce.js'
import { makeRokidRemoteTool } from './remote-tool.js'
import { deviceCapabilities } from '../src/device-profiles.js'

export const name = 'rokid-remote'

export const inject = ['webServer', 'connection', 'tools']

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function writeError(res, status, code, message) {
  writeJson(res, status, { ok: false, error: { code, message } })
}

function queryOf(req) {
  try {
    return new URL(req.url, 'http://localhost').searchParams
  } catch {
    return new URLSearchParams()
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1_000_000) {
        reject(new Error('body-too-large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('invalid-json'))
      }
    })
    req.on('error', reject)
  })
}

function fail(res, error) {
  writeError(res, 500, 'internal', error instanceof Error ? error.message : String(error))
}

/** 写入本机系统剪贴板（嵌入式 webview 常禁用 navigator.clipboard / execCommand） */
function copyToSystemClipboard(text) {
  return new Promise((resolve, reject) => {
    const override = process.env.ROKID_REMOTE_CLIPBOARD_CMD
    let cmd
    let args
    if (override) {
      cmd = override
      args = []
    } else if (process.platform === 'darwin') {
      cmd = 'pbcopy'
      args = []
    } else if (process.platform === 'win32') {
      cmd = 'clip'
      args = []
    } else if (process.env.WAYLAND_DISPLAY) {
      cmd = 'wl-copy'
      args = []
    } else {
      cmd = 'xclip'
      args = ['-selection', 'clipboard']
    }
    let child
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    let stderr = ''
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
      finish(reject, new Error('clipboard-timeout'))
    }, 3000)
    if (typeof timer.unref === 'function') timer.unref()
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-500)
    })
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code) => {
      if (code === 0) finish(resolve)
      else finish(reject, new Error(stderr.trim() || `${cmd} exited ${code}`))
    })
    try {
      child.stdin.on('error', () => {})
      child.stdin.end(String(text))
    } catch (error) {
      finish(reject, error)
    }
  })
}

export function apply(ctx, pluginOptions = {}) {
  // 路由准入：DSH 0.3 起 connection 移除了 requestRejection。现在由 WebServer 在
  // 路由/升级前按 auth 策略完成鉴权，未通过时先于 handler 返回 401/403；插件侧
  // 只需保留旧宿主的围栏，0.3+ 上放行。
  const connection = ctx.connection
  let localInvokeDepth = 0
  const fence = (req) =>
    localInvokeDepth > 0
      ? true
      : typeof connection?.requestRejection === 'function'
        ? connection.requestRejection(req) === undefined
        : true
  const forbidden = (res) =>
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })

  const localRoutes = new Map()
  const registerRoute = (route) => {
    localRoutes.set(route.path, route.handler)
    return ctx.webServer.register(route)
  }

  const serialOf = (req) => queryOf(req).get('serial') || undefined
  // 会话 key：客户端每个页签/会话带 x-rokid-session（HTTP）或 ?session=（WS），配置跟随会话
  const normalizeSessionKey = (value) =>
    String(value || '')
      .trim()
      .replace(/[\r\n]/g, '')
      .slice(0, 200)
  const sessionKeyOf = (req, url) => {
    const header = req.headers && req.headers['x-rokid-session']
    if (header) {
      let decoded = String(header)
      try {
        decoded = decodeURIComponent(decoded)
      } catch {
        /* 非法转义按原值 */
      }
      return normalizeSessionKey(decoded)
    }
    // searchParams.get 已经解码一次，不能再 decodeURIComponent（避免 %XX 字面量二次解码）
    const fromQuery = url && url.searchParams ? url.searchParams.get('session') : ''
    return normalizeSessionKey(fromQuery)
  }
  const sessionOf = (req) => sessionKeyOf(req, null) || normalizeSessionKey(queryOf(req).get('session'))

  // scrcpy 会话中枢：一次装载、多页签共享；插件卸载时一并释放
  const debug = (line) => {
    if (process.env.ROKID_REMOTE_DEBUG) console.log('[rokid-remote]', line)
  }
  // Display 是动态的：眼镜屏的 id 会随插拔/场景变化，每次起会话前重新解析一遍，
  // 会话运行中 hub 也会每 3s 复查（目标屏变了连续两次才重开）。
  const resolveDisplayFor = async (serial, sessionKey) => {
    const conf = await readConfigForSession(sessionKey)
    const displays = await displayList(serial)
    return { displays, displayId: pickDisplayId(displays, preferredDisplayId(conf, serial)) }
  }
  const scrcpyServiceEnabled = process.env.ROKID_REMOTE_SCRCPY_SERVICE !== '0'
  const scrcpyLease = scrcpyServiceEnabled
    ? new DeviceLease({
        dir: scrcpyLeaseDir(),
        ttlMs:
          Number(process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS) > 0
            ? Number(process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS)
            : Number(process.env.ROKID_REMOTE_LEASE_TTL_MS) > 0
              ? Number(process.env.ROKID_REMOTE_LEASE_TTL_MS)
              : DEFAULT_LEASE_TTL_MS,
      })
    : null
  const hub = new ScrcpyHub({
    // 同一设备（同 IP 或同 SN）无论页签用什么 serial 写法都共享一条 scrcpy 会话
    keyFor: (serial) => deviceStreamKey(serial),
    resolveDisplayId: resolveDisplayFor,
    // 传输方式：配置文件 scrcpyTransport=direct 时走局域网直连（失败自动回退 adb）
    resolveTransport: async (_serial, sessionKey) => {
      const conf = await readConfigForSession(sessionKey).catch(() => ({}))
      return conf.scrcpyTransport === 'direct' ? 'direct' : 'adb'
    },
    adbBin: process.env.ROKID_REMOTE_ADB,
    serverJar: process.env.ROKID_REMOTE_SCRCPY_SERVER,
    serverVersion: process.env.ROKID_REMOTE_SCRCPY_VERSION,
    maxSize: Number(process.env.ROKID_REMOTE_MAX_SIZE) || undefined,
    bitRate: Number(process.env.ROKID_REMOTE_BIT_RATE) || undefined,
    maxFps: Number(process.env.ROKID_REMOTE_MAX_FPS) || undefined,
    maxClients: Number(process.env.ROKID_REMOTE_MAX_CLIENTS) || 0,
    lease: scrcpyLease,
    participant: { id: participantId(), app: appLabel(), pid: process.pid },
    leaseCheckMs: Number(process.env.ROKID_REMOTE_SCRCPY_LEASE_CHECK_MS) || undefined,
    log: debug,
  })

  // 宿主 WS 面板 ↔ 独立 scrcpy 服务透明代理：透传 presence/touch/config/state/二进制帧与 close reason；
  // 控制指令（type:control）由宿主本地处理，不转发给服务。
  const proxyScrcpyStreamToService = (req, socket, head, panelUrl, serial, service, opts = {}) => {
    if (!socket || socket.destroyed) return null
    const clientId = panelUrl.searchParams.get('clientId') || randomUUID()
    const wsUrl = buildScrcpyServiceStreamUrl(service.url, panelUrl, {
      serial,
      clientId,
      app: appLabel(),
      participant: participantId(),
      pid: process.pid,
      token: service.token || '',
    })
    const pending = []
    let gateway = null
    let panel = null
    const closePanel = (code, reason) => {
      if (!panel || panel.closed) return
      try {
        panel.close(code, reason)
      } catch {
        /* 已断 */
      }
    }
    const sendToPanel = (payload) => {
      if (!panel || panel.closed) return
      try {
        panel.send(payload)
      } catch {
        /* 面板已断/写失败 */
      }
    }
    panel = upgradeToWebSocket(req, socket, head, {
      onMessage: (data, isText) => {
        if (!isText) return
        const text = data.toString('utf8')
        let parsed = null
        try {
          parsed = JSON.parse(text)
        } catch {
          parsed = null
        }
        if (parsed && parsed.type === 'control' && typeof opts.onControl === 'function') {
          try {
            opts.onControl(panel, parsed)
          } catch (error) {
            debug('[scrcpy-proxy] control error: ' + (error && error.message))
          }
          return
        }
        if (gateway && gateway.readyState === 1) {
          try {
            gateway.send(text)
          } catch {
            /* 已断 */
          }
        } else if (pending.length < 100) {
          pending.push(text)
        }
      },
      onClose: (info) => {
        const reason = info && info.reason ? String(info.reason) : ''
        if (gateway) {
          const gw = gateway
          gateway = null
          try {
            gw.close(1000, reason)
          } catch {
            /* 已断 */
          }
        }
      },
      onError: (error) => debug('[scrcpy-proxy] panel error: ' + (error && error.message)),
    })
    if (!panel) return null
    if (typeof opts.onConn === 'function') opts.onConn(panel)
    try {
      if (typeof globalThis.WebSocket !== 'function') throw new Error('WebSocket unavailable')
      gateway = new WebSocket(wsUrl)
      gateway.binaryType = 'arraybuffer'
    } catch {
      closePanel(1011, 'scrcpy-service-unavailable')
      return panel
    }
    const gw = gateway
    gw.onopen = () => {
      if (gateway !== gw) return
      for (const text of pending.splice(0)) {
        try {
          gw.send(text)
        } catch {
          /* 已断 */
        }
      }
    }
    gw.onmessage = (event) => {
      if (!panel || panel.closed) return
      const data = event.data
      if (typeof data === 'string') {
        sendToPanel(data)
      } else if (data instanceof ArrayBuffer) {
        sendToPanel(Buffer.from(data))
      } else if (ArrayBuffer.isView(data)) {
        sendToPanel(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
      } else if (data && typeof data.arrayBuffer === 'function') {
        data
          .arrayBuffer()
          .then((buf) => sendToPanel(Buffer.from(buf)))
          .catch(() => {})
      }
    }
    gw.onclose = (event) => {
      if (gateway === gw) gateway = null
      const rawCode = event && Number.isInteger(event.code) ? event.code : 1000
      const code = rawCode === 1006 || rawCode < 1000 ? 1011 : rawCode
      const reason = (event && event.reason) || 'scrcpy-service-closed'
      closePanel(code, reason)
    }
    gw.onerror = () => {
      if (gateway === gw) gateway = null
      try {
        gw.close()
      } catch {
        /* ignore */
      }
      closePanel(1011, 'scrcpy-service-error')
    }
    debug(`[scrcpy-proxy] serial=${serial} clientId=${clientId} -> ${service.url}`)
    return panel
  }
  ctx.effect(
    () => () => {
      resetBridgeClients()
      hub.dispose().catch(() => {})
    },
    'rokid-remote: scrcpy hub dispose',
  )

  // ── MRC 视频源（系统 MRC server）：adb 广播起停流 + 纯画面 viewer ──────────
  const MRC_ACTION = 'com.rokid.mrc.server.CAST_CONTROL'
  // 用户显式「停止投屏」的闩锁：set 后自动起流（窗口轮询/回前台）不再拉流，
  // 只有显式点「开始投屏」（/start 带 manual:true）才清除。防止两个窗口互相把流拉起来。
  const mrcUserStopped = new Map()
  // 测试/排障可改 MRC 端口（默认仍是设备侧 18080）
  const MRC_PORT = Number(process.env.ROKID_REMOTE_MRC_PORT) || 18080
  const MRC_STREAMING_STATES = new Set(['streaming', 'connected', 'playing', 'casting', 'starting'])

  const mrcBase = (serial) => {
    const text = String(serial || '').trim()
    const ip = /^ip:/i.test(text) ? text.slice(3) : parseSerial(text).ip
    return ip ? 'http://' + ip + ':' + MRC_PORT : null
  }

  // 当前宿主进程是否失去了 macOS 本地网络权限（curl 可达但 Node/Bun fetch EHOSTUNREACH）
  let mrcHostNetworkBlocked = false
  let mrcHostNetworkCheckedAt = 0
  let mrcHostPermissionErrorAt = 0
  let repairScheduledAt = 0

  const mrcServiceDeviceStatus = async (serial) => {
    const target = mrcControlTarget()
    if (!target) return null
    try {
      const response = await fetch(
        `${target.url}/__rokid-mrc/device-status?serial=${encodeURIComponent(deviceStreamKey(serial))}`,
        {
          headers: target.token ? { 'x-rokid-mrc-token': target.token } : {},
          signal: AbortSignal.timeout(2200),
        },
      )
      const payload = await response.json().catch(() => null)
      return payload && typeof payload === 'object' ? payload : null
    } catch {
      return null
    }
  }

  const repairApps = new Set(['OpenCode', 'DeepSeek Harness'])
  const spawnLocalNetworkRepair = () => {
    if (process.platform !== 'darwin') return false
    const label = appLabel()
    if (!repairApps.has(label)) return false
    const now = Date.now()
    if (now - repairScheduledAt < 30_000) return 'already'
    const steps = []
    // 直接结束当前宿主/后台 service 进程，避免依赖 PATH 里的 opencode CLI
    steps.push(`kill ${process.pid} >/dev/null 2>&1 || true`)
    if (label === 'OpenCode') steps.push('opencode service stop >/dev/null 2>&1 || true')
    steps.push("pkill -f 'standalone/mrc-service\\.js' >/dev/null 2>&1 || true")
    steps.push(`osascript -e 'tell application "${label}" to quit' >/dev/null 2>&1 || true`)
    steps.push('sleep 2')
    steps.push(`open -a "${label}" >/dev/null 2>&1 || true`)
    try {
      const script = `(sleep 1; ${steps.join('; ')}) >/dev/null 2>&1 &`
      const child = spawn('/bin/sh', ['-c', script], { detached: true, stdio: 'ignore' })
      child.on('error', (error) => debug('[repair] spawn failed: ' + (error && error.message)))
      child.unref()
      repairScheduledAt = now
      return 'scheduled'
    } catch {
      return false
    }
  }

  const mrcStatus = async (serial) => {
    const base = mrcBase(serial)
    if (!base) return { ok: false, reachable: false, error: 'device-ip-missing' }
    try {
      const response = await fetch(base + '/status', { signal: AbortSignal.timeout(1500) })
      mrcHostNetworkBlocked = false
      mrcHostNetworkCheckedAt = Date.now()
      mrcHostPermissionErrorAt = 0
      if (!response.ok) {
        return { ok: false, reachable: false, error: 'status-http-' + response.status, viewerUrl: base + '/video' }
      }
      const status = await response.json()
      return { ok: true, reachable: true, status, viewerUrl: base + '/video' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      mrcHostNetworkCheckedAt = Date.now()
      mrcHostNetworkBlocked = false
      mrcHostPermissionErrorAt = 0
      // 典型：macOS「本地网络」权限未授予宿主进程时，用 Node/Bun fetch 访问局域网 LAN 对端会
      // 报 EHOSTUNREACH（同一台机器 curl/python 却可达），给出可操作提示而不是原始错误。
      if (isLocalNetworkBlockedError(error)) {
        const curlOk = await probeUrlWithCurl(base + '/status', 1500)
        if (curlOk) {
          mrcHostNetworkBlocked = true
          // 本宿主进程权限失效时，优先委托给独立 MRC 服务（可能由仍健康的宿主/App 拉起）
          const via = await mrcServiceDeviceStatus(serial)
          if (via && via.ok && via.status) {
            return { ok: true, reachable: true, status: via.status, viewerUrl: base + '/video', viaService: true }
          }
          const svcBlocked = Boolean(via && via.error && via.error.code === 'local-network-blocked')
          const repairAvailable = process.platform === 'darwin' && repairApps.has(appLabel())
          mrcHostPermissionErrorAt = Date.now()
          return {
            ok: false,
            reachable: false,
            code: 'local-network-permission',
            error:
              message +
              `（当前宿主进程缺少 macOS 本地网络权限，但系统网络可达${svcBlocked ? '；独立 MRC 服务同样无法访问设备' : ''}${repairAvailable ? '；请点击「一键修复连接」或重启应用' : '；请重启应用'}）`,
            viewerUrl: base + '/video',
            repairAvailable,
          }
        }
      }
      const hint = isLocalNetworkBlockedError(error)
        ? `（宿主无法访问 ${base}：请确认设备与宿主同网段且未被 AP 隔离；macOS 需在「系统设置 → 隐私与安全性 → 本地网络」允许运行插件的应用（如 OpenCode / DeepSeek Harness）并重启应用）`
        : ''
      return {
        ok: false,
        reachable: false,
        error: message + hint,
        viewerUrl: base + '/video',
      }
    }
  }

  const mrcBroadcast = async (serial, start, strategy) => {
    const args = [
      'shell',
      'am',
      'broadcast',
      '-a',
      MRC_ACTION,
      // 接收方是后台系统应用：不带 FLAG_RECEIVER_INCLUDE_BACKGROUND（0x01000000）
      // 时平台会延迟派发，receiver 收不到。
      '-f',
      '0x01000000',
      '--ez',
      'start',
      start ? 'true' : 'false',
    ]
    if (strategy) args.push('--es', 'strategy', strategy)
    return adbRaw(args, { serial, timeout: 15000 })
  }

  const adbServerOptions =
    pluginOptions &&
    typeof pluginOptions.adbServer === 'object' &&
    pluginOptions.adbServer
      ? pluginOptions.adbServer
      : {}
  const onlineTcpEntries = (devices, excludeSerial = '') =>
    (Array.isArray(devices) ? devices : [])
      .filter(
        (device) =>
          device &&
          typeof device.serial === 'string' &&
          device.serial.includes(':') &&
          device.serial !== excludeSerial &&
          device.state === 'device',
      )
      .map((device) => ({
        serial: device.serial,
        ok: true,
        message: 'adb 在线',
        reconnectOnHeal: true,
        write: false,
      }))

  // adb watchdog：只处理配置里的 TCP serial（USB / 模拟器交给 adb 自己）。
  // - 每 2s 检查一次；失败后退避 2s → 4s，成功后清零。
  // - 每轮先做 3s adb devices 探针：超时 / daemon 级错误 → 直接 SIGKILL 5037 的 adb
  //   监听者 → start-server → 复验，不再走会卡死的 adb kill-server。
  // - `adb connect` 失败时只对目标 TCP 做 1s 纯探活：不可达=设备真离线，不动 adb
  //   server；可达=server 异常态，最多 3 轮「清理重启复验 → 对全部可达 TCP 设备重连」，
  //   轮间 500ms。3 轮仍失败如实报错，下次 tick 继续重试。
  let reconnectFails = 0
  let reconnectNextAt = 0
  const reconnectStatus = { fails: 0, state: 'idle', restarts: 0, lastError: '', lastAt: 0 }
  let reconnectBusy = false
  let reconnectKickedAt = 0
  const reconnectTick = async () => {
    if (reconnectBusy) return
    reconnectBusy = true
    try {
      if (Date.now() < reconnectNextAt) return
      const conf = await readConfig()
      const target =
        process.env.ROKID_REMOTE_SERIAL ||
        conf.serial ||
        (conf.host && conf.port ? `${conf.host}:${conf.port}` : '')
      if (!target) return
      const health = await ensureAdbServerHealthy(adbServerOptions).catch((error) => ({
        ok: false,
        restarted: false,
        missing: false,
        probe: { ok: false, kind: 'error', message: String(error?.message || error) },
      }))
      if (health.restarted) {
        reconnectStatus.restarts += 1
        debug('[watchdog] adb server 探针异常，已清理重启')
      }
      if (health.missing || !health.ok) {
        reconnectStatus.state = 'error'
        reconnectStatus.lastError = String(
          (health.probe && health.probe.message) || 'adb server 不可用',
        ).slice(0, 200)
        reconnectStatus.lastAt = Date.now()
        reconnectNextAt = Date.now() + 4000
        return
      }
      if (!String(target).includes(':')) return
      const devices = await listDevices()
      const current = devices.find((device) => device.serial === target)
      if (current && current.state === 'device') {
        reconnectFails = 0
        reconnectNextAt = 0
        reconnectStatus.state = 'ok'
        reconnectStatus.fails = 0
        reconnectStatus.lastError = ''
        reconnectStatus.lastAt = Date.now()
        return
      }
      const knownOnlineTcp = onlineTcpEntries(devices, target)
      if (current && (current.state === 'offline' || current.state === 'unauthorized')) {
        await disconnect(String(target)).catch(() => {})
      }
      let done = await connect(String(target))
      if (done.ok) {
        reconnectFails = 0
        reconnectNextAt = 0
        reconnectStatus.state = 'ok'
        reconnectStatus.fails = 0
        reconnectStatus.lastError = ''
        reconnectStatus.lastAt = Date.now()
        return
      }
      let connectMessage = String(done.output || 'connect failed').trim()
      if (String(target).includes(':')) {
        const entry = {
          serial: String(target),
          ok: false,
          message: connectMessage,
          write: true,
        }
        const healed = await healAdbConnections(
          [entry, ...knownOnlineTcp],
          { ...adbServerOptions, write: true },
        )
        if (healed.adbRestarted && healed.rounds > 0) {
          reconnectStatus.restarts += healed.rounds
          debug('[watchdog] adb connect 失败但 TCP 可达，已清理重启 adb server ' + healed.rounds + ' 轮')
        }
        if (entry.ok) {
          reconnectFails = 0
          reconnectNextAt = 0
          reconnectStatus.state = 'ok'
          reconnectStatus.fails = 0
          reconnectStatus.lastError = ''
          reconnectStatus.lastAt = Date.now()
          return
        }
        connectMessage = entry.message || healed.message || connectMessage
      }
      reconnectFails += 1
      reconnectStatus.state = 'retrying'
      reconnectStatus.fails = reconnectFails
      reconnectStatus.lastError = String(connectMessage).trim().slice(0, 200)
      reconnectStatus.lastAt = Date.now()
      reconnectNextAt = Date.now() + (reconnectFails >= 2 ? 4000 : 2000)
    } catch (error) {
      reconnectFails += 1
      reconnectStatus.state = 'error'
      reconnectStatus.fails = reconnectFails
      reconnectStatus.lastError = String(error && error.message ? error.message : error).slice(0, 200)
      reconnectStatus.lastAt = Date.now()
      reconnectNextAt = Date.now() + (reconnectFails >= 2 ? 4000 : 2000)
      debug('[watchdog] ' + reconnectStatus.lastError)
    } finally {
      reconnectBusy = false
    }
  }
  /** 投屏刚连上 / 面板轮询到设备离线时立即尝试重连 adb，不等 2s tick 与失败退避。 */
  const kickReconnect = (minGapMs = 1500) => {
    const now = Date.now()
    if (reconnectBusy || now - reconnectKickedAt < minGapMs) return
    reconnectKickedAt = now
    reconnectNextAt = 0
    reconnectTick().catch(() => {})
  }
  const reconnectTimer = setInterval(() => { reconnectTick().catch(() => {}) }, 2000)
  reconnectTimer.unref?.()
  ctx.effect(() => () => clearInterval(reconnectTimer), 'rokid-remote: auto-reconnect timer')

  // 桥状态缓存（按会话配置隔离）：/remote/state 每 2s 轮询一次，避免每次都探活
  const BRIDGE_CACHE_MS = 2500
  const bridgeCache = new Map()
  async function bridgeState(sessionKey = '', serial = '') {
    const key = `${sessionKey || ''}|${serial || ''}`
    const cached = bridgeCache.get(key)
    if (cached && cached.value && Date.now() - cached.at < BRIDGE_CACHE_MS) return cached.value
    const conf = await readConfigForSession(sessionKey)
    // 显式 serial 优先：面板切到非默认设备时桥状态按实际选择的设备查 forward
    const target = await resolveBridgeTarget({ ...conf, serial: serial || conf.serial || null })
    const value = await bridgeStatus({ config: conf, target })
    bridgeCache.set(key, { at: Date.now(), value })
    return value
  }
  const invalidateBridge = () => {
    bridgeCache.clear()
  }
  // 桥错误码 → HTTP 状态：参数类 400，未接入 503，超时 504，其余上游问题 502
  const BRIDGE_HTTP_STATUS = {
    'bridge-bad-tool': 400,
    'bridge-bad-args': 400,
    'bridge-not-configured': 503,
    'bridge-timeout': 504,
  }
  const bridgeHttpStatus = (out) => BRIDGE_HTTP_STATUS[out.code] || 502

  // app 被 force-stop/重启、adb server 重启、USB/网络重连都会把 forward 弄丢；
  // 遇到「不可达」时补一次 adb forward 再重试，避免用户每次都得手动重连桥。
  async function callBridgeRecovering(tool, args, preferredSerial, sessionKey = '') {
    const conf = await readConfigForSession(sessionKey)
    const serial = preferredSerial || (await resolveSerial(sessionKey).catch(() => null))
    const target = await resolveBridgeTarget({ ...conf, serial: serial || conf.serial || null })
    const first = await callBridge(String(tool), args || {}, { target })
    const retriable = !first.ok && first.code !== 'bridge-not-configured' && first.code !== 'bridge-bad-tool' && first.code !== 'bridge-bad-args'
    if (!retriable) return first
    if (!target.configured) return first
    try {
      const forwards = await listForwards(serial)
      if (!forwards.some((item) => item.localPort === target.port)) {
        const forward = await bridgeForward({ port: target.port, remotePort: target.remotePort, serial })
        if (!forward.ok) return first
      }
    } catch (error) {
      return first
    }
    invalidateBridge()
    return callBridge(String(tool), args || {}, { target })
  }

  // WS 控制通道（高频）：按会话缓存 bridge target（2s TTL），配置/端口变化后自动刷新
  const makeSessionBridgeCaller = (sessionKey = '', preferredSerial = '') => {
    let cache = null
    let cacheAt = 0
    let inflight = null
    const resolveTarget = async () => {
      if (cache && Date.now() - cacheAt < 2000) return cache
      if (inflight) return inflight
      inflight = (async () => {
        const conf = await readConfigForSession(sessionKey)
        const target = await resolveBridgeTarget({ ...conf, serial: preferredSerial || conf.serial || null })
        cache = target
        cacheAt = Date.now()
        return target
      })().finally(() => {
        inflight = null
      })
      return inflight
    }
    return async (tool, args) => {
      const target = await resolveTarget()
      const out = await callBridge(tool, args, { target })
      if (out && !out.ok && out.code !== 'bridge-bad-tool' && out.code !== 'bridge-bad-args') {
        cache = null
        cacheAt = 0
        const refreshed = await resolveTarget()
        if (refreshed && refreshed.configured && refreshed.port !== target.port) {
          return callBridge(tool, args, { target: refreshed })
        }
      }
      return out
    }
  }

  // /remote/state 会被每个打开的页面按 2s 轮询：deviceState 内部按字段做 TTL 缓存，
  // 同一 serial 的并发请求再合并成一次，避免多个页签把 WiFi adb 通道打满（→ scrcpy 卡、adb 掉线）。
  const deviceStateCache = new Map()
  const stateInflight = new Map()
  function deviceStateShared(serial, sessionKey = '') {
    const key = `${serial || ''}|${sessionKey || ''}`
    const running = stateInflight.get(key)
    if (running) return running
    const task = readConfigForSession(sessionKey)
      .then((config) => deviceState(serial, { cache: deviceStateCache, config }))
      .finally(() => stateInflight.delete(key))
    stateInflight.set(key, task)
    return task
  }

  // 设备能力：Rockid 设备配置表命中才支持 MRC / UXR 控制器；普通设备只走 scrcpy + scrcpy 控制
  async function capabilitiesForSerial(serial, sessionKey = '') {
    const target = serial || (await resolveSerial(sessionKey).catch(() => null))
    if (!target) return deviceCapabilities({})
    try {
      const state = await deviceStateShared(target, sessionKey)
      return state && state.capabilities ? state.capabilities : deviceCapabilities(state && state.info)
    } catch {
      return deviceCapabilities({})
    }
  }

  // GET /remote/state
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/state',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'GET') return writeError(res, 405, 'method-error', 'method not allowed')
            const sessionKey = sessionOf(req)
            const serial = serialOf(req) || (await resolveSerial(sessionKey))
            let device = { connected: false, serial: serial || null, devices: [] }
            try {
              device = await deviceStateShared(serial, sessionKey)
            } catch (error) {
              device = { connected: false, serial: serial || null, error: String(error) }
            }
            // 面板每 2s 轮询一次：发现设备离线就立刻踢一次 adb 重连（不等 tick 与退避）。
            // 投屏（MRC/HTTP）恢复通常比 adb 的 TCP transport 快，这里让两者尽快对齐。
            if (device && device.connected === false) kickReconnect()
            writeJson(res, 200, {
              ok: true,
              device: {
                ...device,
                displayId: device.displayId === undefined ? null : device.displayId,
              },
              bridge: await bridgeState(sessionKey, serial),
              adb: reconnectStatus,
            })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/state route',
  )

  // GET /remote/screenshot
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/screenshot',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'GET') return writeError(res, 405, 'method-error', 'method not allowed')
            const sessionKey = sessionOf(req)
            const serial = serialOf(req) || (await resolveSerial(sessionKey))
            if (!serial) return writeError(res, 503, 'no-device', '未找到可用设备（adb devices 为空）')
            const png = await screencap(serial)
            res.statusCode = 200
            res.setHeader('content-type', 'image/png')
            res.setHeader('cache-control', 'no-store')
            res.end(png)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/screenshot route',
  )

  // POST /remote/tap
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/tap',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const serial = body.serial || (await resolveSerial(sessionKey))
            if (!serial) return writeError(res, 503, 'no-device', '未找到可用设备')
            const size = await screenSize(serial)
            if (!size) return writeError(res, 500, 'no-screen-size', '无法读取设备屏幕尺寸')
            const px = await tap(serial, { x: body.x, y: body.y, normalized: body.normalized }, size)
            writeJson(res, 200, { ok: true, serial, tapped: px })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/tap route',
  )

  // POST /remote/swipe
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/swipe',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const serial = body.serial || (await resolveSerial(sessionKey))
            if (!serial) return writeError(res, 503, 'no-device', '未找到可用设备')
            const size = await screenSize(serial)
            if (!size) return writeError(res, 500, 'no-screen-size', '无法读取设备屏幕尺寸')
            if (!body.from || !body.to) return writeError(res, 400, 'bad-request', 'from/to 必填')
            const done = await swipe(serial, body.from, body.to, size, body.durationMs || 200)
            writeJson(res, 200, { ok: true, serial, ...done })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/swipe route',
  )

  // POST /remote/key
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/key',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const serial = body.serial || (await resolveSerial(sessionKey))
            if (!serial) return writeError(res, 503, 'no-device', '未找到可用设备')
            if (body.keycode === undefined) return writeError(res, 400, 'bad-request', 'keycode 必填')
            const done = await keyevent(serial, body.keycode)
            writeJson(res, 200, { ok: true, serial, ...done })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/key route',
  )

  // POST /remote/clipboard —— 通过宿主进程写系统剪贴板（webview 内 clipboard API 被拒时的可靠通道）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/clipboard',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const text = typeof body.text === 'string' ? body.text : ''
            if (!text) return writeError(res, 400, 'bad-request', 'text 必填')
            if (text.length > 10000) return writeError(res, 400, 'bad-request', 'text 过长')
            try {
              await copyToSystemClipboard(text)
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return writeError(res, 502, 'clipboard-unavailable', '写入本机剪贴板失败：' + message)
            }
            writeJson(res, 200, { ok: true, length: text.length })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/clipboard route',
  )

  // POST /remote/repair/local-network —— 一键修复 macOS 本地网络权限失效（重启宿主/后台服务）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/repair/local-network',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const contentType = String((req.headers && req.headers['content-type']) || '')
            if (!contentType.includes('application/json')) {
              return writeError(res, 415, 'unsupported-media-type', '需要 application/json')
            }
            const freshPermissionError =
              mrcHostNetworkBlocked &&
              mrcHostPermissionErrorAt > 0 &&
              Date.now() - mrcHostPermissionErrorAt < 120_000
            if (!freshPermissionError) {
              return writeJson(res, 200, { ok: true, restarting: false, reason: 'not-blocked' })
            }
            const scheduled = spawnLocalNetworkRepair()
            if (scheduled === 'already') {
              return writeJson(res, 200, { ok: true, restarting: true, already: true })
            }
            if (!scheduled) return writeError(res, 400, 'repair-unsupported', '当前宿主不支持自动修复')
            writeJson(res, 200, { ok: true, restarting: true })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/repair/local-network route',
  )

  // POST /remote/connect
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/connect',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const host = body.host ? String(body.host).trim() : ''
            const port = body.port === undefined ? 5555 : Number(body.port) || 5555
            const serial = body.serial ? String(body.serial) : host ? `${host}:${port}` : ''
            if (!serial) return writeError(res, 400, 'bad-request', 'serial 或 host/port 必填')
            // remember=false：只给当前页面切设备（连上/校验在线即可），不改全局配置、不停其它设备会话，
            // 这样多个页面可以各自看不同设备（同设备 scrcpy/MRC 仍由 hub 按 serial 共享）。
            const remember = body.remember !== false
            let adbRestarted = false
            let adbRecoveryFailure = ''
            const health = await ensureAdbServerHealthy(adbServerOptions).catch((error) => ({
              ok: false,
              restarted: false,
              missing: false,
              probe: { ok: false, kind: 'error', message: String(error?.message || error) },
            }))
            if (health.restarted) adbRestarted = true
            if (health.missing || !health.ok) {
              const reason = (health.probe && health.probe.message) || 'adb server 不可用'
              return writeError(res, 502, 'adb-unavailable', `adb server 不可用：${reason}`)
            }
            // USB/本地 serial 不需要 adb connect（网络设备才连），直接校验在线即可。
            let done = serial.includes(':')
              ? await connect(serial, { write: false })
              : { ok: true, output: '' }
            let devices = await listDevices()
            let online = devices.some(
              (device) => device.serial === serial && device.state === 'device',
            )
            if (serial.includes(':') && (!done.ok || !online)) {
              const entry = {
                serial,
                ok: false,
                message: String(done.output || '设备未上线').trim(),
                write: false,
              }
              const healed = await healAdbConnections(
                [entry, ...onlineTcpEntries(devices, serial)],
                { ...adbServerOptions, write: false },
              )
              if (healed.adbRestarted) adbRestarted = true
              if (healed.message) adbRecoveryFailure = healed.message
              if (entry.ok) {
                done = { serial, tried: true, ok: true, output: entry.message }
                devices = await listDevices().catch(() => devices)
                online = devices.some(
                  (device) => device.serial === serial && device.state === 'device',
                )
              }
            }
            if (!done.ok || !online) {
              const reason = (done && done.output) || '设备未上线'
              return writeError(
                res,
                502,
                'connect-failed',
                `连接到 ${serial} 失败：${adbRecoveryFailure || reason}`,
              )
            }
            const sessionKey = sessionOf(req)
            if (remember) {
              const parsed = parseSerial(serial)
              // 配置跟随会话：有会话 header 时写本会话配置，不改全局默认/其它会话
              await writeConfigForSession(sessionKey, { serial, host: parsed.ip || host, port: parsed.port || port })
              // 不停其它设备的 hub 会话：其它页面可能正在看旧设备；无人观看时会由 hub 宽限自动回收
            }
            writeJson(res, 200, {
              ok: true,
              serial,
              connect: done,
              devices,
              remembered: remember,
              ...(adbRestarted ? { adbRestarted: true } : {}),
            })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/connect route',
  )

  // POST /remote/refresh —— 「刷新」：先确认 adb 连接（在线则跳过 adb connect），再重置投屏流。
  // 与 logcat 的 /remote/logcat/reset 同款语义：adb 正常时不打断连接，只重置流；
  // adb 掉线才补 connect，失败也不抛错，留给客户端按 connected / reset 结果给提示。
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/refresh',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            let adbRestarted = false
            let adbRecoveryFailure = ''
            const health = await ensureAdbServerHealthy(adbServerOptions).catch((error) => ({
              ok: false,
              restarted: false,
              missing: false,
              probe: { ok: false, kind: 'error', message: String(error?.message || error) },
            }))
            if (health.restarted) adbRestarted = true
            if (health.missing || !health.ok) {
              adbRecoveryFailure =
                (health.probe && health.probe.message) || 'adb server 不可用'
            }
            let serial =
              body && typeof body.serial === 'string' && body.serial.trim()
                ? body.serial.trim()
                : ''
            if (!serial) {
              const conf = await readConfigForSession(sessionKey).catch(() => ({}))
              serial =
                process.env.ROKID_REMOTE_SERIAL ||
                conf.serial ||
                (conf.host && conf.port ? `${conf.host}:${conf.port}` : '') ||
                ''
            }
            if (!serial && !adbRecoveryFailure) {
              serial = (await resolveSerial(sessionKey).catch(() => '')) || ''
            }
            const connected = []
            if (serial) {
              const devices = adbRecoveryFailure ? null : await listDevices().catch(() => null)
              const online =
                Array.isArray(devices) &&
                devices.some((item) => item.serial === serial && item.state === 'device')
              if (serial.includes(':')) {
                if (adbRecoveryFailure) {
                  connected.push({ serial, ok: false, message: adbRecoveryFailure })
                } else if (online) {
                  // 设备在线：不执行 adb connect（不打断已有连接）
                  connected.push({ serial, ok: true, skipped: true, message: 'adb 在线，跳过 adb connect' })
                } else {
                  const done = await connect(serial, { write: false }).catch((error) => ({
                    ok: false,
                    output: error instanceof Error ? error.message : String(error),
                  }))
                  const entry = {
                    serial,
                    ok: Boolean(done.ok),
                    message: String(done.output || '').trim() || (done.ok ? 'adb connect 成功' : 'adb connect 失败'),
                  }
                  connected.push(entry)
                  if (!entry.ok) {
                    const healed = await healAdbConnections(
                      [entry, ...onlineTcpEntries(devices, serial)],
                      { ...adbServerOptions, write: false },
                    )
                    if (healed.adbRestarted) adbRestarted = true
                    if (healed.message) adbRecoveryFailure = healed.message
                  }
                }
              } else {
                connected.push({
                  serial,
                  ok: online,
                  skipped: true,
                  message: online
                    ? 'USB 设备在线'
                    : adbRecoveryFailure || 'USB 设备不在线',
                })
              }
            }
            if (serial) {
              // 刚连上：丢掉离线期间的空 info / 旧电量缓存，下一次 /remote/state 立即重新读
              deviceStateCache.delete(serial)
              kickReconnect()
            }
            const reset = []
            if (serial) {
              if (await hub.reset(serial).catch(() => false)) reset.push(serial)
              if (scrcpyServiceEnabled) {
                const target = scrcpyControlTarget()
                if (target) {
                  const refreshed = await refreshScrcpyService(target.url, serial, target.token).catch(() => null)
                  if (refreshed && refreshed.ok && refreshed.reset && !reset.includes(serial)) reset.push(serial)
                }
              }
              // MRC 上游已在跑时请求新关键帧（设备立刻出新 IDR），没有上游则无操作
              const mrcKey = deviceStreamKey(serial)
              if (mrcServiceEnabled) {
                const target = mrcControlTarget()
                if (target) {
                  const refreshed = await refreshMrcService(target.url, serial, target.token)
                  if (refreshed && refreshed.ok && !reset.includes(serial)) reset.push(serial)
                }
              }
              if (mrcHub.entries && mrcHub.entries.has(mrcKey)) {
                mrcHub.requestKeyframe(mrcKey)
                if (!reset.includes(serial)) reset.push(serial)
              }
            }
            writeJson(res, 200, {
              ok: true,
              serial,
              connected,
              reset,
              ...(adbRestarted ? { adbRestarted: true } : {}),
              ...(adbRecoveryFailure ? { adbRecoveryFailure } : {}),
            })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/refresh route',
  )

  // POST /remote/display —— 切 Display：写回配置并停掉该设备旧投屏会话（下次连流按新 display 起）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/display',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const displayId = Number(body.displayId)
            if (!Number.isInteger(displayId) || displayId < 0) {
              return writeError(res, 400, 'bad-request', 'displayId 必须是非负整数')
            }
            const sessionKey = sessionOf(req)
            const conf = await readConfigForSession(sessionKey)
            const serial = body.serial ? String(body.serial) : await resolveSerial(sessionKey)
            const displaysMap =
              conf.displays && typeof conf.displays === 'object' && !Array.isArray(conf.displays)
                ? { ...conf.displays }
                : {}
            if (serial) displaysMap[serial] = displayId
            const patch = { displays: displaysMap }
            // 全局 displayId 只服务默认/未指定 serial 的调用；多页面按 serial 各存一份，互不影响
            if (!body.serial || !conf.serial || conf.serial === serial) patch.displayId = displayId
            // 配置跟随会话：Display 偏好写本会话配置，不影响其它会话/全局默认
            await writeConfigForSession(sessionKey, patch)
            if (serial) {
              if (scrcpyServiceEnabled) {
                const target = scrcpyControlTarget()
                if (target) await stopScrcpyService(target.url, serial, 'display-change', target.token)
              }
              await hub.stop(serial)
            }
            writeJson(res, 200, { ok: true, serial: serial || null, displayId })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/display route',
  )

  // GET /remote/mrc —— MRC 状态（LAN 直连 18080，不依赖 adb forward）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/mrc',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            const sessionKey = sessionOf(req)
            const serial = serialOf(req) || (await resolveSerial(sessionKey))
            if (!serial) return writeError(res, 404, 'no-device', '没有已连接的设备')
            const mrcKey = deviceStreamKey(serial)
            const caps = await capabilitiesForSerial(serial, sessionKey)
            if (!caps.mrc) {
              return writeJson(res, 200, {
                ok: false,
                serial,
                supported: false,
                userStopped: mrcUserStopped.has(mrcKey),
                reachable: false,
                error: 'mrc-unsupported: 当前设备未配置 MRC 能力（仅 Rokid 设备支持）',
              })
            }
            const state = await mrcStatus(serial)
            writeJson(res, 200, { ok: state.ok, serial, supported: true, userStopped: mrcUserStopped.has(mrcKey), ...state })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/mrc route',
  )

  // 同设备并发起流串行化：多个窗口同时轮询/点按钮时只真正广播一次。否则每次
  // broadcast 都可能把上一条 viewer 再踢一次，表现为两个窗口互相抢流。
  const mrcStartJobs = new Map()

  // 起流主体：幂等——设备已在同策略推流时直接复用，不再广播重启。
  const startMrcStream = async (serial, strategy) => {
    const permissionError = (status) => ({
      code: 502,
      payload: {
        ok: false,
        serial,
        code: 'local-network-permission',
        error: { code: 'local-network-permission', message: status.error },
      },
    })
    try {
      const current = await mrcStatus(serial)
      if (current.code === 'local-network-permission') return permissionError(current)
      const currentState = String((current.status && current.status.state) || '')
      const currentStrategy = String((current.status && current.status.effectiveStrategyId) || '')
      if (MRC_STREAMING_STATES.has(currentState) && currentStrategy === strategy) {
        // 不复用/重启 scrcpy 会话：MRC 与 scrcpy 互不互斥，同一设备可被不同标签页同时开启
        return { code: 200, payload: { ok: true, serial, strategy, ...current } }
      }
    } catch {
      /* 查不到状态就按冷启动处理 */
    }
    // 切换策略前先停掉在跑的流：RGB/Gray 会各自占用相机预览，
    // 不先释放会偶发起流失败（相机被上一个 pipeline 占着）。
    try {
      const previous = await mrcStatus(serial)
      if (previous.code === 'local-network-permission') return permissionError(previous)
      const previousState = String((previous.status && previous.status.state) || '')
      const previousStrategy = String((previous.status && previous.status.effectiveStrategyId) || '')
      if (MRC_STREAMING_STATES.has(previousState) && previousStrategy && previousStrategy !== strategy) {
        await mrcBroadcast(serial, false)
        await new Promise((resolve) => setTimeout(resolve, 700))
      }
    } catch {
      /* 查不到状态就按冷启动处理 */
    }
    let broadcast = ''
    try {
      broadcast = await mrcBroadcast(serial, true, strategy)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { code: 502, payload: { ok: false, error: { code: 'mrc-unavailable', message: 'MRC 起流失败：' + message } } }
    }
    if (!/Broadcast completed/i.test(broadcast)) {
      return {
        code: 502,
        payload: {
          ok: false,
          error: { code: 'mrc-unavailable', message: 'MRC 起流失败：' + ((broadcast || '').trim() || '广播无响应') },
        },
      }
    }
    // 注意：起 MRC 流不再 hub.stop(serial)。旧逻辑会把同设备正在跑的 scrcpy 会话停掉，
    // 造成「一个标签页开 MRC → 另一个标签页的 scrcpy 立刻断」。MRC 与 scrcpy 是两条独立链路，可同时开。
    let state = await mrcStatus(serial)
    if (state.code === 'local-network-permission') return permissionError(state)
    for (let i = 0; i < 8 && state.ok; i += 1) {
      const current = String((state.status && state.status.state) || '')
      if (MRC_STREAMING_STATES.has(current)) break
      await new Promise((resolve) => setTimeout(resolve, 750))
      state = await mrcStatus(serial)
    }
    const streaming = Boolean(
      state.ok &&
        state.status &&
        (MRC_STREAMING_STATES.has(String(state.status.state)) || Number(state.status.width) > 0),
    )
    return {
      code: streaming ? 200 : 502,
      payload: {
        ok: streaming,
        serial,
        strategy,
        broadcast: broadcast.trim().split('\n').slice(-1)[0],
        ...state,
        ...(streaming
          ? {}
          : { error: state.error || 'MRC 未进入推流状态（state=' + (state.status && state.status.state) + '）' }),
      },
    }
  }

  const runMrcStart = (serial, strategy) => {
    const jobKey = deviceStreamKey(serial)
    const existing = mrcStartJobs.get(jobKey)
    if (existing) {
      // 同策略并发：共享同一个结果；不同策略：等前一个落地后再按新策略起（会走停旧流路径）。
      return existing.strategy === strategy ? existing.promise : existing.promise.then(() => runMrcStart(serial, strategy))
    }
    const job = { strategy, promise: null }
    job.promise = startMrcStream(serial, strategy).finally(() => {
      if (mrcStartJobs.get(jobKey) === job) mrcStartJobs.delete(jobKey)
    })
    mrcStartJobs.set(jobKey, job)
    return job.promise
  }

  // POST /remote/mrc/start —— 广播起流（strategy rgb|gray）；不再停同设备 scrcpy 会话（两路可同时开启）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/mrc/start',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const serial = body.serial ? String(body.serial) : await resolveSerial(sessionKey)
            if (!serial) return writeError(res, 404, 'no-device', '没有已连接的设备')
            const caps = await capabilitiesForSerial(serial, sessionKey)
            if (!caps.mrc) {
              return writeError(res, 400, 'mrc-unsupported', `设备 ${serial} 未配置 MRC 能力（仅 Rokid 设备支持）`)
            }
            const mrcKey = deviceStreamKey(serial)
            if (body.manual === true) {
              mrcUserStopped.delete(mrcKey)
            } else if (mrcUserStopped.has(mrcKey)) {
              // 用户已显式停止：自动起流（窗口轮询/回前台）不得把流拉回来，只有点「开始投屏」才恢复。
              return writeJson(res, 200, {
                ok: false,
                stopped: true,
                serial,
                error: { code: 'stopped', message: '面板已停止投屏，点「开始投屏」可恢复' },
              })
            }
            const strategy = body.strategy === 'gray' ? 'ost-gray' : 'ost-rgb'
            const result = await runMrcStart(serial, strategy)
            writeJson(res, result.code, result.payload)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/mrc/start route',
  )

  // POST /remote/mrc/stop —— 广播停流
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/mrc/stop',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const serial = body.serial ? String(body.serial) : await resolveSerial(sessionKey)
            if (!serial) return writeError(res, 404, 'no-device', '没有已连接的设备')
            const mrcKey = deviceStreamKey(serial)
            const latch = body.latch !== false
            if (latch) mrcUserStopped.set(mrcKey, Date.now())
            let broadcast = ''
            try {
              broadcast = await mrcBroadcast(serial, false)
            } catch (error) {
              if (latch) mrcUserStopped.delete(mrcKey)
              const message = error instanceof Error ? error.message : String(error)
              return writeError(res, 502, 'mrc-unavailable', 'MRC 停流失败：' + message)
            }
            // 停流后同时拆掉本地上游（独立服务 + 进程内回退）：否则 watch 看门狗会把
            // 「设备被停推」当成掉线自动重连，表现为点了「停止投屏」又自己恢复投屏。
            if (mrcServiceEnabled) {
              const target = mrcControlTarget()
              if (target) {
                // 发往独立服务保持原始 serial（兼容旧版服务进程）；新版服务入口自行归一化为 IP/SN 规范 key
                const stopped = await stopMrcService(target.url, serial, 'user-stop', target.token)
                if (!stopped) debug(`[mrc-stop] service stop failed serial=${serial} url=${target.url}`)
              }
            }
            await mrcHub.stop(mrcKey, 'user-stop').catch(() => {})
            writeJson(res, 200, { ok: true, serial, broadcast: broadcast.trim().split('\n').slice(-1)[0] })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/mrc/stop route',
  )

  // ── MRC 播放页同源反代：面板内 iframe 用同源地址，才能截屏/录屏 ──────
  const mrcViewerBase = async (req) => {
    const sessionKey = sessionOf(req)
    const serial = serialOf(req) || (await resolveSerial(sessionKey))
    return { serial, base: mrcBase(serial) }
  }

  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/mrc/viewer',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            const { base, serial } = await mrcViewerBase(req)
            if (!base) return writeError(res, 404, 'no-device', '没有已连接的设备')
            const caps = await capabilitiesForSerial(serial, sessionOf(req))
            if (!caps.mrc) return writeError(res, 400, 'mrc-unsupported', `设备 ${serial} 未配置 MRC 能力（仅 Rokid 设备支持）`)
            const response = await fetch(base + '/video', { signal: AbortSignal.timeout(3000) })
            if (!response.ok) {
              return writeError(res, 502, 'mrc-unavailable', 'MRC 播放页不可用：HTTP ' + response.status)
            }
            let html = await response.text()
            // 相对端点改写到反代前缀（带上原 serial，避免多设备页面串台）；EventSource 关掉，页面自带 500ms 状态轮询兜底。
            const qs = serial ? '?serial=' + encodeURIComponent(serial) : ''
            html = html
              .replaceAll('fetch("/status"', 'fetch("/remote/mrc/viewer/status' + qs + '"')
              .replaceAll('fetch("/offer"', 'fetch("/remote/mrc/viewer/offer' + qs + '"')
              .replace('<head>', '<head><script>window.EventSource=undefined;</script>')
            res.writeHead(200, {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
            })
            res.end(html)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/mrc/viewer route',
  )

  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/mrc/viewer/status',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            const { base, serial } = await mrcViewerBase(req)
            if (!base) return writeError(res, 404, 'no-device', '没有已连接的设备')
            const caps = await capabilitiesForSerial(serial, sessionOf(req))
            if (!caps.mrc) return writeError(res, 400, 'mrc-unsupported', `设备 ${serial} 未配置 MRC 能力（仅 Rokid 设备支持）`)
            const response = await fetch(base + '/status', { signal: AbortSignal.timeout(1500) })
            const text = await response.text()
            res.writeHead(response.status, {
              'content-type': response.headers.get('content-type') || 'application/json',
              'cache-control': 'no-store',
            })
            res.end(text)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/mrc/viewer/status route',
  )

  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/mrc/viewer/offer',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const { base, serial } = await mrcViewerBase(req)
            if (!base) return writeError(res, 404, 'no-device', '没有已连接的设备')
            const caps = await capabilitiesForSerial(serial, sessionOf(req))
            if (!caps.mrc) return writeError(res, 400, 'mrc-unsupported', `设备 ${serial} 未配置 MRC 能力（仅 Rokid 设备支持）`)
            const body = await readBody(req)
            const response = await fetch(base + '/offer', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(8000),
            })
            const text = await response.text()
            res.writeHead(response.status, {
              'content-type': response.headers.get('content-type') || 'application/json',
              'cache-control': 'no-store',
            })
            res.end(text)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/mrc/viewer/offer route',
  )

  // GET /remote/mrc/stream —— WebSocket：独立 MRC 服务（跨宿主共享）优先，
  // 服务不可用时 fail-open 回退进程内 MrcHub。
  //
  // 设备侧 maxViewers=1：同一台设备全机唯一上游由 standalone/mrc-service.js 的 MrcHub 持有，
  // 所有宿主面板经本路由代理接入；归属由 src/lease.js 抢占式租约决定（聚焦即抢、失焦保留、
  // 隐藏保留 active/租约，断开/停止让出）。ROKID_REMOTE_MRC_SERVICE=0 时禁用独立服务与租约（单进程行为）。
  const mrcServiceEnabled = process.env.ROKID_REMOTE_MRC_SERVICE !== '0'
  const mrcLease = mrcServiceEnabled ? new DeviceLease({ dir: mrcLeaseDir() }) : null
  const mrcHub = new MrcHub({
    log: debug,
    resolveBase: (serial) => mrcBase(serial),
    // 投屏流（HTTP）先于 adb 恢复时：上游一连上就踢 adb 重连，别等 watchdog 的退避
    onConnected: () => kickReconnect(),
    onStartError: (serial, error) => {
      if (!isLocalNetworkBlockedError(error)) return
      const base = mrcBase(serial)
      if (!base) return
      probeUrlWithCurl(base + '/status', 1500)
        .then((reachable) => {
          if (!reachable) return
          mrcHostNetworkBlocked = true
          mrcHostNetworkCheckedAt = Date.now()
          mrcHostPermissionErrorAt = Date.now()
        })
        .catch(() => {})
    },
    lease: mrcLease,
    participant: { id: participantId(), app: appLabel(), pid: process.pid },
  })

  // 独立服务上游 connected 时通过 state 消息通知宿主补踢 adb 重连（替代内嵌 Hub 的 onConnected）
  let lastServiceConnectedKick = 0
  const notifyServiceConnected = () => {
    const now = Date.now()
    if (now - lastServiceConnectedKick < 1000) return
    lastServiceConnectedKick = now
    try {
      kickReconnect()
    } catch {
      /* ignore */
    }
  }

  // 宿主 WS 面板 ↔ 独立 MRC 服务透明代理：透传 presence/refresh、config/state/二进制帧与 close reason
  const proxyMrcStreamToService = (req, socket, head, panelUrl, serial, service) => {
    if (!socket || socket.destroyed) return
    const clientId = panelUrl.searchParams.get('clientId') || randomUUID()
    const wsUrl = buildServiceStreamUrl(service.url, panelUrl, {
      serial,
      clientId,
      app: appLabel(),
      participant: participantId(),
      pid: process.pid,
      token: service.token || '',
    })
    const pending = []
    let gateway = null
    let panel = null
    const closePanel = (code, reason) => {
      if (!panel || panel.closed) return
      try {
        panel.close(code, reason)
      } catch {
        /* 已断 */
      }
    }
    const sendToPanel = (payload) => {
      if (!panel || panel.closed) return
      try {
        panel.send(payload)
      } catch {
        /* 面板已断/写失败 */
      }
    }
    panel = upgradeToWebSocket(req, socket, head, {
      onMessage: (data, isText) => {
        if (!isText) return
        const text = data.toString('utf8')
        if (gateway && gateway.readyState === 1) {
          try {
            gateway.send(text)
          } catch {
            /* 已断 */
          }
        } else if (pending.length < 100) {
          pending.push(text)
        }
      },
      onClose: (info) => {
        const reason = info && info.reason ? String(info.reason) : ''
        if (gateway) {
          const gw = gateway
          gateway = null
          try {
            gw.close(1000, reason)
          } catch {
            /* 已断 */
          }
        }
      },
      onError: (error) => debug('[mrc-proxy] panel error: ' + (error && error.message)),
    })
    if (!panel) return
    try {
      if (typeof globalThis.WebSocket !== 'function') throw new Error('WebSocket unavailable')
      gateway = new WebSocket(wsUrl)
      gateway.binaryType = 'arraybuffer'
    } catch {
      closePanel(1011, 'mrc-service-unavailable')
      return
    }
    const gw = gateway
    gw.onopen = () => {
      if (gateway !== gw) return
      for (const text of pending.splice(0)) {
        try {
          gw.send(text)
        } catch {
          /* 已断 */
        }
      }
    }
    gw.onmessage = (event) => {
      if (!panel || panel.closed) return
      const data = event.data
      if (typeof data === 'string') {
        sendToPanel(data)
        if (data.includes('"type":"state"')) {
          try {
            const msg = JSON.parse(data)
            if (msg && msg.type === 'state' && msg.state === 'connected') notifyServiceConnected()
          } catch {
            /* 非 JSON 忽略 */
          }
        }
      } else if (data instanceof ArrayBuffer) {
        sendToPanel(Buffer.from(data))
      } else if (ArrayBuffer.isView(data)) {
        sendToPanel(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
      } else if (data && typeof data.arrayBuffer === 'function') {
        data
          .arrayBuffer()
          .then((buf) => sendToPanel(Buffer.from(buf)))
          .catch(() => {})
      }
    }
    gw.onclose = (event) => {
      if (gateway === gw) gateway = null
      const rawCode = event && Number.isInteger(event.code) ? event.code : 1000
      const code = rawCode === 1006 || rawCode < 1000 ? 1011 : rawCode
      const reason = (event && event.reason) || 'mrc-service-closed'
      closePanel(code, reason)
    }
    gw.onerror = () => {
      if (gateway === gw) gateway = null
      try {
        gw.close()
      } catch {
        /* ignore */
      }
      closePanel(1011, 'mrc-service-error')
    }
    debug(`[mrc-proxy] serial=${serial} clientId=${clientId} -> ${service.url}`)
  }
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: '/remote/mrc/stream',
        handler: async (req, socket, head) => {
          if (!fence(req)) {
            socket.destroy()
            return
          }
          const url = new URL(req.url, 'http://localhost')
          const requested = url.searchParams.get('serial') || undefined
          const sessionKey = sessionKeyOf(req, url)
          let serial = requested
          try {
            serial = requested || (await resolveSerial(sessionKey))
          } catch {
            serial = null
          }
          if (!serial) {
            const conn = upgradeToWebSocket(req, socket, head, {})
            if (conn) {
              conn.text(JSON.stringify({ type: 'error', message: '未找到可用设备（adb devices 为空）' }))
              conn.close(1011, 'no-device')
            }
            return
          }
          const streamCaps = await capabilitiesForSerial(serial, sessionKey)
          if (!streamCaps.mrc) {
            const conn = upgradeToWebSocket(req, socket, head, {})
            if (conn) {
              conn.text(JSON.stringify({ type: 'error', code: 'mrc-unsupported', message: '当前设备未配置 MRC 能力（仅 Rokid 设备支持）' }))
              conn.close(1008, 'mrc-unsupported')
            }
            return
          }
          if (!mrcBase(serial)) {
            const conn = upgradeToWebSocket(req, socket, head, {})
            if (conn) {
              conn.text(JSON.stringify({ type: 'error', message: '设备没有可用 IP（adb 未走 TCP）' }))
              conn.close(1011, 'no-device-ip')
            }
            return
          }
          const mrcKey = deviceStreamKey(serial)
          if (mrcUserStopped.has(mrcKey)) {
            const guarded = upgradeToWebSocket(req, socket, head, {})
            if (guarded) {
              guarded.text(JSON.stringify({ type: 'error', code: 'stopped', message: '已停止投屏，点「开始投屏」可恢复' }))
              guarded.close(1000, 'mrc-stopped')
            }
            return
          }
          if (socket.destroyed) return
          if (mrcServiceEnabled && typeof globalThis.WebSocket === 'function') {
            // 首次连接时先做一次权限/可达性判定（短缓存），避免 blocked 状态尚未写入就 spawn 坏服务
            if (Date.now() - mrcHostNetworkCheckedAt > 3000) {
              await mrcStatus(serial).catch(() => null)
              if (socket.destroyed) return
            }
            const service = await ensureMrcService({
              log: debug,
              spawnWaitMs: 4000,
              // 宿主进程本地网络权限失效时不要再由它拉起新的 MRC 服务（会同样失败），
              // 复用 registry 里其它健康宿主拉起的服务即可；没有服务时交给修复/其它宿主。
              spawn: !mrcHostNetworkBlocked,
            }).catch(() => null)
            if (socket.destroyed) return
            if (service) {
              // 代理给独立服务传原始 serial：旧服务可直接工作，新服务在入口统一转规范 key（IP/SN）
              proxyMrcStreamToService(req, socket, head, url, serial, service)
              return
            }
            if (mrcHostNetworkBlocked) {
              // 本宿主进程权限失效且没有其它健康宿主拉起的服务：拒绝进内嵌 Hub，
              // 避免在坏权限宿主里创建租约/上游反过来阻塞健康宿主接手。
              const blocked = upgradeToWebSocket(req, socket, head, {})
              if (blocked) {
                blocked.text(
                  JSON.stringify({
                    type: 'error',
                    code: 'local-network-permission',
                    message: '当前宿主进程缺少 macOS 本地网络权限，请点击「一键修复连接」或重启应用',
                  }),
                )
                blocked.close(1011, 'local-network-permission')
              }
              return
            }
          }
          const initialPresence = {
            visible: url.searchParams.get('visible') !== '0',
            focused: url.searchParams.get('focused') !== '0',
            since: Number(url.searchParams.get('since')) || undefined,
            interactAt: Number(url.searchParams.get('interactAt')) || 0,
            clientId: url.searchParams.get('clientId') || randomUUID(),
            app: appLabel(),
            participant: participantId(),
            pid: process.pid,
          }
          let conn = null
          conn = upgradeToWebSocket(req, socket, head, {
            onMessage: (data, isText) => {
              // 控制消息：presence 上报可见/焦点/交互时间（Hub 仲裁 active）；
              // refresh 是解码积压/跳帧后请求立刻出 IDR（PLI）。
              if (!isText) return
              try {
                const msg = JSON.parse(data.toString('utf8'))
                if (msg && msg.type === 'refresh') mrcHub.requestKeyframe(mrcKey)
                else if (msg && msg.type === 'presence') mrcHub.updatePresence(mrcKey, conn, msg)
              } catch {
                /* 非 JSON 忽略 */
              }
            },
            onClose: (info) => mrcHub.unsubscribe(mrcKey, conn, info ? info.reason : ''),
            onError: (error) => debug('[mrc-stream] ' + (error && error.message)),
          })
          if (!conn) return
          mrcHub.subscribe(mrcKey, conn, initialPresence)
        },
      }),
    'rokid-remote: /remote/mrc/stream WebSocket',
  )

  ctx.effect(
    () => () => {
      mrcHub.dispose().catch(() => {})
    },
    'rokid-remote: mrc hub dispose',
  )

  // POST /remote/bridge —— UXR 测试桥调用（校验 + 错误码 → HTTP 状态映射）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/bridge',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            if (!body.tool) return writeError(res, 400, 'bad-request', 'tool 必填')
            const sessionKey = sessionOf(req)
            const bridgeSerial = body.serial ? String(body.serial) : undefined
            const caps = await capabilitiesForSerial(bridgeSerial, sessionKey)
            if (!caps.uxr) {
              return writeError(
                res,
                400,
                'uxr-unsupported',
                `设备 ${bridgeSerial || '当前设备'} 未配置 UXR 控制器能力（仅 Rokid 设备支持）`,
              )
            }
            const out = await callBridgeRecovering(body.tool, body.args || {}, bridgeSerial, sessionKey)
            writeJson(res, out.ok ? 200 : bridgeHttpStatus(out), out)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/bridge route',
  )

  // POST /remote/bridge/connect —— 写桥端口 + adb forward + 探活
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/bridge/connect',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const caps = await capabilitiesForSerial(body.serial ? String(body.serial) : undefined, sessionKey)
            if (!caps.uxr) {
              return writeError(
                res,
                400,
                'uxr-unsupported',
                `设备 ${body.serial || '当前设备'} 未配置 UXR 控制器能力（仅 Rokid 设备支持）`,
              )
            }
            const conf = await readConfigForSession(sessionKey)
            const current = await resolveBridgeTarget(conf)
            const port = Number(body.port) || current.port || DEFAULT_BRIDGE_PORT
            const remotePort = Number(body.remotePort) || Number(conf.bridgeRemotePort) || port
            if (!Number.isInteger(port) || port <= 0 || port > 65535) {
              return writeError(res, 400, 'bad-request', '桥端口必填（1..65535）')
            }
            // 端口落到本会话配置，面板下次打开可回填；env 存在时仍以 env 为准（见 resolveBridgeTarget）
            await writeConfigForSession(sessionKey, { bridgePort: port, bridgeRemotePort: remotePort })
            const serial = body.serial ? String(body.serial) : (await resolveSerial(sessionKey)) || undefined
            const forward = await bridgeForward({ port, remotePort, serial })
            if (!forward.ok) {
              invalidateBridge()
              return writeJson(res, 502, {
                ok: false,
                code: forward.code || 'forward-failed',
                message: forward.message || 'adb forward 失败',
                port,
                remotePort,
              })
            }
            invalidateBridge()
            resetBridgeClients()
            const status = await bridgeStatus({
              config: { ...conf, serial: serial || conf.serial || null, bridgePort: port, bridgeRemotePort: remotePort },
            })
            writeJson(res, 200, {
              ok: true,
              port,
              remotePort,
              serial: serial || null,
              forwarded: true,
              reachable: status.reachable,
              health: status.health,
              error: status.error,
            })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/bridge/connect route',
  )

  // POST /remote/bridge/disconnect —— 拆除 adb forward（保留配置里的端口）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/bridge/disconnect',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const sessionKey = sessionOf(req)
            const current = await resolveBridgeTarget(await readConfigForSession(sessionKey))
            const port = Number(body.port) || current.port || 0
            if (!Number.isInteger(port) || port <= 0) {
              return writeError(res, 400, 'bad-request', '没有可拆除的桥端口')
            }
            const serial = body.serial ? String(body.serial) : (await resolveSerial(sessionKey)) || undefined
            const out = await bridgeUnforward({ port, serial })
            invalidateBridge()
            writeJson(res, out.ok ? 200 : 502, { ...out, serial: serial || null })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/bridge/disconnect route',
  )

  // GET /remote/scrcpy —— scrcpy 会话状态（独立服务优先，失败/未启用回退内嵌 Hub）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/scrcpy',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'GET') return writeError(res, 405, 'method-error', 'method not allowed')
            if (scrcpyServiceEnabled) {
              const service = await ensureScrcpyService({ spawn: false, timeoutMs: 500, log: debug }).catch(() => null)
              if (service) {
                const state = await fetchScrcpyServiceState(service.url, service.token).catch(() => null)
                if (state && Array.isArray(state.entries)) {
                  const sessions = state.entries.map((entry) => ({
                    clients: entry.clients,
                    ...(entry.session || { running: false, serial: entry.serial }),
                  }))
                  return writeJson(res, 200, { ok: true, sessions })
                }
              }
            }
            writeJson(res, 200, { ok: true, sessions: hub.stateList() })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/scrcpy route',
  )

  // POST /remote/scrcpy/stop —— 停会话（不带 serial 时全停；独立服务与内嵌 Hub 都停）
  ctx.effect(
    () =>
      registerRoute({
        kind: 'exact',
        path: '/remote/scrcpy/stop',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const serial = body.serial ? String(body.serial) : ''
            if (scrcpyServiceEnabled) {
              const target = scrcpyControlTarget()
              if (target) await stopScrcpyService(target.url, serial, 'user-stop', target.token).catch(() => null)
            }
            await hub.stop(serial || undefined)
            writeJson(res, 200, { ok: true })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'rokid-remote: /remote/scrcpy/stop route',
  )

  // GET /remote/stream —— WebSocket：H264 帧下发 + 触摸/控制指令
  // 独立 scrcpy 服务优先（跨宿主单上游 + active/standby），服务不可用 fail-open 回退内嵌 Hub。
  const streamWss = { clients: new Set() }
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: '/remote/stream',
        handler: async (req, socket, head) => {
          if (!fence(req)) {
            socket.destroy()
            return
          }
          const url = new URL(req.url, 'http://localhost')
          const requested = url.searchParams.get('serial') || undefined
          const displayParam = url.searchParams.get('displayId')
          const displayId = displayParam === null ? undefined : Number(displayParam)
          const sessionKey = sessionKeyOf(req, url)
          const clientId = url.searchParams.get('clientId') || randomUUID()
          const overrides = {
            maxSize: Number(url.searchParams.get('maxSize')) || undefined,
            bitRate: Number(url.searchParams.get('bitRate')) || undefined,
            maxFps: Number(url.searchParams.get('maxFps')) || undefined,
            displayId: Number.isInteger(displayId) && displayId >= 0 ? displayId : undefined,
            sessionKey,
          }

          let serial = requested
          try {
            serial = requested || (await resolveSerial(sessionKey))
          } catch {
            serial = null
          }
          if (!serial) {
            const conn = upgradeToWebSocket(req, socket, head, {})
            if (conn) {
              conn.text(JSON.stringify({ type: 'error', message: '未找到可用设备（adb devices 为空）' }))
              conn.close(1011, 'no-device')
            }
            return
          }

          const latestSenders = new Map()
          const callSessionBridge = makeSessionBridgeCaller(sessionKey, serial)
          const handleControl = (target, parsed) => {
            if (!target || !parsed || parsed.type !== 'control') return
            const tool = typeof parsed.tool === 'string' ? parsed.tool : ''
            const args = parsed.args && typeof parsed.args === 'object' ? parsed.args : {}
            if (COALESCE_TOOLS.has(tool)) {
              let sender = latestSenders.get(tool)
              if (!sender) {
                sender = createLatestSender(async (next) => {
                  try {
                    await callSessionBridge(tool, next)
                  } catch (error) {
                    debug('[control] ' + tool + ' ' + (error instanceof Error ? error.message : String(error)))
                  }
                })
                latestSenders.set(tool, sender)
              }
              sender.push(args)
              return
            }
            callSessionBridge(tool, args)
              .then((result) => {
                try {
                  target.text(JSON.stringify({ type: 'control', tool, result }))
                } catch {
                  /* 对端已断 */
                }
              })
              .catch((error) => {
                try {
                  target.text(
                    JSON.stringify({
                      type: 'control',
                      tool,
                      result: { ok: false, code: 'bridge-error', message: error instanceof Error ? error.message : String(error) },
                    }),
                  )
                } catch {
                  /* 对端已断 */
                }
              })
          }

          if (scrcpyServiceEnabled && typeof globalThis.WebSocket === 'function') {
            const service = await ensureScrcpyService({ log: debug, spawnWaitMs: 4000 }).catch(() => null)
            if (socket.destroyed) return
            if (service) {
              proxyScrcpyStreamToService(req, socket, head, url, serial, service, {
                onControl: (panel, parsed) => handleControl(panel, parsed),
              })
              return
            }
          }

          const initialPresence = {
            visible: url.searchParams.get('visible') !== '0',
            focused: url.searchParams.get('focused') !== '0',
            since: Number(url.searchParams.get('since')) || undefined,
            interactAt: Number(url.searchParams.get('interactAt')) || 0,
            clientId,
            app: appLabel(),
            participant: participantId(),
            pid: process.pid,
          }
          const localOverrides = { ...overrides, presence: initialPresence }
          let conn = null
          conn = upgradeToWebSocket(req, socket, head, {
            onMessage: (data, isText) => {
              if (!isText) return
              const raw = data.toString('utf8')
              let parsed = null
              try {
                parsed = JSON.parse(raw)
              } catch {
                parsed = null
              }
              if (parsed && parsed.type === 'control') {
                handleControl(conn, parsed)
                return
              }
              if (parsed && parsed.type === 'presence') {
                hub.updatePresence(serial, conn, parsed)
                return
              }
              if (parsed && parsed.type === 'refresh') {
                hub.reset(serial).catch(() => {})
                return
              }
              const result = hub.handleClientMessage(serial, raw, conn)
              if (!result.ok && process.env.ROKID_REMOTE_DEBUG) debug('[stream] ' + JSON.stringify(result))
            },
            onClose: (info) => {
              streamWss.clients.delete(conn)
              hub.removeClient(serial, conn, info && info.reason ? String(info.reason) : '')
            },
            onError: (error) => debug('[stream] ' + (error && error.message)),
          })
          if (!conn) return
          streamWss.clients.add(conn)

          try {
            await hub.addClient(serial, conn, localOverrides)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            try {
              conn.text(JSON.stringify({ type: 'error', message }))
              conn.close(1011, 'scrcpy-start-failed')
            } catch {
              /* 对端已断 */
            }
            streamWss.clients.delete(conn)
            hub.removeClient(serial, conn, 'start-failed')
          }
        },
      }),
    'rokid-remote: /remote/stream WebSocket',
  )

  ctx.effect(
    () => () => {
      for (const conn of streamWss.clients) {
        try {
          conn.close(1001, 'plugin-unload')
        } catch {
          /* ignore */
        }
      }
      streamWss.clients.clear()
    },
    'rokid-remote: /remote/stream dispose',
  )

  // /remote/control —— 控制小消息专用 WebSocket（触摸 / 桥指令），与视频帧分流
  //
  // 背景：视频帧（10–30KB/帧）和触摸 JSON 挤在 /remote/stream 同一条 TCP 上，
  // WiFi 一抖就队头阻塞，触摸延迟被码率绑定；这里只跑小消息，帧仍走 /remote/stream。
  const controlWss = { clients: new Set() }
  // 绝对状态类控制指令：高频发送时只送最新（见 lib/coalesce.js）
  // input.hover 是增量语义（dx/dy），latest-wins 会丢位移，不做合并
const COALESCE_TOOLS = new Set(['input.pointer', 'camera.set_pose'])
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: '/remote/control',
        handler: async (req, socket, head) => {
          if (!fence(req)) {
            socket.destroy()
            return
          }
          const url = new URL(req.url, 'http://localhost')
          const requested = url.searchParams.get('serial') || undefined
          const sessionKey = sessionKeyOf(req, url)
          let serial = requested
          try {
            serial = requested || (await resolveSerial(sessionKey))
          } catch {
            serial = null
          }
          if (!serial) {
            const conn = upgradeToWebSocket(req, socket, head, {})
            if (conn) {
              conn.text(JSON.stringify({ type: 'error', message: '未找到可用设备（adb devices 为空）' }))
              conn.close(1011, 'no-device')
            }
            return
          }
          const controlClientId = url.searchParams.get('clientId') || ''
          const controlOwnerId = controlClientId ? `${participantId()}:${controlClientId}` : ''
          let conn = null
          const latestSenders = new Map()
          const callSessionBridge = makeSessionBridgeCaller(sessionKey, serial)
          let touchChain = Promise.resolve()
          const forwardTouch = (raw, parsed) => {
            const target = scrcpyServiceEnabled ? scrcpyControlTarget() : null
            const sender = controlOwnerId ? { ownerId: controlOwnerId } : null
            if (target) {
              touchChain = touchChain
                .then(async () => {
                  const result = await touchScrcpyService(target.url, serial, parsed, target.token, controlOwnerId)
                  if (!result || !result.ok) hub.handleClientMessage(serial, raw, sender)
                })
                .catch(() => {
                  hub.handleClientMessage(serial, raw, sender)
                })
              return
            }
            hub.handleClientMessage(serial, raw, sender)
          }
          conn = upgradeToWebSocket(req, socket, head, {
            onMessage: (data, isText) => {
              if (!isText) return
              const raw = data.toString('utf8')
              let parsed = null
              try {
                parsed = JSON.parse(raw)
              } catch {
                parsed = null
              }
              if (parsed && parsed.type === 'touch') {
                forwardTouch(raw, parsed)
                return
              }
              if (parsed && parsed.type === 'control') {
                const tool = typeof parsed.tool === 'string' ? parsed.tool : ''
                const args = parsed.args && typeof parsed.args === 'object' ? parsed.args : {}
                if (COALESCE_TOOLS.has(tool)) {
                  // 指针/姿态类是绝对状态且高频：只保留最新一条，避免串行回包排队把延迟越拖越大
                  let sender = latestSenders.get(tool)
                  if (!sender) {
                    sender = createLatestSender(async (next) => {
                      try {
                        await callSessionBridge(tool, next)
                      } catch (error) {
                        debug('[control] ' + tool + ' ' + (error instanceof Error ? error.message : String(error)))
                      }
                    })
                    latestSenders.set(tool, sender)
                  }
                  sender.push(args)
                  return
                }
                callSessionBridge(tool, args)
                  .then((result) => {
                    try {
                      conn.text(JSON.stringify({ type: 'control', tool, result }))
                    } catch {
                      /* 对端已断 */
                    }
                  })
                  .catch((error) => {
                    try {
                      conn.text(
                        JSON.stringify({
                          type: 'control',
                          tool,
                          result: { ok: false, code: 'bridge-error', message: error instanceof Error ? error.message : String(error) },
                        }),
                      )
                    } catch {
                      /* 对端已断 */
                    }
                  })
                return
              }
              hub.handleClientMessage(serial, raw)
            },
            onClose: () => {
              controlWss.clients.delete(conn)
            },
            onError: (error) => debug('[control] ' + (error && error.message)),
          })
          if (conn) controlWss.clients.add(conn)
        },
      }),
    'rokid-remote: /remote/control WebSocket',
  )
  ctx.effect(
    () => () => {
      for (const conn of controlWss.clients) {
        try {
          conn.close(1001, 'plugin-unload')
        } catch {
          /* ignore */
        }
      }
      controlWss.clients.clear()
    },
    'rokid-remote: /remote/control dispose',
  )

  // 进程内调用已注册的 /remote/* 路由（供 agent 工具 rokid_remote 复用同一套实现）
  function invokeRoute(method, routePath, body) {
    const pathname = String(routePath || '').split('?')[0]
    const handler = localRoutes.get(pathname)
    if (!handler) return Promise.reject(new Error('route-not-found: ' + pathname))
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
      const req = new Readable({ read() {} })
      req.method = method
      req.url = routePath
      req.headers = payload
        ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
        : {}
      let status = 200
      const headers = {}
      const chunks = []
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        const bytes = Buffer.concat(chunks)
        resolve({ status, headers, text: bytes.toString('utf8'), bytes })
      }
      const res = {
        get statusCode() {
          return status
        },
        set statusCode(value) {
          status = Number(value) || 200
        },
        setHeader(key, value) {
          headers[String(key).toLowerCase()] = value
        },
        getHeader(key) {
          return headers[String(key).toLowerCase()]
        },
        writeHead(code, values) {
          status = Number(code) || 200
          if (values && typeof values === 'object') {
            for (const [key, value] of Object.entries(values)) this.setHeader(key, value)
          }
          return this
        },
        write(chunk) {
          if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          return true
        },
        end(chunk) {
          if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
          finish()
        },
        destroy() {
          finish()
        },
        on() {
          return this
        },
        once() {
          return this
        },
      }
      if (payload) req.push(payload)
      req.push(null)
      localInvokeDepth += 1
      let result
      try {
        result = handler(req, res)
      } catch (error) {
        localInvokeDepth -= 1
        reject(error)
        return
      }
      localInvokeDepth -= 1
      Promise.resolve(result).catch((error) => {
        if (!settled) {
          settled = true
          reject(error)
        }
      })
    })
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    ctx.effect(() => {
      try {
        return ctx.tools.register(makeRokidRemoteTool({ invoke: invokeRoute }))
      } catch (error) {
        console.error('[rokid-remote] rokid_remote tool registration skipped:', error)
        return () => {}
      }
    }, 'rokid-remote: rokid_remote tool')
  }
}
