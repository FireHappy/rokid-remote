// Rokid Remote —— rokid_remote 工具单测 + 与 lib/index.js 路由的集成测试

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, before, after } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { ROKID_REMOTE_TOOL_NAME, makeRokidRemoteTool } from '../lib/remote-tool.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')

const ENV_KEYS = [
  'ROKID_REMOTE_ADB',
  'ROKID_REMOTE_CONFIG',
  'ROKID_REMOTE_SCREENSHOT_DIR',
  'ROKID_REMOTE_BRIDGE_PORT',
  'ROKID_REMOTE_BRIDGE_REMOTE_PORT',
  'ROKID_REMOTE_BRIDGE_HOST',
  'FAKE_ADB_STATE',
  'FAKE_ADB_SERVER',
  'FAKE_ADB_FORWARDS',
]

let savedEnv
let tmpDir

function snapshotEnv() {
  const saved = {}
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  return saved
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

before(() => {
  savedEnv = snapshotEnv()
  tmpDir = mkdtempSync(path.join(tmpdir(), 'rokid-tool-test-'))
  const fakeAdb = path.join(tmpDir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const stateFile = path.join(tmpDir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ port: null }))
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = path.join(tmpDir, 'config.json')
  process.env.ROKID_REMOTE_SCREENSHOT_DIR = path.join(tmpDir, 'shots')
  process.env.FAKE_ADB_STATE = stateFile
  process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
  process.env.FAKE_ADB_FORWARDS = path.join(tmpDir, 'forwards.json')
})

after(() => {
  restoreEnv(savedEnv)
  try {
    rmSync(tmpDir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
})

test('rokid_remote 工具：schema 与 action 校验', async () => {
  const tool = makeRokidRemoteTool({ invoke: async () => ({ status: 200, text: '{}', bytes: Buffer.from('{}') }) })
  assert.equal(tool.name, ROKID_REMOTE_TOOL_NAME)
  assert.deepEqual(tool.parameters.required, ['action'])
  assert.ok(tool.parameters.properties.action.enum.includes('state'))
  assert.ok(tool.parameters.properties.action.enum.includes('bridge_disconnect'))
  assert.equal(tool.output.schema.type, 'string')
  assert.equal(tool.output.render({}, 'ok')[0].text, 'ok')
  await assert.rejects(() => tool.execute({ action: 'nope' }), /未知 action/)
  await assert.rejects(() => tool.execute({ action: 'tap', x: 1 }), /tap 需要 x 与 y/)
  await assert.rejects(() => tool.execute({ action: 'swipe', from: { x: 0, y: 0 } }), /swipe 需要/)
  await assert.rejects(() => tool.execute({ action: 'key' }), /key 需要 keycode/)
  await assert.rejects(() => tool.execute({ action: 'connect' }), /connect 需要/)
  await assert.rejects(() => tool.execute({ action: 'display' }), /display 需要 displayId/)
  await assert.rejects(() => tool.execute({ action: 'bridge' }), /bridge 需要 tool/)
})

test('rokid_remote 工具：action 到路由的映射', async () => {
  const calls = []
  const tool = makeRokidRemoteTool({
    invoke: async (method, route, body) => {
      calls.push({ method, route, body })
      return { status: 200, text: JSON.stringify({ ok: true, route }), bytes: Buffer.from('') }
    },
  })
  await tool.execute({ action: 'state', serial: 's1' })
  await tool.execute({ action: 'tap', x: 10, y: 20, normalized: true, serial: 's1' })
  await tool.execute({ action: 'swipe', from: { x: 0, y: 0 }, to: { x: 1, y: 1 }, durationMs: 120 })
  await tool.execute({ action: 'key', keycode: 3 })
  await tool.execute({ action: 'connect', host: '1.2.3.4', port: 5555 })
  await tool.execute({ action: 'refresh' })
  await tool.execute({ action: 'display', displayId: 2 })
  await tool.execute({ action: 'scrcpy_status' })
  await tool.execute({ action: 'scrcpy_stop' })
  await tool.execute({ action: 'mrc_status' })
  await tool.execute({ action: 'mrc_start', strategy: 'gray', manual: true })
  await tool.execute({ action: 'mrc_stop', latch: false })
  await tool.execute({ action: 'bridge', tool: 'sdk.state', args: { a: 1 } })
  await tool.execute({ action: 'bridge_connect', port: 47654, remotePort: 47654 })
  await tool.execute({ action: 'bridge_disconnect', port: 47654 })

  assert.deepEqual(
    calls.map((item) => `${item.method} ${item.route}`),
    [
      'GET /remote/state?serial=s1',
      'POST /remote/tap',
      'POST /remote/swipe',
      'POST /remote/key',
      'POST /remote/connect',
      'POST /remote/refresh',
      'POST /remote/display',
      'GET /remote/scrcpy',
      'POST /remote/scrcpy/stop',
      'GET /remote/mrc',
      'POST /remote/mrc/start',
      'POST /remote/mrc/stop',
      'POST /remote/bridge',
      'POST /remote/bridge/connect',
      'POST /remote/bridge/disconnect',
    ],
  )
  assert.deepEqual(calls[1].body, { x: 10, y: 20, normalized: true, serial: 's1' })
  assert.deepEqual(calls[4].body, { host: '1.2.3.4', port: 5555 })
  assert.deepEqual(calls[10].body, { strategy: 'gray', manual: true })
  assert.deepEqual(calls[11].body, { latch: false })
  assert.deepEqual(calls[12].body, { tool: 'sdk.state', args: { a: 1 } })
})

test('rokid_remote 工具：HTTP 错误映射为工具错误', async () => {
  const tool = makeRokidRemoteTool({
    invoke: async () => ({
      status: 503,
      text: JSON.stringify({ ok: false, error: { code: 'no-device', message: '没有设备' } }),
      bytes: Buffer.from(''),
    }),
  })
  await assert.rejects(() => tool.execute({ action: 'state' }), /no-device: 没有设备 \(HTTP 503\)/)
  await assert.rejects(() => tool.execute({ action: 'screenshot' }), /GET \/remote\/screenshot/)
})

test('rokid_remote 工具：screenshot 保存 PNG 并返回路径', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
  const dir = path.join(tmpDir, 'unit-shots')
  const tool = makeRokidRemoteTool({
    screenshotDir: dir,
    invoke: async () => ({ status: 200, text: '', bytes: png }),
  })
  const text = await tool.execute({ action: 'screenshot' })
  const match = text.match(/已保存截屏：(.+?)（/)
  assert.ok(match, text)
  assert.equal(readFileSync(match[1]).subarray(0, 4).toString('hex'), '89504e47')
})

test('rokid_remote 工具：集成 DSH 插件注册，actions 走真实路由（假 adb）', async () => {
  const routes = new Map()
  const disposers = []
  const registered = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    tools: {
      register(tool) {
        registered.push(tool)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
      registerUpgrade(route) {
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
  try {
    const tool = registered.find((item) => item.name === ROKID_REMOTE_TOOL_NAME)
    assert.ok(tool, 'rokid_remote tool should be registered')
    assert.ok(routes.has('/remote/state'))

    const state = JSON.parse(await tool.execute({ action: 'state' }))
    assert.equal(state.ok, true)
    assert.equal(state.device.serial, 'fake-serial')
    assert.equal(state.device.connected, true)

    const shot = await tool.execute({ action: 'screenshot' })
    const match = shot.match(/已保存截屏：(.+?)（/)
    assert.ok(match, shot)
    assert.ok(existsSync(match[1]))

    const stopped = JSON.parse(await tool.execute({ action: 'scrcpy_stop' }))
    assert.equal(stopped.ok, true)

    await assert.rejects(() => tool.execute({ action: 'bridge', tool: 'sdk.state' }), /bridge/)
  } finally {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
  }
})
