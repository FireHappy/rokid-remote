// adb 自愈集成测试：真实走 apply() 注册的路由与 watchdog，adb 用假脚本替代。
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { freePort } from '../src/scrcpy/session.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fakeAdbScript = path.join(here, 'fixtures', 'fake-adb.mjs')
const fakeServerScript = path.join(here, 'fixtures', 'fake-server.mjs')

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
      return () => dispose()
    },
  }
  return { ctx, routes, upgrades, disposeAll: () => disposers.forEach((fn) => fn()) }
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
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': payload.length }
          : {},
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

function waitFor(condition, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = async () => {
      try {
        if (await condition()) {
          resolve()
          return
        }
      } catch {
        /* 继续等 */
      }
      if (Date.now() > deadline) {
        reject(new Error('waitFor 超时'))
        return
      }
      setTimeout(tick, 50)
    }
    tick()
  })
}

const ENV_KEYS = [
  'ROKID_REMOTE_ADB',
  'ROKID_REMOTE_CONFIG',
  'ROKID_REMOTE_SERIAL',
  'ROKID_REMOTE_SCRCPY_SERVICE',
  'FAKE_ADB_STATE',
  'FAKE_ADB_SERVER',
  'FAKE_ADB_ARGV',
  'FAKE_ADB_DEVICES',
  'FAKE_ADB_CONNECT_FAIL',
  'FAKE_ADB_CONNECT_FAIL_ROUNDS',
  'FAKE_ADB_CONNECT_ERROR',
  'FAKE_ADB_HEAL_COUNTER',
  'FAKE_ADB_DEVICES_FAIL_UNTIL_STARTS',
]

/** 建临时假 adb 环境：返回目录、argv 记录文件与 start-server 计数读取器。 */
function setupFakeAdb() {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-selfheal-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const argvFile = path.join(dir, 'adb-argv.log')
  const counterFile = path.join(dir, 'heal-counter')
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = path.join(dir, 'config.json')
  process.env.ROKID_REMOTE_SCRCPY_SERVICE = '0'
  process.env.FAKE_ADB_STATE = path.join(dir, 'state.json')
  process.env.FAKE_ADB_SERVER = fakeServerScript
  process.env.FAKE_ADB_ARGV = argvFile
  process.env.FAKE_ADB_HEAL_COUNTER = counterFile
  process.env.FAKE_ADB_CONNECT_ERROR = 'Operation timed out'
  const argv = () => {
    try {
      return readFileSync(argvFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    } catch {
      return []
    }
  }
  const starts = () => {
    try {
      return Number(readFileSync(counterFile, 'utf8')) || 0
    } catch {
      return 0
    }
  }
  return { dir, argv, starts }
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

function snapshotEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
}

function safeAdbServerOptions() {
  // 测试绝不碰真实 5037 端口上的 adb server。
  return {
    port: 1,
    logPaths: [],
    listenerPidsImpl: async () => [],
    psCommandImpl: async () => '',
    settleMs: 0,
    retryDelayMs: 10,
  }
}

async function startRoutes(routes, upgrades) {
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
  return { port, close: () => new Promise((resolve) => server.close(resolve)) }
}

test('/remote/connect：adb devices 报 daemon 错 → 清理重启 → connect 成功', async () => {
  const saved = snapshotEnv()
  const { argv, starts } = setupFakeAdb()
  delete process.env.ROKID_REMOTE_SERIAL
  process.env.FAKE_ADB_DEVICES_FAIL_UNTIL_STARTS = '1'
  process.env.FAKE_ADB_DEVICES = [
    'List of devices attached',
    '192.168.1.50:5555\tdevice',
    '',
  ].join('\n')
  const { ctx, routes, upgrades, disposeAll } = makeCtx()
  apply(ctx, { adbServer: safeAdbServerOptions() })
  const server = await startRoutes(routes, upgrades)
  try {
    const res = await request(server.port, 'POST', '/remote/connect', {
      host: '192.168.1.50',
      port: 5555,
    })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.serial, '192.168.1.50:5555')
    assert.equal(res.json.adbRestarted, true)
    assert.ok(starts() >= 1, '应调用 start-server')
    const commands = argv().map((args) => args[0])
    assert.ok(commands.includes('start-server'))
    assert.ok(!commands.includes('kill-server'), '不得调用可能卡死的 kill-server')
  } finally {
    disposeAll()
    await server.close()
    restoreEnv(saved)
  }
})

test('/remote/refresh：connect 失败但 TCP 可达 → 第 3 次 start-server 后重连成功', async () => {
  const saved = snapshotEnv()
  const { argv, starts } = setupFakeAdb()
  delete process.env.ROKID_REMOTE_SERIAL
  const listener = net.createServer()
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const tcpPort = listener.address().port
  const serial = `127.0.0.1:${tcpPort}`
  process.env.FAKE_ADB_DEVICES = 'List of devices attached\n'
  process.env.FAKE_ADB_CONNECT_FAIL = '1'
  process.env.FAKE_ADB_CONNECT_FAIL_ROUNDS = '2'
  const { ctx, routes, upgrades, disposeAll } = makeCtx()
  apply(ctx, { adbServer: safeAdbServerOptions() })
  const server = await startRoutes(routes, upgrades)
  try {
    const res = await request(server.port, 'POST', '/remote/refresh', { serial })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.adbRestarted, true)
    assert.equal(res.json.connected[0].serial, serial)
    assert.equal(res.json.connected[0].ok, true)
    assert.equal(starts(), 3, '前两次 start-server 后 connect 仍失败，第 3 次成功')
    const commandsList = argv()
    const commands = commandsList.map((args) => args[0])
    assert.ok(!commands.includes('kill-server'))
    assert.equal(
      commandsList.filter((args) => args[0] === 'connect' && args[1] === serial).length,
      4,
      '初次 connect + 3 轮重连',
    )
  } finally {
    disposeAll()
    await server.close()
    await new Promise((resolve) => listener.close(resolve))
    restoreEnv(saved)
  }
})

test('/remote/refresh：TCP 可达但 3 轮重启重连仍失败 → 如实失败并停止，下次刷新再试', async () => {
  const saved = snapshotEnv()
  const { argv, starts } = setupFakeAdb()
  delete process.env.ROKID_REMOTE_SERIAL
  const listener = net.createServer()
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const serial = `127.0.0.1:${listener.address().port}`
  process.env.FAKE_ADB_DEVICES = 'List of devices attached\n'
  process.env.FAKE_ADB_CONNECT_FAIL = '1'
  process.env.FAKE_ADB_CONNECT_ERROR = 'No route to host'
  const { ctx, routes, upgrades, disposeAll } = makeCtx()
  apply(ctx, { adbServer: safeAdbServerOptions() })
  const server = await startRoutes(routes, upgrades)
  try {
    const res = await request(server.port, 'POST', '/remote/refresh', { serial })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.adbRestarted, true)
    assert.equal(res.json.connected[0].serial, serial)
    assert.equal(res.json.connected[0].ok, false)
    assert.match(String(res.json.connected[0].message), /No route to host/)
    assert.equal(starts(), 3, '最多 3 轮，不无限重试')
    const commandsList = argv()
    assert.equal(
      commandsList.filter((args) => args[0] === 'connect' && args[1] === serial).length,
      4,
      '初次 connect + 3 轮重连后停止',
    )
  } finally {
    disposeAll()
    await server.close()
    await new Promise((resolve) => listener.close(resolve))
    restoreEnv(saved)
  }
})

test('watchdog：后台轮询自动把 connect 失败的 TCP 设备拉回来', async () => {
  const saved = snapshotEnv()
  const { argv, starts } = setupFakeAdb()
  const listener = net.createServer()
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const serial = `127.0.0.1:${listener.address().port}`
  process.env.ROKID_REMOTE_SERIAL = serial
  process.env.FAKE_ADB_DEVICES = 'List of devices attached\n'
  process.env.FAKE_ADB_CONNECT_FAIL = '1'
  process.env.FAKE_ADB_CONNECT_FAIL_ROUNDS = '2'
  const { ctx, routes, upgrades, disposeAll } = makeCtx()
  apply(ctx, { adbServer: safeAdbServerOptions() })
  const server = await startRoutes(routes, upgrades)
  try {
    await waitFor(async () => {
      const state = await request(server.port, 'GET', '/remote/state')
      return (
        state.json &&
        state.json.adb &&
        state.json.adb.state === 'ok' &&
        state.json.adb.restarts >= 3
      )
    }, 10000)
    assert.ok(starts() >= 3)
    const commands = argv().map((args) => args[0])
    assert.ok(commands.includes('start-server'))
    assert.ok(!commands.includes('kill-server'))
  } finally {
    disposeAll()
    await server.close()
    await new Promise((resolve) => listener.close(resolve))
    restoreEnv(saved)
  }
})
