// Rokid Remote —— 插件路由接线测试（假 ctx + 真 http/WebSocket）
//
// 不启动 DSH，也能验证：
//   ctx.webServer.register / registerUpgrade 注册了什么路径
//   /remote/scrcpy、/remote/scrcpy/stop 的返回
//   /remote/stream：握手认证 → config 文本帧 → 二进制 H264 帧 → 上行触摸 → 控制通道字节

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { freePort } from '../src/scrcpy/session.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

function makeCtx() {
  const routes = new Map()
  const upgrades = new Map()
  const disposers = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      registerUpgrade(route) {
        upgrades.set(route.path, route.handler)
        return () => upgrades.delete(route.path)
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {
        dispose()
      }
    },
  }
  return { ctx, routes, upgrades, disposeAll: () => disposers.forEach((fn) => fn()) }
}

function request(port, method, routePath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request(
      { port, host: '127.0.0.1', method, path: routePath, headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {} },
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

function waitFor(condition, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      let ok = false
      try {
        ok = condition()
      } catch {
        ok = false
      }
      if (ok) {
        resolve()
        return
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor 超时'))
        return
      }
      setTimeout(tick, 20)
    }
    tick()
  })
}

test('插件路由接线：REST + /remote/stream 全链路（假 adb）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-plugin-'))
  const stateFile = path.join(dir, 'state.json')
  const controlFile = path.join(dir, 'control.log')
  const configFile = path.join(dir, 'config.json')
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fixtures', 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const saved = {
    ROKID_REMOTE_ADB: process.env.ROKID_REMOTE_ADB,
    ROKID_REMOTE_CONFIG: process.env.ROKID_REMOTE_CONFIG,
    ROKID_REMOTE_SERIAL: process.env.ROKID_REMOTE_SERIAL,
    ROKID_REMOTE_SCRCPY_SERVICE: process.env.ROKID_REMOTE_SCRCPY_SERVICE,
  }
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = configFile
  process.env.ROKID_REMOTE_SCRCPY_SERVICE = '0'
  delete process.env.ROKID_REMOTE_SERIAL
  process.env.FAKE_ADB_STATE = stateFile
  process.env.FAKE_ADB_SERVER = path.join(here, 'fixtures', 'fake-server.mjs')
  process.env.FAKE_ADB_CONTROL = controlFile

  const { ctx, routes, upgrades, disposeAll } = makeCtx()
  apply(ctx)

  assert.ok(routes.has('/remote/scrcpy'), '应注册 /remote/scrcpy')
  assert.ok(routes.has('/remote/scrcpy/stop'), '应注册 /remote/scrcpy/stop')
  assert.ok(upgrades.has('/remote/stream'), '应注册 /remote/stream 升级')
  assert.ok(upgrades.has('/remote/control'), '应注册 /remote/control 升级')
  assert.ok(routes.has('/remote/mrc'), '应注册 /remote/mrc')
  assert.ok(routes.has('/remote/mrc/start'), '应注册 /remote/mrc/start')
  assert.ok(routes.has('/remote/mrc/stop'), '应注册 /remote/mrc/stop')
  assert.ok(routes.has('/remote/refresh'), '应注册 /remote/refresh')

  const port = await freePort()
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const handler = routes.get(pathname)
    if (!handler) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500
      res.end(String(error && error.message))
    })
  })
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const handler = upgrades.get(pathname)
    if (!handler) {
      socket.destroy()
      return
    }
    Promise.resolve(handler(req, socket, head)).catch(() => socket.destroy())
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

  let ws = null
  try {
    const state = await request(port, 'GET', '/remote/scrcpy')
    assert.equal(state.status, 200)
    assert.equal(state.json.ok, true)
    assert.deepEqual(state.json.sessions, [])

    const argvFile = path.join(dir, 'adb-argv.log')
    process.env.FAKE_ADB_ARGV = argvFile
    const mrcStart = await request(port, 'POST', '/remote/mrc/start', { strategy: 'rgb' })
    assert.equal(mrcStart.status, 502, '离线假设备上 MRC 起流应返回 502')
    const mrcArgv = readFileSync(argvFile, 'utf8')
    assert.ok(mrcArgv.includes('CAST_CONTROL'), '应通过 adb broadcast 触发 MRC 起流')
    const mrcStop = await request(port, 'POST', '/remote/mrc/stop', {})
    assert.equal(mrcStop.status, 200, 'MRC 停流应成功')
    delete process.env.FAKE_ADB_ARGV

    const configs = []
    const frames = []
    ws = new WebSocket(`ws://127.0.0.1:${port}/remote/stream?serial=fake-serial`)
    ws.binaryType = 'arraybuffer'
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    ws.addEventListener('message', (event) => {
      if (typeof event.data === 'string') {
        try {
          configs.push(JSON.parse(event.data))
        } catch {
          /* ignore */
        }
        return
      }
      const bytes = new Uint8Array(event.data)
      frames.push({ key: bytes[0] === 1, size: bytes.length - 1 })
    })

    await waitFor(() => configs.some((msg) => msg.type === 'config') && frames.length >= 2)
    const config = configs.find((msg) => msg.type === 'config')
    assert.equal(config.codec, 'h264')
    assert.equal(config.width, 1280)
    assert.equal(config.height, 720)
    assert.equal(frames.every((frame) => frame.size > 0), true)

    // 上行触摸 → 控制通道
    ws.send(JSON.stringify({ type: 'touch', action: 'down', x: 0.5, y: 0.5 }))
    ws.send(JSON.stringify({ type: 'touch', action: 'up', x: 0.5, y: 0.5 }))

    const controlHex = () => (existsSync(controlFile) ? readFileSync(controlFile, 'utf8').replace(/\s+/g, '') : '')
    await waitFor(() => controlHex().length >= 64 * 2)
    const hex = controlHex()
    const first = Buffer.from(hex.slice(0, 64), 'hex')
    assert.equal(first.readUInt8(0), 2, 'INJECT_TOUCH_EVENT')
    assert.equal(first.readUInt8(1), 0, 'down')
    assert.equal(first.readInt32BE(10), 640, '0.5 × 1280')
    assert.equal(first.readInt32BE(14), 360, '0.5 × 720')

    // 控制小通道：/remote/control 独立 WS 也能注入触摸（与视频帧分流）
    const controlBefore = controlHex().length
    const ctl = new WebSocket(`ws://127.0.0.1:${port}/remote/control?serial=fake-serial`)
    await new Promise((resolve, reject) => {
      ctl.addEventListener('open', resolve, { once: true })
      ctl.addEventListener('error', reject, { once: true })
    })
    ctl.send(JSON.stringify({ type: 'touch', action: 'down', x: 0.25, y: 0.5 }))
    ctl.send(JSON.stringify({ type: 'touch', action: 'up', x: 0.25, y: 0.5 }))
    await waitFor(() => controlHex().length >= controlBefore + 64)
    ctl.close()

    const after = await request(port, 'GET', '/remote/scrcpy')
    assert.equal(after.json.sessions.length, 1)
    assert.equal(after.json.sessions[0].running, true)
    assert.equal(after.json.sessions[0].codec, 'h264')

    // MRC 与 scrcpy 不互斥：起 MRC 流不得停掉同设备正在运行的 scrcpy 会话（不同标签页可同时开）
    const mrcWhileScrcpy = await request(port, 'POST', '/remote/mrc/start', { strategy: 'gray', manual: true })
    assert.equal(mrcWhileScrcpy.status, 502, '假设备没有 MRC 状态，起流应按失败返回')
    const afterMrcStart = await request(port, 'GET', '/remote/scrcpy')
    assert.equal(afterMrcStart.json.sessions.length, 1, 'MRC 起流后 scrcpy 会话应仍在')
    assert.equal(afterMrcStart.json.sessions[0].running, true, 'scrcpy 会话应保持运行')

    const stop = await request(port, 'POST', '/remote/scrcpy/stop', {})
    assert.equal(stop.status, 200)
    assert.equal(stop.json.ok, true)

    // 设备模块：/remote/state 设备详情 + Display 列表
    const stateRes = await request(port, 'GET', '/remote/state')
    assert.equal(stateRes.status, 200)
    const dev = stateRes.json.device
    assert.equal(dev.connected, true)
    assert.equal(dev.serial, 'fake-serial')
    assert.equal(dev.info.sn, 'FAKE123456')
    assert.equal(dev.info.name, 'station3')
    assert.equal(dev.info.model, 'RG-station3')
    assert.equal(dev.info.manufacturer, 'Rokid')
    assert.equal(dev.info.android, '16')
    assert.equal(dev.info.sdk, '36')
    assert.equal(dev.capabilities.rokid, true)
    assert.equal(dev.capabilities.mrc, true)
    assert.equal(dev.capabilities.uxr, true)
    assert.deepEqual(dev.size, { width: 1920, height: 1080 })
    // 暴露全部 display：内置 1080×1920 与眼镜屏 3840×1200 都可见，默认仍优先眼镜屏
    assert.equal(dev.displays.length, 2, '内置屏与眼镜屏都暴露')
    assert.deepEqual(dev.displays.map((item) => item.id).sort((a, b) => a - b), [0, 2])
    assert.equal(dev.displayId, 2, '默认取眼镜屏')

    // 切到内置屏：现在会被采纳（不再按眼镜屏裁剪）
    const displayRes = await request(port, 'POST', '/remote/display', { displayId: 0 })
    assert.equal(displayRes.status, 200)
    assert.equal(displayRes.json.ok, true)
    const state2 = await request(port, 'GET', '/remote/state')
    assert.equal(state2.json.device.displayId, 0, '选择内置屏生效')
    // 切回眼镜屏，恢复默认，避免影响后续用例
    await request(port, 'POST', '/remote/display', { displayId: 2 })

    // host:port 连接：adb 报告 connected 且设备真的上线后，才写回 config.json
    const prevDevices = process.env.FAKE_ADB_DEVICES
    process.env.FAKE_ADB_DEVICES = [
      'List of devices attached',
      'fake-serial\tdevice',
      '192.168.1.50:5555\tdevice',
      '',
    ].join('\n')
    const connectRes = await request(port, 'POST', '/remote/connect', { host: '192.168.1.50', port: 5555 })
    if (prevDevices === undefined) delete process.env.FAKE_ADB_DEVICES
    else process.env.FAKE_ADB_DEVICES = prevDevices
    assert.equal(connectRes.status, 200)
    assert.equal(connectRes.json.ok, true)
    assert.equal(connectRes.json.serial, '192.168.1.50:5555')
    const conf = JSON.parse(readFileSync(configFile, 'utf8'))
    assert.equal(conf.serial, '192.168.1.50:5555')
    assert.equal(conf.host, '192.168.1.50')
    assert.equal(conf.port, 5555)

    // 连接失败：返回 502、错误可见，且配置保持上一次成功的设备
    process.env.FAKE_ADB_CONNECT_FAIL = '1'
    const badConnect = await request(port, 'POST', '/remote/connect', { host: '192.168.1.99', port: 5555 })
    delete process.env.FAKE_ADB_CONNECT_FAIL
    assert.equal(badConnect.status, 502)
    assert.equal(badConnect.json.ok, false)
    const badConf = JSON.parse(readFileSync(configFile, 'utf8'))
    assert.equal(badConf.serial, '192.168.1.50:5555', '连接失败不得改写配置')
    assert.equal(badConf.host, '192.168.1.50')

    // 「刷新」：设备在线时跳过 adb connect，不报错
    process.env.FAKE_ADB_DEVICES = [
      'List of devices attached',
      'fake-serial\tdevice',
      '192.168.1.50:5555\tdevice',
      '',
    ].join('\n')
    const refreshOnline = await request(port, 'POST', '/remote/refresh', { serial: '192.168.1.50:5555' })
    if (prevDevices === undefined) delete process.env.FAKE_ADB_DEVICES
    else process.env.FAKE_ADB_DEVICES = prevDevices
    assert.equal(refreshOnline.status, 200)
    assert.equal(refreshOnline.json.ok, true)
    assert.equal(refreshOnline.json.connected[0].ok, true)
    assert.equal(refreshOnline.json.connected[0].skipped, true, '在线时应跳过 adb connect')

    // 不在线时补一次 adb connect（成功）
    process.env.FAKE_ADB_DEVICES = ['List of devices attached', ''].join('\n')
    const refreshOffline = await request(port, 'POST', '/remote/refresh', { serial: '192.168.1.50:5555' })
    if (prevDevices === undefined) delete process.env.FAKE_ADB_DEVICES
    else process.env.FAKE_ADB_DEVICES = prevDevices
    assert.equal(refreshOffline.status, 200)
    assert.equal(refreshOffline.json.ok, true)
    assert.equal(refreshOffline.json.connected[0].ok, true)
    assert.notEqual(refreshOffline.json.connected[0].skipped, true, '不在线时必须真的 adb connect')

    // 不在线且 adb connect 失败：接口仍 200，失败放在 connected[] 里（由客户端提示）
    process.env.FAKE_ADB_DEVICES = ['List of devices attached', ''].join('\n')
    process.env.FAKE_ADB_CONNECT_FAIL = '1'
    const refreshFail = await request(port, 'POST', '/remote/refresh', { serial: '192.168.1.50:5555' })
    delete process.env.FAKE_ADB_CONNECT_FAIL
    if (prevDevices === undefined) delete process.env.FAKE_ADB_DEVICES
    else process.env.FAKE_ADB_DEVICES = prevDevices
    assert.equal(refreshFail.status, 200)
    assert.equal(refreshFail.json.ok, true, '刷新接口本身成功返回，adb 失败放在 connected 结果里')
    assert.equal(refreshFail.json.connected[0].ok, false)
  } finally {
    if (ws) {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
    disposeAll()
    await new Promise((resolve) => server.close(resolve))
    for (const key of [
      'ROKID_REMOTE_ADB',
      'ROKID_REMOTE_CONFIG',
      'ROKID_REMOTE_SERIAL',
      'ROKID_REMOTE_SCRCPY_SERVICE',
      'ROKID_REMOTE_SCRCPY_LOGS',
      'FAKE_ADB_STATE',
      'FAKE_ADB_SERVER',
      'FAKE_ADB_CONTROL',
    ]) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})
