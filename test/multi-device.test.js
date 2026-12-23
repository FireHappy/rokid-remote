// Rokid Remote —— 多页面/多设备隔离测试
//
// 不同页面各自通过 serial 指定设备：切设备（remember:false）不改全局配置，
// display 偏好按 serial 分开存；同设备仍由 hub 按 serial 共享。

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, before, after } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { preferredDisplayId } from '../src/device.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')
const DEVICE_B = '192.168.1.50:5555'

const ENV_KEYS = ['ROKID_REMOTE_ADB', 'ROKID_REMOTE_CONFIG', 'ROKID_REMOTE_SERIAL', 'FAKE_ADB_STATE', 'FAKE_ADB_SERVER', 'FAKE_ADB_FORWARDS', 'FAKE_ADB_DEVICES']

let savedEnv
let tmpDir
let server
let port
let configFile
let routes
let disposers
let originalFetch

function request(method, routePath, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const headers = { ...(extraHeaders || {}) }
    if (payload) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = payload.length
    }
    const req = http.request(
      {
        port,
        host: '127.0.0.1',
        method,
        path: routePath,
        headers,
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          raw += chunk
        })
        res.on('end', () => {
          let json = null
          try {
            json = JSON.parse(raw)
          } catch {
            json = raw
          }
          resolve({ status: res.statusCode, json })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

before(async () => {
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  tmpDir = mkdtempSync(path.join(tmpdir(), 'rokid-multi-device-'))
  const fakeAdb = path.join(tmpDir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const stateFile = path.join(tmpDir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ port: null }))
  configFile = path.join(tmpDir, 'config.json')
  writeFileSync(configFile, JSON.stringify({ serial: 'fake-serial', host: '192.168.1.10', port: 5555 }))
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = configFile
  process.env.FAKE_ADB_STATE = stateFile
  process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
  process.env.FAKE_ADB_FORWARDS = path.join(tmpDir, 'forwards.json')
  process.env.FAKE_ADB_DEVICES = ['List of devices attached', 'fake-serial\tdevice', `${DEVICE_B}\tdevice`, ''].join('\n')

  routes = new Map()
  disposers = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
      registerUpgrade() {
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose || (() => {})
    },
  }
  apply(ctx)
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const route = routes.get(pathname)
    if (!route) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    Promise.resolve(route.handler(req, res)).catch((error) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = server.address().port
})

after(async () => {
  if (originalFetch) globalThis.fetch = originalFetch
  if (server) await new Promise((resolve) => server.close(resolve))
  for (const dispose of disposers.reverse()) {
    try {
      dispose()
    } catch {
      /* ignore */
    }
  }
  rmSync(tmpDir, { recursive: true, force: true })
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

test('preferredDisplayId: 按 serial 取 Display 偏好，全局 displayId 只给默认设备', () => {
  const conf = { serial: 'A', displayId: 2, displays: { B: 0 } }
  assert.equal(preferredDisplayId(conf, 'A'), 2)
  assert.equal(preferredDisplayId(conf, 'B'), 0)
  assert.equal(preferredDisplayId(conf, 'C'), undefined)
  assert.equal(preferredDisplayId({ displayId: 1 }, 'C'), 1)
  assert.equal(preferredDisplayId({ displays: { C: 5 } }, 'C'), 5)
})

test('多页面不同设备：remember:false 切换不改全局配置，状态各按 serial 返回', async () => {
  const beforeConf = JSON.parse(readFileSync(configFile, 'utf8'))
  const switchRes = await request('POST', '/remote/connect', { serial: DEVICE_B, remember: false })
  assert.equal(switchRes.status, 200)
  assert.equal(switchRes.json.ok, true)
  assert.equal(switchRes.json.serial, DEVICE_B)
  assert.equal(switchRes.json.remembered, false)

  const conf = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(conf.serial, beforeConf.serial, 'remember:false 不应改全局 serial')
  assert.equal(conf.host, beforeConf.host)

  const stateA = await request('GET', '/remote/state?serial=fake-serial')
  assert.equal(stateA.json.device.serial, 'fake-serial')
  assert.equal(stateA.json.device.connected, true)
  const stateB = await request('GET', `/remote/state?serial=${encodeURIComponent(DEVICE_B)}`)
  assert.equal(stateB.json.device.serial, DEVICE_B)
  assert.equal(stateB.json.device.connected, true)
})

test('多页面不同设备：Display 偏好按 serial 隔离保存', async () => {
  const before = JSON.parse(readFileSync(configFile, 'utf8'))
  const setB = await request('POST', '/remote/display', { displayId: 0, serial: DEVICE_B })
  assert.equal(setB.status, 200)
  assert.equal(setB.json.ok, true)

  const conf = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(conf.displays[DEVICE_B], 0)
  assert.equal(conf.displayId, before.displayId, '改了 B 的 Display 不应改全局 displayId')

  const stateB = await request('GET', `/remote/state?serial=${encodeURIComponent(DEVICE_B)}`)
  assert.equal(stateB.json.device.displayId, 0)
  const stateA = await request('GET', '/remote/state?serial=fake-serial')
  assert.equal(stateA.json.device.displayId, 2, 'A 仍用默认眼镜屏，不受 B 影响')
})

test('/remote/mrc 支持 ?serial= 指定设备，不串台到默认设备', async () => {
  const seen = []
  originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    return new Response(JSON.stringify({ state: 'idle', width: 0, height: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  try {
    const resB = await request('GET', `/remote/mrc?serial=${encodeURIComponent(DEVICE_B)}`)
    assert.equal(resB.status, 200)
    assert.equal(resB.json.serial, DEVICE_B)
    assert.ok(seen[0].startsWith(`http://192.168.1.50:18080/status`), seen[0])
    const resA = await request('GET', '/remote/mrc?serial=fake-serial')
    assert.equal(resA.json.serial, 'fake-serial')
  } finally {
    globalThis.fetch = originalFetch
    originalFetch = null
  }
})

test('会话配置隔离：配置跟随会话（remember 写会话、默认设备/Display 按会话不同）', async () => {
  // 先把全局 DEVICE_B Display 设为 2，便于区分会话 B 的 0
  const setGlobalDisp = await request('POST', '/remote/display', { displayId: 2, serial: DEVICE_B })
  assert.equal(setGlobalDisp.status, 200)
  const globalBefore = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(globalBefore.displays[DEVICE_B], 2)
  const headerA = { 'x-rokid-session': 'sess-A' }
  const headerB = { 'x-rokid-session': 'sess-B' }

  // 会话 A 用 remember 连接 DEVICE_B：只写会话配置，不改全局默认
  const conn = await request('POST', '/remote/connect', { serial: DEVICE_B }, headerA)
  assert.equal(conn.status, 200)
  assert.equal(conn.json.ok, true)
  const globalAfter = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(globalAfter.serial, globalBefore.serial, '会话 remember 不应改全局 serial')
  assert.equal(globalAfter.host, globalBefore.host)

  // A 无 serial 时解析到会话设备；无会话仍走全局默认
  const stateA = await request('GET', '/remote/state', undefined, headerA)
  assert.equal(stateA.json.device.serial, DEVICE_B)
  const stateGlobal = await request('GET', '/remote/state')
  assert.equal(stateGlobal.json.device.serial, globalBefore.serial)

  // Display 偏好按会话隔离：B 设置 DEVICE_B displayId=0，A 仍走默认（不是 0）
  const dispB = await request('POST', '/remote/display', { displayId: 0, serial: DEVICE_B }, headerB)
  assert.equal(dispB.status, 200)
  const globalDisplay = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(globalDisplay.displays?.[DEVICE_B] ?? null, globalBefore.displays?.[DEVICE_B] ?? null, '会话 Display 不应写全局配置')
  const stateB = await request('GET', `/remote/state?serial=${encodeURIComponent(DEVICE_B)}`, undefined, headerB)
  assert.equal(stateB.json.device.displayId, 0)
  const stateAOther = await request('GET', `/remote/state?serial=${encodeURIComponent(DEVICE_B)}`, undefined, { 'x-rokid-session': 'sess-C' })
  assert.equal(stateAOther.json.device.displayId, 2, '其它会话不受 B 的 Display 偏好影响，继续用全局默认 2')
})
