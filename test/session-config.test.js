// Rokid Remote —— 会话级配置（配置跟随会话）单元测试
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import {
  readConfig,
  readConfigForSession,
  resolveSerial,
  writeConfigForSession,
} from '../src/device.js'
import { freePort } from '../src/scrcpy/session.js'
import { startMockBridge } from './fixtures/mock-bridge.mjs'

test('session-config: 会话配置覆盖全局默认、displays 深合并，不同会话互不影响', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-session-config-'))
  const configFile = path.join(dir, 'config.json')
  const saved = {
    config: process.env.ROKID_REMOTE_CONFIG,
    serial: process.env.ROKID_REMOTE_SERIAL,
  }
  process.env.ROKID_REMOTE_CONFIG = configFile
  delete process.env.ROKID_REMOTE_SERIAL
  writeFileSync(
    configFile,
    JSON.stringify({
      serial: 'global-dev:5555',
      host: '10.0.0.1',
      port: 5555,
      displayId: 1,
      displays: { A: 1 },
      bridgePort: 47654,
    }),
  )
  try {
    const base = await readConfigForSession('sess-A')
    assert.equal(base.serial, 'global-dev:5555')
    assert.equal(base.displayId, 1)
    assert.deepEqual(base.displays, { A: 1 })

    await writeConfigForSession('sess-A', {
      serial: 'dev-A:5555',
      host: '10.0.0.2',
      port: 5555,
      displays: { A: 0 },
    })
    const a = await readConfigForSession('sess-A')
    assert.equal(a.serial, 'dev-A:5555')
    assert.equal(a.displayId, 1, '未覆盖字段沿用全局默认')
    assert.equal(a.bridgePort, 47654)
    assert.deepEqual(a.displays, { A: 0 })

    await writeConfigForSession('sess-B', {
      serial: 'dev-B:5555',
      displays: { A: 2, B: 1 },
    })
    const b = await readConfigForSession('sess-B')
    assert.equal(b.serial, 'dev-B:5555')
    assert.deepEqual(b.displays, { A: 2, B: 1 })
    assert.deepEqual((await readConfigForSession('sess-A')).displays, { A: 0 }, 'A 会话不受 B 影响')
    assert.deepEqual((await readConfigForSession('sess-C')).displays, { A: 1 }, '无配置会话走全局默认')

    // 全局配置未被会话写污染
    const globalConf = await readConfig()
    assert.equal(globalConf.serial, 'global-dev:5555')
    assert.deepEqual(globalConf.displays, { A: 1 })
    const sessionFile = readdirSync(path.join(dir, 'sessions')).find((name) => name.includes('sess-A'))
    assert.ok(sessionFile && readFileSync(path.join(dir, 'sessions', sessionFile), 'utf8').includes('dev-A:5555'))

    // resolveSerial 按会话取默认设备
    assert.equal(await resolveSerial('sess-A'), 'dev-A:5555')
    assert.equal(await resolveSerial('sess-B'), 'dev-B:5555')
    assert.equal(await resolveSerial(''), 'global-dev:5555')

    // 无 sessionKey 仍写全局（旧客户端/agent 工具兼容）
    await writeConfigForSession('', { serial: 'new-global:5555' })
    assert.equal((await readConfig()).serial, 'new-global:5555')
    assert.equal((await readConfigForSession('sess-A')).serial, 'dev-A:5555')
  } finally {
    if (saved.config === undefined) delete process.env.ROKID_REMOTE_CONFIG
    else process.env.ROKID_REMOTE_CONFIG = saved.config
    if (saved.serial === undefined) delete process.env.ROKID_REMOTE_SERIAL
    else process.env.ROKID_REMOTE_SERIAL = saved.serial
    rmSync(dir, { recursive: true, force: true })
  }
})

test('session-config: /remote/control WS 控制指令按会话 bridgePort 转发，不落到全局配置', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-session-ws-'))
  const configFile = path.join(dir, 'config.json')
  const envKeys = [
    'ROKID_REMOTE_CONFIG',
    'ROKID_REMOTE_SERIAL',
    'ROKID_REMOTE_BRIDGE_PORT',
    'ROKID_REMOTE_BRIDGE_REMOTE_PORT',
    'ROKID_REMOTE_BRIDGE_HOST',
  ]
  const saved = {}
  for (const key of envKeys) saved[key] = process.env[key]
  process.env.ROKID_REMOTE_CONFIG = configFile
  delete process.env.ROKID_REMOTE_SERIAL
  delete process.env.ROKID_REMOTE_BRIDGE_PORT
  delete process.env.ROKID_REMOTE_BRIDGE_REMOTE_PORT
  delete process.env.ROKID_REMOTE_BRIDGE_HOST

  const bridge = await startMockBridge()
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
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  apply(ctx)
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

  const serial = '192.168.1.50:5555'
  await writeConfigForSession('sess-ws', { serial, bridgePort: bridge.port, bridgeRemotePort: bridge.port })
  const connect = (query) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/remote/control?${query}`)
      ws.onopen = () => resolve(ws)
      ws.onerror = () => reject(new Error('control ws connect failed'))
    })
  const callTool = (ws, tool) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('control response timeout')), 3000)
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data))
          if (msg && msg.type === 'control' && msg.tool === tool) {
            clearTimeout(timer)
            resolve(msg.result)
          }
        } catch {
          /* ignore */
        }
      }
      ws.send(JSON.stringify({ type: 'control', tool, args: {} }))
    })
  try {
    // 会话配置了桥端口 → WS 控制成功并到达 mock bridge
    const wsSession = await connect(`serial=${encodeURIComponent(serial)}&session=sess-ws`)
    const ok = await callTool(wsSession, 'sdk.state')
    assert.equal(ok.ok, true)
    assert.ok(bridge.calls.some((call) => call.tool === 'sdk.state'))
    wsSession.close()

    // 无会话（全局未配置桥）→ bridge-not-configured，不误用 sess-ws 的端口
    const callsBefore = bridge.calls.length
    const wsGlobal = await connect(`serial=${encodeURIComponent(serial)}`)
    const notConfigured = await callTool(wsGlobal, 'viewer.reset')
    assert.equal(notConfigured.ok, false)
    assert.equal(notConfigured.code, 'bridge-not-configured')
    assert.equal(bridge.calls.length, callsBefore)
    wsGlobal.close()
  } finally {
    await new Promise((resolve) => server.close(resolve))
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    await bridge.close()
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(dir, { recursive: true, force: true })
  }
})
