// Rokid Remote —— 测试桥（src/bridge.js + /remote/bridge* 路由）单元测试
//
// 覆盖：
//   参数校验（工具白名单 / 必填 / 类型 / 未知键）
//   `adb forward --list` 解析
//   端口解析优先级（env > config）
//   调用桥：成功、未知工具、参数错、桥内错误、不可达、超时
//   桥状态：未配置 / 已配置未转发 / 已转发不可达 / 就绪
//   插件路由：503 / 400 / connect → 200 / disconnect → 200

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import {
  bridgeForward,
  bridgeHealth,
  bridgeStatus,
  bridgeUnforward,
  callBridge,
  parseForwardList,
  resolveBridgeTarget,
  validateToolArgs,
} from '../src/bridge.js'
import { freePort } from '../src/scrcpy/session.js'
import { startMockBridge } from './fixtures/mock-bridge.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')

const ENV_KEYS = ['ROKID_REMOTE_ADB', 'ROKID_REMOTE_CONFIG', 'ROKID_REMOTE_BRIDGE_PORT', 'ROKID_REMOTE_BRIDGE_REMOTE_PORT', 'ROKID_REMOTE_BRIDGE_HOST']

function snapshotEnv() {
  const saved = {}
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  // 隔离本机 ~/.rokid-remote/config.json：本机若已桥接，会让「未配置」用例误判
  process.env.ROKID_REMOTE_CONFIG = path.join(tmpDir('rokid-remote-no-config-'), 'config.json')
  return saved
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

function tmpDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

/** 用假 adb 包裹真实 fixture 脚本，并记录 forward 列表 */
function installFakeAdb(dir) {
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.FAKE_ADB_STATE = path.join(dir, 'state.json')
  process.env.FAKE_ADB_FORWARDS = path.join(dir, 'forwards.json')
  process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
  return fakeAdb
}

// —— 参数校验 ——

test('validateToolArgs：白名单 / 必填 / 类型 / 未知键', () => {
  assert.equal(validateToolArgs('sdk.state', {}).ok, true)

  const unknown = validateToolArgs('viewer.teleport', {})
  assert.equal(unknown.ok, false)
  assert.equal(unknown.code, 'bridge-bad-tool')

  const missing = validateToolArgs('viewer.set_pose', { x: 0, y: 1 })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'bridge-bad-args')
  assert.match(missing.message, /z/)

  const badType = validateToolArgs('viewer.set_pose', { x: 0, y: 1, z: 'far' })
  assert.equal(badType.code, 'bridge-bad-args')

  const coerced = validateToolArgs('viewer.set_pose', { x: '0', y: '1.6', z: '-2', yaw: '30' })
  assert.equal(coerced.ok, true)
  assert.deepEqual(coerced.args, { x: 0, y: 1.6, z: -2, yaw: 30 })

  const extra = validateToolArgs('input.hover', { dx: 10, dy: -5, jump: true })
  assert.deepEqual(extra.args, { dx: 10, dy: -5 })

  const notObject = validateToolArgs('sdk.state', [1, 2])
  assert.equal(notObject.code, 'bridge-bad-args')

  const missingDy = validateToolArgs('input.hover', { dx: 4 })
  assert.equal(missingDy.code, 'bridge-bad-args')
  assert.equal(validateToolArgs('input.click_down', {}).ok, true)
})

test('parseForwardList：tcp / localabstract 混排', () => {
  const rows = parseForwardList(
    [
      'fake-serial tcp:47654 tcp:47654',
      'fake-serial tcp:27183 localabstract:scrcpy_1a2b3c',
      'garbage line',
      '',
    ].join('\n'),
  )
  assert.equal(rows.length, 2)
  assert.equal(rows[0].localPort, 47654)
  assert.equal(rows[1].remoteKind, 'localabstract')
  assert.equal(rows[1].localPort, 27183)
  assert.deepEqual(parseForwardList(''), [])
})

test('resolveBridgeTarget：env 优先于 config，端口缺省回退', async () => {
  const saved = snapshotEnv()
  try {
    const none = await resolveBridgeTarget({})
    assert.equal(none.configured, false)
    assert.equal(none.port, null)
    assert.equal(none.source, null)

    const conf = await resolveBridgeTarget({ bridgePort: 48000 })
    assert.deepEqual(
      { configured: conf.configured, port: conf.port, remotePort: conf.remotePort, source: conf.source },
      { configured: true, port: 48000, remotePort: 48000, source: 'config' },
    )

    process.env.ROKID_REMOTE_BRIDGE_PORT = '49000'
    process.env.ROKID_REMOTE_BRIDGE_REMOTE_PORT = '49001'
    const env = await resolveBridgeTarget({ bridgePort: 48000, bridgeRemotePort: 48002 })
    assert.equal(env.port, 49000)
    assert.equal(env.remotePort, 49001)
    assert.equal(env.source, 'env')
  } finally {
    restoreEnv(saved)
  }
})

// —— 调用桥 ——

test('callBridge：成功 / 未知工具 / 参数错 / 桥内错误', async () => {
  const saved = snapshotEnv()
  const bridge = await startMockBridge({
    failOn: { 'viewer.reset': { code: 'bridge-error', message: 'sdk not ready', status: 500 } },
  })
  try {
    const target = { configured: true, port: bridge.port, remotePort: bridge.port, host: '127.0.0.1', source: 'config' }

    const ok = await callBridge('sdk.state', {}, { target })
    assert.equal(ok.ok, true)
    assert.equal(ok.data.module, 'uxr-test-bridge')
    assert.equal(bridge.calls.length, 1)
    assert.deepEqual(bridge.calls[0].args, {})

    const pose = await callBridge('viewer.set_pose', { x: 0, y: 1.6, z: -2 }, { target })
    assert.equal(pose.ok, true)
    assert.deepEqual(pose.state.viewer, { x: 0, y: 1.6, z: -2 })

    // 未知工具：本地拦截，不发请求
    const unknown = await callBridge('nope.tool', {}, { target })
    assert.equal(unknown.code, 'bridge-bad-tool')
    assert.equal(bridge.calls.length, 2)

    const badArgs = await callBridge('input.hover', { dx: 4 }, { target })
    assert.equal(badArgs.code, 'bridge-bad-args')
    assert.equal(bridge.calls.length, 2)

    const upstream = await callBridge('viewer.reset', {}, { target })
    assert.equal(upstream.ok, false)
    assert.equal(upstream.code, 'bridge-error')
    assert.match(upstream.message, /sdk not ready/)
  } finally {
    await bridge.close()
    restoreEnv(saved)
  }
})

test('callBridge：未配置 / 不可达 / 超时', async () => {
  const saved = snapshotEnv()
  try {
    const notConfigured = await callBridge('sdk.state', {})
    assert.equal(notConfigured.code, 'bridge-not-configured')

    const deadPort = await freePort()
    const unreachable = await callBridge('sdk.state', {}, {
      target: { configured: true, port: deadPort, remotePort: deadPort, host: '127.0.0.1', source: 'config' },
      timeoutMs: 800,
    })
    assert.equal(unreachable.ok, false)
    // 端口拒绝连接时给出可操作信息：是 app 没起桥，不是 adb forward 坏了
    assert.equal(unreachable.code, 'bridge-no-listener')
    assert.match(unreachable.message, new RegExp(`设备端 ${deadPort} 端口没有监听`))

    const slow = await startMockBridge({ delayMs: { '*': 400 } })
    try {
      const timedOut = await callBridge('sdk.state', {}, {
        target: { configured: true, port: slow.port, remotePort: slow.port, host: '127.0.0.1', source: 'config' },
        timeoutMs: 80,
      })
      assert.equal(timedOut.code, 'bridge-timeout')
    } finally {
      await slow.close()
    }
  } finally {
    restoreEnv(saved)
  }
})

// —— 健康检查 / 状态 ——

test('bridgeHealth：可达时带回工具表与设备信息', async () => {
  const bridge = await startMockBridge()
  try {
    const health = await bridgeHealth(bridge.port)
    assert.equal(health.reachable, true)
    assert.equal(health.app, 'rokid-remote-test-bridge')
    assert.equal(health.version, '1.2.3')
    assert.equal(health.tools.length, 19)
    assert.ok(health.tools.includes('camera.attach'))
    assert.ok(health.tools.includes('sdk.health'))
  } finally {
    await bridge.close()
  }

  const dead = await bridgeHealth(await freePort(), 500)
  assert.equal(dead.reachable, false)
  assert.ok(dead.error)
})

test('bridgeStatus：未配置 → 已配置未转发 → 已转发不可达 → 就绪', async () => {
  const saved = snapshotEnv()
  const dir = tmpDir('rokid-remote-bridge-status-')
  installFakeAdb(dir)
  process.env.ROKID_REMOTE_CONFIG = path.join(dir, 'config.json')
  const bridge = await startMockBridge()
  try {
    const unconfigured = await bridgeStatus({ config: {} })
    assert.equal(unconfigured.configured, false)
    assert.equal(unconfigured.forwarded, false)

    // 已配置但未 forward
    const notForwarded = await bridgeStatus({ config: { bridgePort: bridge.port } })
    assert.equal(notForwarded.configured, true)
    assert.equal(notForwarded.forwarded, false)
    assert.equal(notForwarded.error, 'forward-not-established')

    // 建 forward（假 adb 记录到 forwards 文件）
    const forward = await bridgeForward({ port: bridge.port, remotePort: bridge.port })
    assert.equal(forward.ok, true)

    const ready = await bridgeStatus({ config: { bridgePort: bridge.port } })
    assert.equal(ready.forwarded, true)
    assert.equal(ready.reachable, true)
    assert.equal(ready.health.version, '1.2.3')

    // 桥停了 → 已转发但不可达
    await bridge.close()
    const down = await bridgeStatus({ config: { bridgePort: bridge.port }, timeoutMs: 400 })
    assert.equal(down.forwarded, true)
    assert.equal(down.reachable, false)
    assert.ok(down.error)

    const removed = await bridgeUnforward({ port: bridge.port })
    assert.equal(removed.ok, true)
    const afterRemove = await bridgeStatus({ config: { bridgePort: bridge.port } })
    assert.equal(afterRemove.forwarded, false)
  } finally {
    await bridge.close()
    restoreEnv(saved)
  }
})

// —— 插件路由 ——

function makeCtx() {
  const routes = new Map()
  const ctx = {
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      registerUpgrade() {
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  return { ctx, routes }
}

function request(port, method, routePath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        port,
        host: '127.0.0.1',
        method,
        path: routePath,
        headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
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

test('/remote/bridge：未配置 503、参数错 400、桥接后就绪并透传', async () => {
  const saved = snapshotEnv()
  const dir = tmpDir('rokid-remote-bridge-route-')
  installFakeAdb(dir)
  process.env.ROKID_REMOTE_CONFIG = path.join(dir, 'config.json')

  const { ctx, routes } = makeCtx()
  apply(ctx)
  assert.ok(routes.has('/remote/bridge'), '应注册 /remote/bridge')
  assert.ok(routes.has('/remote/bridge/connect'), '应注册 /remote/bridge/connect')
  assert.ok(routes.has('/remote/bridge/disconnect'), '应注册 /remote/bridge/disconnect')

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
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

  const bridge = await startMockBridge()
  try {
    // 未配置 → 503
    const notConfigured = await request(port, 'POST', '/remote/bridge', { tool: 'sdk.state' })
    assert.equal(notConfigured.status, 503)
    assert.equal(notConfigured.json.code, 'bridge-not-configured')

    // 未知工具 → 400（参数校验在未配置检查之前）
    const unknown = await request(port, 'POST', '/remote/bridge', { tool: 'no.such' })
    assert.equal(unknown.status, 400)
    assert.equal(unknown.json.code, 'bridge-bad-tool')

    // 缺 tool → 400
    const missingTool = await request(port, 'POST', '/remote/bridge', {})
    assert.equal(missingTool.status, 400)

    // GET /remote/state：未配置时 bridge.configured=false
    const state0 = await request(port, 'GET', '/remote/state')
    assert.equal(state0.json.bridge.configured, false)

    // 桥接 → adb forward + 探活
    const connect = await request(port, 'POST', '/remote/bridge/connect', { port: bridge.port })
    assert.equal(connect.status, 200)
    assert.equal(connect.json.ok, true)
    assert.equal(connect.json.forwarded, true)
    assert.equal(connect.json.reachable, true)
    assert.equal(connect.json.health.version, '1.2.3')

    // 状态跟随
    const state1 = await request(port, 'GET', '/remote/state')
    assert.equal(state1.json.bridge.configured, true)
    assert.equal(state1.json.bridge.forwarded, true)
    assert.equal(state1.json.bridge.reachable, true)

    // 透传成功
    const tool = await request(port, 'POST', '/remote/bridge', { tool: 'test_mode.enable' })
    assert.equal(tool.status, 200)
    assert.equal(tool.json.ok, true)

    const sdk = await request(port, 'POST', '/remote/bridge', { tool: 'sdk.state' })
    assert.equal(sdk.json.data.module, 'uxr-test-bridge')

    // 断开 → forward 拆除
    const disconnect = await request(port, 'POST', '/remote/bridge/disconnect', {})
    assert.equal(disconnect.status, 200)
    assert.equal(disconnect.json.ok, true)

    const state2 = await request(port, 'GET', '/remote/state')
    assert.equal(state2.json.bridge.forwarded, false)
    assert.equal(state2.json.bridge.reachable, false)
  } finally {
    await bridge.close()
    await new Promise((resolve) => server.close(resolve))
    restoreEnv(saved)
  }
})
