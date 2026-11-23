// Orbit UXR —— 服务端（cordis 插件）
//
// 只读/输入路由（全部走宿主连接认证围栏）：
//   GET  /orbit/state                 → { ok, device, bridge }（设备详情/Display 列表/displayId）
//   GET  /orbit/screenshot?serial=    → image/png
//   POST /orbit/tap        {x,y,normalized?,serial?}
//   POST /orbit/swipe      {from,to,durationMs,normalized?,serial?}
//   POST /orbit/key        {keycode,serial?}
//   POST /orbit/connect    {serial} 或 {host,port}
//   POST /orbit/display    {displayId,serial?}  → 切 Display 并重开该设备投屏会话
//   POST /orbit/bridge     {tool,args}  → 透传 UXR Test Bridge（未接入时返回 bridge-not-configured）
//   GET  /orbit/scrcpy                → scrcpy 会话状态
//   POST /orbit/scrcpy/stop           → 停掉会话 {serial?}
//   GET  /orbit/stream (WebSocket)    → H264 实时流 + 触摸注入（query 支持 displayId）
//
// 说明：实时画面与控制走 scrcpy 协议（见 src/scrcpy/）；adb 只作为兜底通道
// （截图/单次 tap）。UXR SDK 侧的测试模式（相机父级、Ray 控制、SDK 状态）
// 由目标 app 内的 Test Bridge 提供，插件只负责本地通道转发。
//
// 自动重连：与 master 的设备模块一致，每 10s 检查一次配置里的 TCP serial，
// 掉线就重新 adb connect（只处理 host:port 形态，USB/模拟器交给 adb 自己）。

import {
  connect,
  deviceState,
  keyevent,
  listDevices,
  readConfig,
  resolveSerial,
  screencap,
  screenSize,
  swipe,
  tap,
  writeConfig,
} from '../src/device.js'
import { bridgeConfigured, callBridge } from '../src/bridge.js'
import { ScrcpyHub } from '../src/scrcpy/hub.js'
import { upgradeToWebSocket } from '../src/ws.js'

export const name = 'orbit-uxr'

export const inject = ['webServer', 'connection']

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

export function apply(ctx) {
  const fence = (req) => ctx.connection.requestRejection(req) === undefined
  const forbidden = (res) =>
    writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })

  const serialOf = (req) => queryOf(req).get('serial') || undefined

  // scrcpy 会话中枢：一次装载、多页签共享；插件卸载时一并释放
  const debug = (line) => {
    if (process.env.ORBIT_DEBUG) console.log('[orbit-uxr]', line)
  }
  const hub = new ScrcpyHub({
    adbBin: process.env.ORBIT_ADB,
    serverJar: process.env.ORBIT_SCRCPY_SERVER,
    serverVersion: process.env.ORBIT_SCRCPY_VERSION,
    maxSize: Number(process.env.ORBIT_MAX_SIZE) || undefined,
    bitRate: Number(process.env.ORBIT_BIT_RATE) || undefined,
    maxFps: Number(process.env.ORBIT_MAX_FPS) || undefined,
    log: debug,
  })
  ctx.effect(
    () => () => {
      hub.dispose().catch(() => {})
    },
    'orbit-uxr: scrcpy hub dispose',
  )

  // 10s 自动重连（对齐 master DeviceController 的重连定时器）：只处理配置里的 TCP serial，
  // USB / 模拟器交给 adb 自己；用 unref 定时器，插件卸载或测试结束都不会吊住进程。
  const reconnectTimer = setInterval(async () => {
    try {
      const conf = await readConfig()
      const target =
        process.env.ORBIT_SERIAL ||
        conf.serial ||
        (conf.host && conf.port ? `${conf.host}:${conf.port}` : '')
      if (!target || !String(target).includes(':')) return
      const devices = await listDevices()
      if (devices.some((device) => device.serial === target && device.state === 'device')) return
      debug('[reconnect] ' + target)
      await connect(String(target))
    } catch (error) {
      debug('[reconnect] ' + (error instanceof Error ? error.message : String(error)))
    }
  }, 10_000)
  reconnectTimer.unref?.()
  ctx.effect(() => () => clearInterval(reconnectTimer), 'orbit-uxr: auto-reconnect timer')

  // GET /orbit/state
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/state',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'GET') return writeError(res, 405, 'method-error', 'method not allowed')
            const serial = serialOf(req) || (await resolveSerial())
            let device = { connected: false, serial: serial || null, devices: [] }
            try {
              device = await deviceState(serial)
            } catch (error) {
              device = { connected: false, serial: serial || null, error: String(error) }
            }
            writeJson(res, 200, {
              ok: true,
              device: {
                ...device,
                displayId: device.displayId === undefined ? null : device.displayId,
              },
              bridge: { configured: bridgeConfigured() },
            })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/state route',
  )

  // GET /orbit/screenshot
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/screenshot',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'GET') return writeError(res, 405, 'method-error', 'method not allowed')
            const serial = serialOf(req) || (await resolveSerial())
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
    'orbit-uxr: /orbit/screenshot route',
  )

  // POST /orbit/tap
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/tap',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const serial = body.serial || (await resolveSerial())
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
    'orbit-uxr: /orbit/tap route',
  )

  // POST /orbit/swipe
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/swipe',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const serial = body.serial || (await resolveSerial())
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
    'orbit-uxr: /orbit/swipe route',
  )

  // POST /orbit/key
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/key',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const serial = body.serial || (await resolveSerial())
            if (!serial) return writeError(res, 503, 'no-device', '未找到可用设备')
            if (body.keycode === undefined) return writeError(res, 400, 'bad-request', 'keycode 必填')
            const done = await keyevent(serial, body.keycode)
            writeJson(res, 200, { ok: true, serial, ...done })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/key route',
  )

  // POST /orbit/connect
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/connect',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const host = body.host ? String(body.host).trim() : ''
            const port = body.port === undefined ? 5555 : Number(body.port) || 5555
            const serial = body.serial ? String(body.serial) : host ? `${host}:${port}` : ''
            if (!serial) return writeError(res, 400, 'bad-request', 'serial 或 host/port 必填')
            if (host) await writeConfig({ host, port })
            const done = await connect(serial)
            const devices = await listDevices()
            writeJson(res, 200, { ok: true, serial, connect: done, devices })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/connect route',
  )

  // POST /orbit/display —— 切 Display：写回配置并停掉该设备旧投屏会话（下次连流按新 display 起）
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/display',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            const displayId = Number(body.displayId)
            if (!Number.isInteger(displayId) || displayId < 0) {
              return writeError(res, 400, 'bad-request', 'displayId 必须是非负整数')
            }
            await writeConfig({ displayId })
            const serial = body.serial ? String(body.serial) : await resolveSerial()
            if (serial) await hub.stop(serial)
            writeJson(res, 200, { ok: true, serial: serial || null, displayId })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/display route',
  )

  // POST /orbit/bridge —— UXR 测试桥透传
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/bridge',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            if (!body.tool) return writeError(res, 400, 'bad-request', 'tool 必填')
            const out = await callBridge(String(body.tool), body.args || {})
            writeJson(res, out.ok ? 200 : 502, out)
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/bridge route',
  )

  // GET /orbit/scrcpy —— scrcpy 会话状态
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/scrcpy',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'GET') return writeError(res, 405, 'method-error', 'method not allowed')
            writeJson(res, 200, { ok: true, sessions: hub.stateList() })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/scrcpy route',
  )

  // POST /orbit/scrcpy/stop —— 停会话（不带 serial 时全停）
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: '/orbit/scrcpy/stop',
        handler: async (req, res) => {
          try {
            if (!fence(req)) return forbidden(res)
            if (req.method !== 'POST') return writeError(res, 405, 'method-error', 'method not allowed')
            const body = await readBody(req)
            await hub.stop(body.serial ? String(body.serial) : undefined)
            writeJson(res, 200, { ok: true })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/scrcpy/stop route',
  )

  // GET /orbit/stream —— WebSocket：H264 帧下发 + 触摸注入
  const streamWss = { clients: new Set() }
  ctx.effect(
    () =>
      ctx.webServer.registerUpgrade({
        path: '/orbit/stream',
        handler: async (req, socket, head) => {
          if (!fence(req)) {
            socket.destroy()
            return
          }
          const url = new URL(req.url, 'http://localhost')
          const requested = url.searchParams.get('serial') || undefined
          const displayParam = url.searchParams.get('displayId')
          const displayId = displayParam === null ? undefined : Number(displayParam)
          const overrides = {
            maxSize: Number(url.searchParams.get('maxSize')) || undefined,
            bitRate: Number(url.searchParams.get('bitRate')) || undefined,
            maxFps: Number(url.searchParams.get('maxFps')) || undefined,
            displayId: Number.isInteger(displayId) && displayId >= 0 ? displayId : undefined,
          }

          let serial = requested
          try {
            serial = requested || (await resolveSerial())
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

          let conn = null
          conn = upgradeToWebSocket(req, socket, head, {
            onMessage: (data, isText) => {
              if (!isText) return
              const result = hub.handleClientMessage(serial, data.toString('utf8'))
              if (!result.ok && process.env.ORBIT_DEBUG) debug('[stream] ' + JSON.stringify(result))
            },
            onClose: () => {
              streamWss.clients.delete(conn)
              hub.removeClient(serial, conn)
            },
            onError: (error) => debug('[stream] ' + (error && error.message)),
          })
          if (!conn) return
          streamWss.clients.add(conn)

          try {
            await hub.addClient(serial, conn, overrides)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            try {
              conn.text(JSON.stringify({ type: 'error', message }))
              conn.close(1011, 'scrcpy-start-failed')
            } catch {
              /* 对端已断 */
            }
            streamWss.clients.delete(conn)
            hub.removeClient(serial, conn)
          }
        },
      }),
    'orbit-uxr: /orbit/stream WebSocket',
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
    'orbit-uxr: /orbit/stream dispose',
  )
}
