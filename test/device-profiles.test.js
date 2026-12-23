// Rokid Remote —— 设备能力配置表测试（Station3 具备 MRC + UXR；普通手机仅 scrcpy）

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test, before, after } from 'node:test'
import { fileURLToPath } from 'node:url'

import { startLocalHost } from '../lib/local-host.js'
import {
  ROKID_DEVICE_PROFILES,
  deviceCapabilities,
  matchDeviceProfile,
} from '../src/device-profiles.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'fixtures')

const ENV_KEYS = [
  'ROKID_REMOTE_ADB',
  'ROKID_REMOTE_CONFIG',
  'ROKID_REMOTE_SERIAL',
  'ROKID_REMOTE_COMMAND_FILE',
  'ROKID_REMOTE_MRC_PORT',
  'ROKID_REMOTE_BRIDGE_PORT',
  'FAKE_ADB_STATE',
  'FAKE_ADB_SERVER',
  'FAKE_ADB_FORWARDS',
  'FAKE_ADB_DEVICES',
  'FAKE_ADB_PROPS',
]

let savedEnv
let tmpDir

before(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  tmpDir = mkdtempSync(path.join(tmpdir(), 'rokid-profiles-test-'))
})

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(tmpDir, { recursive: true, force: true })
})

function installFakeAdb(propsText) {
  const fakeAdb = path.join(tmpDir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const stateFile = path.join(tmpDir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ port: null }))
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = path.join(tmpDir, 'config.json')
  process.env.ROKID_REMOTE_COMMAND_FILE = path.join(tmpDir, 'commands.json')
  process.env.FAKE_ADB_STATE = stateFile
  process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
  process.env.FAKE_ADB_FORWARDS = path.join(tmpDir, 'forwards.json')
  process.env.FAKE_ADB_DEVICES = ['List of devices attached', 'fake-serial\tdevice', ''].join('\n')
  if (propsText) process.env.FAKE_ADB_PROPS = propsText
  else delete process.env.FAKE_ADB_PROPS
}

test('设备配置表：Station3 具备 MRC + UXR 能力', () => {
  assert.ok(ROKID_DEVICE_PROFILES.some((item) => item.id === 'station3'))
  for (const info of [
    { model: 'RG-station3', name: 'station3' },
    { model: 'RG_station3', name: '' },
    { model: '', name: 'Station3' },
    { model: '', name: 'RG-station3' },
  ]) {
    assert.equal(matchDeviceProfile(info)?.id, 'station3')
    const caps = deviceCapabilities(info)
    assert.equal(caps.rokid, true)
    assert.equal(caps.mrc, true)
    assert.equal(caps.uxr, true)
    assert.equal(caps.scrcpy, true)
    assert.equal(caps.scrcpyControl, true)
    assert.equal(caps.control, 'uxr+scrcpy')
  }
})

test('设备配置表：普通手机/未知设备默认只走 scrcpy + scrcpy 控制', () => {
  for (const info of [
    { model: 'RMX5010', name: 'RE6018L1' },
    { model: 'Pixel 9', name: 'tokay' },
    { model: '', name: '' },
    null,
  ]) {
    assert.equal(matchDeviceProfile(info), null)
    const caps = deviceCapabilities(info)
    assert.equal(caps.profile, 'generic')
    assert.equal(caps.rokid, false)
    assert.equal(caps.mrc, false)
    assert.equal(caps.uxr, false)
    assert.equal(caps.scrcpy, true)
    assert.equal(caps.scrcpyControl, true)
    assert.equal(caps.control, 'scrcpy')
  }
})

test('普通设备：/remote/state 能力为 false，MRC 与 UXR 桥路由拒绝执行，scrcpy 能力仍可用', async () => {
  installFakeAdb(
    [
      '[ro.boot.serialno]: [PHONE123]',
      '[ro.product.name]: [RE6018L1]',
      '[ro.product.model]: [RMX5010]',
      '[ro.product.manufacturer]: [realme]',
      '[ro.build.version.release]: [15]',
      '[ro.build.version.sdk]: [35]',
      '',
    ].join('\n'),
  )
  const host = await startLocalHost({ port: 0, host: '127.0.0.1' })
  try {
    const state = await (await fetch(host.url + '/remote/state?serial=fake-serial')).json()
    assert.equal(state.ok, true)
    assert.equal(state.device.info.model, 'RMX5010')
    assert.equal(state.device.capabilities.profile, 'generic')
    assert.equal(state.device.capabilities.rokid, false)
    assert.equal(state.device.capabilities.mrc, false)
    assert.equal(state.device.capabilities.uxr, false)
    assert.equal(state.device.capabilities.scrcpy, true)
    assert.equal(state.device.capabilities.scrcpyControl, true)

    const mrc = await (await fetch(host.url + '/remote/mrc?serial=fake-serial')).json()
    assert.equal(mrc.ok, false)
    assert.equal(mrc.supported, false)
    assert.match(mrc.error, /mrc-unsupported/)

    const mrcStart = await fetch(host.url + '/remote/mrc/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial: 'fake-serial', strategy: 'rgb' }),
    })
    assert.equal(mrcStart.status, 400)
    assert.equal((await mrcStart.json()).error.code, 'mrc-unsupported')

    const bridge = await fetch(host.url + '/remote/bridge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'sdk.state', serial: 'fake-serial' }),
    })
    assert.equal(bridge.status, 400)
    assert.equal((await bridge.json()).error.code, 'uxr-unsupported')

    const bridgeConnect = await fetch(host.url + '/remote/bridge/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ port: 47654, serial: 'fake-serial' }),
    })
    assert.equal(bridgeConnect.status, 400)
    assert.equal((await bridgeConnect.json()).error.code, 'uxr-unsupported')
  } finally {
    await host.close()
  }
})
