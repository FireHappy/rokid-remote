// Orbit UXR —— 服务端（cordis 插件）
//
// 只读/输入路由（全部走宿主连接认证围栏）：
//   GET  /orbit/state                 → { ok, device, bridge, screen }
//   GET  /orbit/screenshot?serial=    → image/png
//   POST /orbit/tap        {x,y,normalized?,serial?}
//   POST /orbit/swipe      {from,to,durationMs,normalized?,serial?}
//   POST /orbit/key        {keycode,serial?}
//   POST /orbit/connect    {serial}
//   POST /orbit/bridge     {tool,args}  → 透传 UXR Test Bridge（未接入时返回 bridge-not-configured）
//
// 说明：设备输入走 adb；UXR SDK 侧的测试模式（相机父级、Ray 控制、SDK 状态）
// 由目标 app 内的 Test Bridge 提供，插件只负责本地通道转发。

import {
  connect,
  deviceState,
  keyevent,
  listDevices,
  resolveSerial,
  screencap,
  screenSize,
  swipe,
  tap,
} from '../src/device.js'
import { bridgeConfigured, callBridge } from '../src/bridge.js'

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
              device,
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
            if (!body.serial) return writeError(res, 400, 'bad-request', 'serial 必填')
            const done = await connect(String(body.serial))
            const devices = await listDevices()
            writeJson(res, 200, { ok: true, connect: done, devices })
          } catch (error) {
            fail(res, error)
          }
        },
      }),
    'orbit-uxr: /orbit/connect route',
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
}
