// Rokid Remote —— 独立 MRC 服务 / 宿主代理 / 抢占式租约集成测试
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createMrcService, checkMrcServiceHealth, readRegistryFile, mrcRegistryPath } from '../src/mrc/service.js'
import { discoverMrcService, ensureMrcService } from '../src/mrc/service-client.js'
import { DeviceLease } from '../src/lease.js'
import { startLocalHost } from '../lib/local-host.js'
import { freePort } from '../src/scrcpy/session.js'

const here = path.dirname(fileURLToPath(import.meta.url))

class FakeUpstream extends EventEmitter {
  constructor() {
    super()
    this.started = false
    this.stopped = false
    this.connected = false
    this.frameCount = 0
    this.keyframeRequests = 0
  }
  async requestKeyframe() {
    this.keyframeRequests += 1
    return true
  }
  async start() {
    this.started = true
    this.emit('state', 'connecting')
  }
  async stop() {
    this.stopped = true
  }
}

function connectWs(url) {
  const state = {
    texts: [],
    frames: [],
    closed: false,
    closeInfo: null,
    ws: null,
  }
  const ws = new WebSocket(url)
  ws.binaryType = 'arraybuffer'
  state.ws = ws
  state.open = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws open timeout: ' + url)), 8000)
    if (typeof timer.unref === 'function') timer.unref()
    ws.onopen = () => {
      clearTimeout(timer)
      resolve()
    }
    ws.onerror = () => {
      clearTimeout(timer)
      reject(new Error('ws connect error: ' + url))
    }
  })
  ws.onmessage = (event) => {
    const data = event.data
    if (typeof data === 'string') {
      let parsed = null
      try {
        parsed = JSON.parse(data)
      } catch {
        parsed = data
      }
      state.texts.push(parsed)
    } else if (data instanceof ArrayBuffer) {
      state.frames.push(Buffer.from(data))
    } else if (ArrayBuffer.isView(data)) {
      state.frames.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    }
  }
  ws.onclose = (event) => {
    state.closed = true
    state.closeInfo = { code: event.code, reason: event.reason }
  }
  state.send = (obj) => ws.send(JSON.stringify(obj))
  state.close = (code = 1000, reason = '') => ws.close(code, reason)
  return state
}

function waitFor(condition, timeoutMs = 3000) {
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
        reject(new Error('waitFor timeout'))
        return
      }
      setTimeout(tick, 10)
    }
    tick()
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const KEY = (byte) => Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, byte])
const DELTA = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a])

test('service: 双宿主客户端经独立服务共享上游，focused 抢占/失焦保留/隐藏交接/租约文件', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-svc-'))
  const upstreams = []
  const service = await createMrcService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    leaseTtlMs: 5000,
    graceMs: 80,
    resolveBase: () => 'http://192.0.2.1:18080',
    createUpstream: () => {
      const upstream = new FakeUpstream()
      upstreams.push(upstream)
      return upstream
    },
  })
  await service.listen()
  const wsBase = service.url.replace(/^http/, 'ws')
  const serial = '192.0.2.10:5555'
  const streamKey = 'ip:192.0.2.10'
  const streamUrl = (q) => `${wsBase}/remote/mrc/stream?serial=${encodeURIComponent(serial)}&visible=1&token=${service.token}&${q}`
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'mrc-leases') })
  let a = null
  let b = null
  try {
    const reg = readRegistryFile(path.join(runtimeDir, 'mrc-service.json'))
    assert.equal(reg.name, 'rokid-remote-mrc-service')
    assert.equal(reg.url, service.url)
    assert.equal(reg.pid, process.pid)
    assert.equal(reg.token, service.token)
    assert.ok(reg.token.length >= 16)

    a = connectWs(
      streamUrl('focused=1&interactAt=100&since=100&clientId=a&app=DSH&participant=DSH:111&pid=111'),
    )
    await a.open
    await waitFor(() => upstreams.length === 1)
    let state = service.state()
    assert.equal(state.entries.length, 1)
    assert.equal(state.entries[0].active.ownerId, 'DSH:111:a')
    assert.equal(lease.read(streamKey).owner.id, 'DSH:111:a')
    upstreams[0].emit('config', { codec: 'avc1.64001F' })
    upstreams[0].emit('frame', { key: true, unit: KEY(1) })
    await waitFor(() => a.frames.length === 1)
    assert.ok(a.texts.some((m) => m && m.type === 'state' && m.state === 'active'))
    assert.ok(a.texts.some((m) => m && m.type === 'config' && m.codec === 'avc1.64001F'))

    // OpenCode 宿主面板获得焦点（interactAt 更新）→ 抢占租约，不重建上游
    upstreams[0].connected = true
    upstreams[0].frameCount = 1
    b = connectWs(
      streamUrl('focused=1&interactAt=200&since=200&clientId=b&app=OpenCode&participant=OpenCode:222&pid=222'),
    )
    await b.open
    await waitFor(() => lease.read(streamKey)?.owner.id === 'OpenCode:222:b')
    assert.equal(upstreams.length, 1, '跨宿主抢占不重建上游')
    await waitFor(() => a.texts.some((m) => m && m.type === 'state' && m.state === 'standby'))
    assert.equal(a.closed, false, '被抢占窗口保持 WS 连接')
    await waitFor(() => b.texts.some((m) => m && m.type === 'state' && m.state === 'active'))
    assert.ok(b.texts.some((m) => m && m.type === 'config' && m.codec === 'avc1.64001F'))
    upstreams[0].emit('frame', { key: false, unit: DELTA })
    await sleep(20)
    assert.equal(b.frames.length, 0, '新 active 等本代 IDR 前不发 delta')
    upstreams[0].emit('frame', { key: true, unit: KEY(2) })
    await waitFor(() => b.frames.length === 1)
    assert.equal(a.frames.length, 1, 'standby 不再收帧')

    // B 失焦：租约保留、连接不断、继续收帧
    b.send({ type: 'presence', visible: true, focused: false })
    await sleep(20)
    assert.equal(lease.read(streamKey).owner.id, 'OpenCode:222:b')
    upstreams[0].emit('frame', { key: true, unit: KEY(3) })
    await waitFor(() => b.frames.length === 2)
    assert.equal(a.frames.length, 1)

    // A 重新聚焦（更新交互时间）→ 反抢
    a.send({ type: 'presence', visible: true, focused: true, interactAt: 300 })
    await waitFor(() => lease.read(streamKey)?.owner.id === 'DSH:111:a')
    await waitFor(() => b.texts.some((m) => m && m.type === 'state' && m.state === 'standby'))
    assert.equal(b.closed, false)
    upstreams[0].emit('frame', { key: true, unit: KEY(4) })
    await waitFor(() => a.frames.length === 2)

    // A 隐藏：释放租约并断开；B 接手 active，上游复用
    a.send({ type: 'presence', visible: false })
    a.close(1000, 'hidden')
    await waitFor(() => lease.read(streamKey)?.owner.id === 'OpenCode:222:b')
    await waitFor(() => b.texts.filter((m) => m && m.type === 'state' && m.state === 'active').length >= 2)
    assert.equal(upstreams.length, 1)
    await waitFor(() => service.state().entries[0].clients === 1)
    assert.equal(upstreams[0].stopped, false)

    // 最后一个窗口离开 → 释放租约，宽限期后停上游
    b.close(1000, 'released')
    await waitFor(() => lease.read(streamKey) === null)
    await waitFor(() => service.state().entries.length === 0)
    assert.equal(upstreams[0].stopped, true)
  } finally {
    try {
      a?.ws?.close()
    } catch {}
    try {
      b?.ws?.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('service: 同一设备用不同 serial 写法（同 IP 不同端口）共享唯一流/租约，不同设备各自独立', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-samekey-'))
  const upstreams = []
  const service = await createMrcService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    graceMs: 80,
    resolveBase: () => 'http://192.0.2.1:18080',
    createUpstream: () => {
      const upstream = new FakeUpstream()
      upstreams.push(upstream)
      return upstream
    },
  })
  await service.listen()
  const base = service.url.replace(/^http/, 'ws')
  const urlFor = (serial, q) =>
    `${base}/remote/mrc/stream?serial=${encodeURIComponent(serial)}&visible=1&token=${service.token}&${q}`
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'mrc-leases') })
  const clients = []
  try {
    const a = connectWs(urlFor('192.0.2.30:5555', 'focused=1&interactAt=100&clientId=a&app=DSH&participant=DSH:1'))
    clients.push(a)
    await a.open
    await waitFor(() => upstreams.length === 1)
    const b = connectWs(urlFor('192.0.2.30:6666', 'focused=0&interactAt=0&clientId=b&app=OpenCode&participant=OpenCode:2'))
    clients.push(b)
    await b.open
    await waitFor(() => service.state().entries[0]?.clients === 2)
    assert.equal(upstreams.length, 1, '同一 IP 的不同 serial 只建一路 MRC 上游')
    assert.equal(service.state().entries.length, 1)
    assert.equal(lease.read('ip:192.0.2.30').owner.id, 'DSH:1:a')

    // 另一台设备（不同 IP）独立 entry/上游
    const c = connectWs(urlFor('192.0.2.31:5555', 'focused=1&interactAt=100&clientId=c&app=DSH&participant=DSH:1'))
    clients.push(c)
    await c.open
    await waitFor(() => upstreams.length === 2)
    assert.equal(service.state().entries.length, 2)
    assert.equal(lease.read('ip:192.0.2.31').owner.id, 'DSH:1:c')
  } finally {
    for (const client of clients) {
      try {
        client.ws.close()
      } catch {}
    }
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('service: HTTP refresh 请求 PLI，stop 广播 closed 并释放租约/上游', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-stop-'))
  const upstreams = []
  const service = await createMrcService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 500,
    resolveBase: () => 'http://192.0.2.1:18080',
    createUpstream: () => {
      const upstream = new FakeUpstream()
      upstreams.push(upstream)
      return upstream
    },
  })
  await service.listen()
  const serial = '192.0.2.20:5555'
  const url = `${service.url.replace(/^http/, 'ws')}/remote/mrc/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&clientId=z&app=DSH&participant=DSH:9&pid=9&token=${service.token}`
  const z = connectWs(url)
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'mrc-leases') })
  try {
    await z.open
    await waitFor(() => upstreams.length === 1)
    assert.equal(lease.read('ip:192.0.2.20').owner.id, 'DSH:9:z')

    // 无 token：控制端点 401、WS 升级被拒绝
    const unauthState = await fetch(service.url + '/__rokid-mrc/state')
    assert.equal(unauthState.status, 401)
    const unauthStop = await fetch(service.url + '/__rokid-mrc/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial }),
    })
    assert.equal(unauthStop.status, 401)
    const bad = new WebSocket(
      `${service.url.replace(/^http/, 'ws')}/remote/mrc/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&clientId=bad`,
    )
    bad.onerror = () => {}
    await new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve()
      }
      bad.onclose = done
      bad.onerror = done
      setTimeout(done, 1000)
    })
    assert.equal(service.state().entries.length, 1, '无 token 的 WS 不得进入服务')

    const auth = { 'content-type': 'application/json', 'x-rokid-mrc-token': service.token }
    const stateRes = await fetch(service.url + '/__rokid-mrc/state', { headers: auth })
    assert.equal(stateRes.status, 200)
    const refresh = await fetch(service.url + '/__rokid-mrc/refresh', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serial }),
    })
    assert.equal(refresh.status, 200)
    await waitFor(() => upstreams[0].keyframeRequests >= 1)

    const stop = await fetch(service.url + '/__rokid-mrc/stop', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serial, reason: 'user-stop' }),
    })
    assert.equal(stop.status, 200)
    await waitFor(() => z.texts.some((m) => m && m.type === 'state' && m.state === 'closed' && m.reason === 'user-stop'))
    await waitFor(() => service.state().entries.length === 0)
    assert.equal(lease.read('ip:192.0.2.20'), null)
    assert.equal(upstreams[0].stopped, true)
    await waitFor(() => z.closed)
  } finally {
    try {
      z.ws.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('service-client: env 指定服务缺少/错误 token 时判定不可用（fail-open 内嵌）', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-badtoken-'))
  const service = await createMrcService({
    port: 0,
    runtimeDir,
    log: () => {},
    resolveBase: () => 'http://192.0.2.1:18080',
    createUpstream: () => new FakeUpstream(),
  })
  await service.listen()
  const keys = ['ROKID_REMOTE_CONFIG', 'ROKID_REMOTE_MRC_SERVICE_URL', 'ROKID_REMOTE_MRC_SERVICE_TOKEN', 'ROKID_REMOTE_MRC_SERVICE']
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  try {
    process.env.ROKID_REMOTE_CONFIG = path.join(runtimeDir, 'config.json')
    process.env.ROKID_REMOTE_MRC_SERVICE_URL = service.url
    delete process.env.ROKID_REMOTE_MRC_SERVICE
    delete process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN
    assert.equal(await discoverMrcService({ timeoutMs: 300 }), null, '缺失 token 的 env 服务不可用')
    assert.equal(await ensureMrcService({ timeoutMs: 300, spawnWaitMs: 500 }), null)
    process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN = 'wrong-token'
    assert.equal(await discoverMrcService({ timeoutMs: 300 }), null, '错误 token 的 env 服务不可用')
    process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN = service.token
    const ok = await discoverMrcService({ timeoutMs: 300 })
    assert.equal(ok?.url, service.url, '正确 token 的 env 服务可用')
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('service-client: env 指定服务不可用时快速返回 null（fail-open，不偷偷另起服务）', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-deadenv-'))
  const keys = [
    'ROKID_REMOTE_CONFIG',
    'ROKID_REMOTE_MRC_SERVICE_URL',
    'ROKID_REMOTE_MRC_SERVICE_TOKEN',
    'ROKID_REMOTE_MRC_SERVICE',
    'ROKID_REMOTE_APP',
  ]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  try {
    process.env.ROKID_REMOTE_CONFIG = path.join(tmp, 'config.json')
    process.env.ROKID_REMOTE_MRC_SERVICE_URL = 'http://127.0.0.1:1'
    delete process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN
    delete process.env.ROKID_REMOTE_MRC_SERVICE
    const started = Date.now()
    assert.equal(await discoverMrcService({ timeoutMs: 200 }), null)
    assert.equal(await ensureMrcService({ spawnWaitMs: 2000, timeoutMs: 200 }), null)
    assert.ok(Date.now() - started < 1500, 'env 死服务应快速 fail-open，不应空等 spawnWaitMs')
    assert.equal(readRegistryFile(path.join(tmp, 'mrc-service.json')), null)
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('service-client: ROKID_REMOTE_MRC_SERVICE=0 强制关闭独立服务（旧模式）', async () => {
  const keys = ['ROKID_REMOTE_MRC_SERVICE', 'ROKID_REMOTE_MRC_SERVICE_URL']
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  try {
    process.env.ROKID_REMOTE_MRC_SERVICE = '0'
    delete process.env.ROKID_REMOTE_MRC_SERVICE_URL
    assert.equal(await ensureMrcService({ spawnWaitMs: 200, timeoutMs: 100 }), null)
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
})

test('package: files 包含 standalone（独立 MRC 服务脚本随包发布）', async () => {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(path.resolve(here, '..', 'package.json'), 'utf8'))
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('standalone'))
})

test('service: device-status 接口带 token 转发设备 /status；权限失效（fetch EHOSTUNREACH 但 curl 可达）触发回调', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-devicestatus-'))
  const device = http.createServer((req, res) => {
    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ state: 'streaming', width: 1920, height: 1200, mediaGeneration: 7 }))
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((resolve) => device.listen(0, '127.0.0.1', resolve))
  const deviceUrl = `http://127.0.0.1:${device.address().port}`
  const upstreams = []
  let blockedInfo = null
  const service = await createMrcService({
    port: 0,
    runtimeDir,
    log: () => {},
    resolveBase: () => deviceUrl,
    leaseCheckMs: 500,
    onLocalNetworkBlocked: (info) => {
      blockedInfo = info
    },
    createUpstream: () => {
      const upstream = new FakeUpstream()
      upstream.start = async () => {
        throw Object.assign(new Error('fetch failed'), { cause: { code: 'EHOSTUNREACH' } })
      }
      upstreams.push(upstream)
      return upstream
    },
  })
  await service.listen()
  let wsClient = null
  try {
    const unauth = await fetch(`${service.url}/__rokid-mrc/device-status?serial=192.0.2.10:5555`)
    assert.equal(unauth.status, 401)
    const auth = { 'x-rokid-mrc-token': service.token }
    const ok = await fetch(`${service.url}/__rokid-mrc/device-status?serial=192.0.2.10:5555`, { headers: auth })
    assert.equal(ok.status, 200)
    const payload = await ok.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.status.state, 'streaming')
    assert.equal(payload.status.mediaGeneration, 7)

    if (process.platform === 'darwin') {
      wsClient = connectWs(
        `${service.url.replace(/^http/, 'ws')}/remote/mrc/stream?serial=192.0.2.10:5555&visible=1&focused=1&clientId=net&token=${service.token}`,
      )
      await wsClient.open
      await waitFor(() => blockedInfo !== null, 4000)
      assert.equal(blockedInfo.base, deviceUrl)
      assert.equal(blockedInfo.serial, 'ip:192.0.2.10')
    }
  } finally {
    try {
      wsClient?.ws?.close()
    } catch {}
    await service.close()
    await new Promise((resolve) => device.close(resolve))
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('service-client: 按需拉起 detached 独立服务并复用（registry 发现）', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-spawn-'))
  const keys = [
    'ROKID_REMOTE_CONFIG',
    'ROKID_REMOTE_MRC_SERVICE_PORT',
    'ROKID_REMOTE_MRC_SERVICE_HOST',
    'ROKID_REMOTE_MRC_SERVICE_URL',
    'ROKID_REMOTE_MRC_SERVICE_TOKEN',
    'ROKID_REMOTE_MRC_SERVICE',
    'ROKID_REMOTE_APP',
    'ROKID_REMOTE_MRC_SERVICE_QUIET',
    'ROKID_REMOTE_MRC_LEASE_TTL_MS',
  ]
  const saved = {}
  for (const key of keys) saved[key] = process.env[key]
  let pid = 0
  try {
    const port = await freePort()
    process.env.ROKID_REMOTE_CONFIG = path.join(tmp, 'config.json')
    process.env.ROKID_REMOTE_MRC_SERVICE_PORT = String(port)
    delete process.env.ROKID_REMOTE_MRC_SERVICE_URL
    delete process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN
    delete process.env.ROKID_REMOTE_MRC_SERVICE
    delete process.env.ROKID_REMOTE_MRC_SERVICE_HOST
    delete process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS
    process.env.ROKID_REMOTE_APP = 'SpawnTest'
    process.env.ROKID_REMOTE_MRC_SERVICE_QUIET = '1'

    const first = await ensureMrcService({ spawnWaitMs: 6000 })
    assert.ok(first && first.url, '应拉起独立 MRC 服务')
    assert.equal(first.reused, false)
    const health = await checkMrcServiceHealth(first.url)
    assert.equal(health.ok, true)
    assert.equal(health.name, 'rokid-remote-mrc-service')
    assert.notEqual(health.pid, process.pid, '独立服务应为独立进程')
    pid = health.pid

    const registry = readRegistryFile(mrcRegistryPath())
    assert.equal(registry.pid, pid)
    assert.equal(registry.url, first.url)
    assert.equal(first.port, registry.port)
    assert.ok(registry.token && registry.token.length >= 16, 'registry 应写入鉴权 token')

    const second = await ensureMrcService({ spawnWaitMs: 1000 })
    assert.equal(second.url, first.url)
    assert.equal(second.reused, true)
  } finally {
    if (!pid) {
      try {
        pid = Number(readRegistryFile(mrcRegistryPath())?.pid) || 0
      } catch {
        pid = 0
      }
    }
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* 已退出 */
      }
      let deadline = Date.now() + 2000
      let alive = true
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0)
        } catch {
          alive = false
          break
        }
        await sleep(50)
      }
      if (alive) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          /* ignore */
        }
        deadline = Date.now() + 1000
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0)
            await sleep(50)
          } catch {
            break
          }
        }
      }
    }
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('宿主代理: /remote/mrc/stream 转发到独立服务并透传 presence/hidden/帧', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-proxy-'))
  const fixtures = path.join(here, 'fixtures')
  const fakeAdb = path.join(tmp, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const stateFile = path.join(tmp, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ port: null }))

  const envKeys = [
    'ROKID_REMOTE_SERIAL',
    'ROKID_REMOTE_ADB',
    'ROKID_REMOTE_CONFIG',
    'ROKID_REMOTE_MRC_SERVICE_URL',
    'ROKID_REMOTE_MRC_SERVICE_TOKEN',
    'ROKID_REMOTE_MRC_SERVICE',
    'ROKID_REMOTE_APP',
    'ROKID_REMOTE_MRC_LEASE_TTL_MS',
    'FAKE_ADB_STATE',
    'FAKE_ADB_SERVER',
    'FAKE_ADB_FORWARDS',
    'FAKE_ADB_DEVICES',
  ]
  const saved = {}
  for (const key of envKeys) saved[key] = process.env[key]

  const upstreams = []
  let service = null
  let host = null
  let panel = null
  try {
    const runtimeDir = path.join(tmp, 'runtime')
    service = await createMrcService({
      port: 0,
      runtimeDir,
      log: () => {},
      leaseCheckMs: 25,
      leaseTtlMs: 5000,
      graceMs: 80,
      bgGraceMs: 80,
      resolveBase: () => 'http://192.0.2.1:18080',
      createUpstream: () => {
        const upstream = new FakeUpstream()
        upstreams.push(upstream)
        return upstream
      },
    })
    await service.listen()

    process.env.ROKID_REMOTE_SERIAL = '127.0.0.1:5555'
    process.env.ROKID_REMOTE_ADB = fakeAdb
    process.env.ROKID_REMOTE_CONFIG = path.join(tmp, 'config.json')
    process.env.ROKID_REMOTE_MRC_SERVICE_URL = service.url
    process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN = service.token
    delete process.env.ROKID_REMOTE_MRC_SERVICE
    process.env.ROKID_REMOTE_APP = 'ProxyHost'
    process.env.FAKE_ADB_STATE = stateFile
    process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
    process.env.FAKE_ADB_FORWARDS = path.join(tmp, 'forwards.json')
    process.env.FAKE_ADB_DEVICES = ['List of devices attached', '127.0.0.1:5555\tdevice', ''].join('\n')

    host = await startLocalHost({ port: 0, host: '127.0.0.1' })
    // 故意不传 serial：宿主应 resolveSerial 后把解析出的 serial 传给独立服务（回归）
    panel = connectWs(
      `ws://127.0.0.1:${host.port}/remote/mrc/stream?visible=1&focused=1&interactAt=100&since=100&clientId=panel1`,
    )
    await panel.open
    await waitFor(() => upstreams.length === 1)
    const entry = service.state().entries[0]
    assert.equal(entry.serial, 'ip:127.0.0.1', '服务按 IP 规范 key 管理同一设备流')
    assert.equal(entry.active.ownerId, 'ProxyHost:' + process.pid + ':panel1')
    assert.equal(entry.active.presence.app, 'ProxyHost')
    assert.equal(entry.active.presence.clientId, 'panel1')

    upstreams[0].emit('config', { codec: 'avc1.64001F' })
    upstreams[0].emit('frame', { key: true, unit: KEY(9) })
    await waitFor(() => panel.frames.length === 1)
    assert.ok(panel.texts.some((m) => m && m.type === 'config' && m.codec === 'avc1.64001F'))

    // 隐藏关闭 → 代理透传 reason=hidden → 立即释放租约；上游进后台宽限（bgGraceMs=80）到期才释放
    panel.close(1000, 'hidden')
    await waitFor(() => service.state().entries.length === 0, 5000, '后台宽限到期后条目清空')
    assert.equal(upstreams[0].stopped, true)
    const lease = new DeviceLease({ dir: path.join(runtimeDir, 'mrc-leases') })
    assert.equal(lease.read('ip:127.0.0.1'), null)
  } finally {
    try {
      panel?.ws?.close()
    } catch {}
    if (host) await host.close().catch(() => {})
    if (service) await service.close().catch(() => {})
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(tmp, { recursive: true, force: true })
  }
})
