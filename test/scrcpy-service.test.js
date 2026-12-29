// Rokid Remote —— 独立 scrcpy 服务 / active·standby 仲裁 / 宿主代理集成测试
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { createScrcpyService, readScrcpyRegistryFile, writeRegistryFile } from '../src/scrcpy/service.js'
import { createMrcService } from '../src/mrc/service.js'
import { discoverScrcpyService, ensureScrcpyService, stopScrcpyService } from '../src/scrcpy/service-client.js'
import { DeviceLease } from '../src/lease.js'
import { apply } from '../lib/index.js'
import { freePort } from '../src/scrcpy/session.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')

class FakeSession extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.serial = options.serial
    this.displayId = options.displayId ?? null
    this.running = false
    this.stopped = false
    this.codec = 'h264'
    this.width = 1280
    this.height = 720
    this.deviceName = 'fake-device'
    this.crop = options.crop || ''
    this.sps = Buffer.from([0, 0, 0, 1, 0x67, 0x42])
    this.pps = Buffer.from([0, 0, 0, 1, 0x68, 0xce])
    this.frames = 0
    this.touches = []
  }
  get state() {
    return {
      running: this.running,
      serial: this.serial,
      scid: 'fake',
      transport: 'fake',
      port: 0,
      codec: this.codec,
      width: this.width,
      height: this.height,
      deviceName: this.deviceName,
      frames: this.frames,
      bytes: 0,
      displayId: this.displayId,
      uptimeMs: this.running ? 10 : 0,
      error: null,
    }
  }
  async start() {
    if (this.running) return this
    this.running = true
    this.stopped = false
    this.emit('config', {
      codec: this.codec,
      width: this.width,
      height: this.height,
      deviceName: this.deviceName,
      cropped: Boolean(this.crop),
    })
    return this
  }
  async stop({ silent = false } = {}) {
    const was = this.running
    this.running = false
    this.stopped = true
    if (was && !silent) this.emit('end', { reason: 'stopped' })
    return this
  }
  emitFrame(key = true, byte = 1) {
    this.frames += 1
    this.emit('frame', {
      key,
      unit: Buffer.from([0, 0, 0, 1, key ? 0x65 : 0x41, byte]),
    })
  }
  touch(action, point) {
    this.touches.push({ action, ...point })
    return true
  }
  down(point) {
    return this.touch('down', point)
  }
  move(point) {
    return this.touch('move', point)
  }
  up(point) {
    return this.touch('up', point)
  }
}

function connectWs(url) {
  const state = { texts: [], frames: [], closed: false, closeInfo: null, ws: null }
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
      let parsed = data
      try {
        parsed = JSON.parse(data)
      } catch {
        /* keep string */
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

function waitFor(condition, timeoutMs = 4000, label = '') {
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
        reject(new Error('waitFor timeout' + (label ? ': ' + label : '')))
        return
      }
      setTimeout(tick, 10)
    }
    tick()
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('scrcpy service: 双宿主 active/standby 抢占、失焦保留、隐藏交接、租约与空闲释放', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-svc-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    leaseTtlMs: 5000,
    idleStopMs: 80,
    bgGraceMs: 80,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const wsBase = service.url.replace(/^http/, 'ws')
  const serial = '192.0.2.10:5555'
  const streamKey = 'ip:192.0.2.10'
  const streamUrl = (q) => `${wsBase}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&token=${service.token}&${q}`
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'scrcpy-leases') })
  let a = null
  let b = null
  let c = null
  try {
    const reg = readScrcpyRegistryFile(path.join(runtimeDir, 'scrcpy-service.json'))
    assert.equal(reg.name, 'rokid-remote-scrcpy-service')
    assert.equal(reg.url, service.url)
    assert.equal(reg.token, service.token)

    a = connectWs(streamUrl('focused=1&interactAt=100&since=100&clientId=a&app=DSH&participant=DSH:111&pid=111'))
    await a.open
    await waitFor(() => sessions.length === 1)
    assert.equal(lease.read(streamKey).owner.id, 'DSH:111:a')
    assert.equal(sessions[0].running, true)
    await waitFor(() => a.texts.some((m) => m && m.type === 'config'))
    assert.ok(a.texts.some((m) => m && m.type === 'state' && m.state === 'active'))
    sessions[0].emitFrame(true, 1)
    await waitFor(() => a.frames.length === 1)

    // OpenCode 面板获得焦点（interactAt 更新）→ 抢占租约，不重建会话
    b = connectWs(streamUrl('focused=1&interactAt=200&since=200&clientId=b&app=OpenCode&participant=OpenCode:222&pid=222'))
    await b.open
    await waitFor(() => lease.read(streamKey)?.owner.id === 'OpenCode:222:b')
    assert.equal(sessions.length, 1, '跨宿主抢占不重建 scrcpy 会话')
    await waitFor(() => a.texts.some((m) => m && m.type === 'state' && m.state === 'standby'))
    await waitFor(() => b.texts.some((m) => m && m.type === 'state' && m.state === 'active'))
    assert.ok(b.texts.some((m) => m && m.type === 'config'), '新 active 必须收到 config')
    assert.equal(a.closed, false, 'standby 保持 WS 连接')
    sessions[0].emitFrame(false, 2)
    await sleep(30)
    assert.equal(b.frames.length, 0, '新 active 在关键帧前丢弃 delta')
    assert.equal(a.frames.length, 1, 'standby 不再收帧')
    a.send({ type: 'touch', action: 'down', x: 0.5, y: 0.5 })
    await sleep(30)
    assert.equal(sessions[0].touches.length, 0, 'standby 通过视频 WS 注入触摸必须被拒绝')
    b.send({ type: 'touch', action: 'down', x: 0.5, y: 0.5 })
    await waitFor(() => sessions[0].touches.length === 1)
    sessions[0].emitFrame(true, 2)
    await waitFor(() => b.frames.length === 1)

    // B 失焦：租约保留、连接不断、继续收帧
    b.send({ type: 'presence', visible: true, focused: false })
    await sleep(30)
    assert.equal(lease.read(streamKey).owner.id, 'OpenCode:222:b')
    sessions[0].emitFrame(true, 3)
    await waitFor(() => b.frames.length === 2)
    assert.equal(a.frames.length, 1)

    // A 重新聚焦（更新交互时间）→ 反抢
    a.send({ type: 'presence', visible: true, focused: true, interactAt: 300 })
    await waitFor(() => lease.read(streamKey)?.owner.id === 'DSH:111:a')
    await waitFor(() => b.texts.some((m) => m && m.type === 'state' && m.state === 'standby'))
    sessions[0].emitFrame(true, 4)
    await waitFor(() => a.frames.length === 2)

    // A 隐藏：释放租约，B 接手 active，复用同一会话
    a.send({ type: 'presence', visible: false })
    await waitFor(() => lease.read(streamKey)?.owner.id === 'OpenCode:222:b')
    await waitFor(() => b.texts.filter((m) => m && m.type === 'state' && m.state === 'active').length >= 2)
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].running, true)

    // 全部隐藏 → 租约与 active 一并保留（后台宽限，测试 bgGraceMs=80），不再降级 standby
    const bStandbyBefore = b.texts.filter((m) => m && m.type === 'state' && m.state === 'standby').length
    b.send({ type: 'presence', visible: false })
    await sleep(30)
    assert.equal(lease.read(streamKey)?.owner.id, 'OpenCode:222:b', '后台宽限内保留租约')
    assert.equal(sessions[0].running, true, '后台宽限内保留会话')
    assert.equal(service.state().entries.length, 1)
    assert.equal(
      b.texts.filter((m) => m && m.type === 'state' && m.state === 'standby').length,
      bStandbyBefore,
      '全部隐藏不再下发 standby（客户端不拆画布/不重建解码器）',
    )

    // 后台宽限到期且无可见客户端 → 停会话；隐藏 WS 仍连着 → 保留 entry（重新可见可恢复）
    await waitFor(() => !sessions[0].running, 3000, '后台宽限到期后停会话')
    assert.equal(service.state().entries.length, 1, '后台宽限到期保留 entry（隐藏 WS 仍连着）')

    // 重新打开面板（新建 WS）→ 重新起会话
    c = connectWs(streamUrl('focused=1&interactAt=400&since=400&clientId=c&app=DSH&participant=DSH:111&pid=111'))
    await c.open
    await waitFor(() => sessions.length === 2, '重新可见（新连接）后重新起会话')
    await waitFor(() => sessions[1].running)

    // c 离开后只剩 a/b 隐藏客户端 → 后台宽限到期停会话，entry 保留（隐藏 WS 未断）
    c.close(1000, 'released')
    await waitFor(() => !sessions[1].running, 3000, '后台宽限到期后停会话')
    assert.equal(service.state().entries.length, 1, '隐藏 WS 仍连着 → entry 保留')
    // 隐藏客户端也断开（reason=hidden）→ 后台宽限到期后清 entry
    a.close(1000, 'hidden')
    b.close(1000, 'hidden')
    await waitFor(() => service.state().entries.length === 0, 3000, '隐藏客户端都断开后清 entry')
  } finally {
    try {
      a?.ws?.close()
    } catch {}
    try {
      b?.ws?.close()
    } catch {}
    try {
      c?.ws?.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy service: token 鉴权 / refresh / touch / stop 控制端点', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-svc-ctl-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 500,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const serial = '192.0.2.20:5555'
  const url = `${service.url.replace(/^http/, 'ws')}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&clientId=z&app=DSH&participant=DSH:9&pid=9&token=${service.token}`
  const z = connectWs(url)
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'scrcpy-leases') })
  try {
    await z.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    assert.equal(lease.read('ip:192.0.2.20').owner.id, 'DSH:9:z')

    const unauthState = await fetch(service.url + '/__rokid-scrcpy/state')
    assert.equal(unauthState.status, 401)
    const unauthStop = await fetch(service.url + '/__rokid-scrcpy/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial }),
    })
    assert.equal(unauthStop.status, 401)
    const bad = new WebSocket(
      `${service.url.replace(/^http/, 'ws')}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&clientId=bad`,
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

    const auth = { 'content-type': 'application/json', 'x-rokid-scrcpy-token': service.token }
    const stateRes = await fetch(service.url + '/__rokid-scrcpy/state', { headers: auth })
    assert.equal(stateRes.status, 200)
    // WS refresh 协议与服务/本地路径对齐
    z.send({ type: 'refresh' })
    await waitFor(() => sessions.length === 2 && sessions[1].running)
    assert.equal(sessions[0].running, false)
    const refresh = await fetch(service.url + '/__rokid-scrcpy/refresh', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serial }),
    })
    assert.equal(refresh.status, 200)
    const refreshJson = await refresh.json()
    assert.equal(refreshJson.reset, true)
    await waitFor(() => sessions.length === 3 && sessions[2].running)
    assert.equal(sessions[1].running, false)

    const badTouch = await fetch(service.url + '/__rokid-scrcpy/touch', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serial, message: { type: 'touch', action: 'down', x: 0.5, y: 0.5 }, ownerId: 'DSH:9:other' }),
    })
    assert.equal(badTouch.status, 200)
    assert.equal((await badTouch.json()).ok, false, '非 active owner 的触摸必须拒绝')
    const touch = await fetch(service.url + '/__rokid-scrcpy/touch', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serial, message: { type: 'touch', action: 'down', x: 0.5, y: 0.5 }, ownerId: 'DSH:9:z' }),
    })
    assert.equal(touch.status, 200)
    const touchJson = await touch.json()
    assert.equal(touchJson.ok, true)
    await waitFor(() => sessions[2].touches.length === 1)
    assert.equal(sessions[2].touches[0].action, 'down')

    const stop = await fetch(service.url + '/__rokid-scrcpy/stop', {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ serial, reason: 'user-stop' }),
    })
    assert.equal(stop.status, 200)
    await waitFor(() => z.texts.some((m) => m && m.type === 'end' && m.reason === 'stopped'))
    await waitFor(() => service.state().entries.length === 0)
    assert.equal(lease.read('ip:192.0.2.20'), null)
    assert.equal(sessions[2].running, false)
    await waitFor(() => z.closed)
  } finally {
    try {
      z.ws.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy 宿主代理: /remote/stream 走独立服务，presence/帧/状态/触摸直通，/remote/scrcpy 反映服务会话', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-proxy-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir: dir,
    log: () => {},
    leaseCheckMs: 25,
    idleStopMs: 100,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const saved = {
    ROKID_REMOTE_CONFIG: process.env.ROKID_REMOTE_CONFIG,
    ROKID_REMOTE_SCRCPY_SERVICE: process.env.ROKID_REMOTE_SCRCPY_SERVICE,
    ROKID_REMOTE_SCRCPY_SERVICE_URL: process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL,
    ROKID_REMOTE_SCRCPY_SERVICE_TOKEN: process.env.ROKID_REMOTE_SCRCPY_SERVICE_TOKEN,
  }
  process.env.ROKID_REMOTE_CONFIG = path.join(dir, 'config.json')
  delete process.env.ROKID_REMOTE_SCRCPY_SERVICE
  process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL = service.url
  process.env.ROKID_REMOTE_SCRCPY_SERVICE_TOKEN = service.token

  const routes = new Map()
  const upgrades = new Map()
  const disposers = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} },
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
  let a = null
  let b = null
  let ctl = null
  try {
    const serial = '192.0.2.50:5555'
    a = connectWs(`ws://127.0.0.1:${port}/remote/stream?serial=${encodeURIComponent(serial)}&displayId=2&visible=1&focused=1&interactAt=100&clientId=pa&session=s1`)
    await a.open
    await waitFor(() => sessions.length === 1 && sessions[0].running, 5000, '代理启动服务会话')
    assert.equal(sessions[0].displayId, 2, '面板 displayId 查询参数应经代理透传给服务')
    await waitFor(() => a.texts.some((m) => m && m.type === 'config'))
    sessions[0].emitFrame(true, 1)
    await waitFor(() => a.frames.length === 1)

    const stateRes = await new Promise((resolve, reject) => {
      http.get({ port, host: '127.0.0.1', path: '/remote/scrcpy' }, (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (c) => {
          raw += c
        })
        res.on('end', () => resolve(JSON.parse(raw)))
      }).on('error', reject)
    })
    assert.equal(stateRes.ok, true)
    assert.equal(stateRes.sessions.length, 1)
    assert.equal(stateRes.sessions[0].running, true)
    assert.equal(stateRes.sessions[0].width, 1280)
    assert.equal(stateRes.sessions[0].clients, 1)

    // 第二个窗口聚焦抢占：presence 经代理送到服务，第一窗口收 standby
    b = connectWs(`ws://127.0.0.1:${port}/remote/stream?serial=${encodeURIComponent(serial)}&displayId=2&visible=1&focused=1&interactAt=200&clientId=pb&session=s1`)
    await b.open
    await waitFor(() => a.texts.some((m) => m && m.type === 'state' && m.state === 'standby'))
    await waitFor(() => b.texts.some((m) => m && m.type === 'state' && m.state === 'active'))
    assert.equal(sessions.length, 1, '同设备代理到同一服务会话')

    // 控制小通道触摸经宿主转服务
    ctl = new WebSocket(`ws://127.0.0.1:${port}/remote/control?serial=${encodeURIComponent(serial)}&session=s1&clientId=pb`)
    await new Promise((resolve, reject) => {
      ctl.addEventListener('open', resolve, { once: true })
      ctl.addEventListener('error', reject, { once: true })
    })
    ctl.send(JSON.stringify({ type: 'touch', action: 'down', x: 0.25, y: 0.5 }))
    ctl.send(JSON.stringify({ type: 'touch', action: 'up', x: 0.25, y: 0.5 }))
    await waitFor(() => sessions[0].touches.length >= 2)
    assert.deepEqual(
      sessions[0].touches.slice(0, 2).map((t) => t.action),
      ['down', 'up'],
    )

    // stop 路由同时停掉服务会话并关闭面板 WS
    const stopRes = await new Promise((resolve, reject) => {
      const body = JSON.stringify({ serial })
      const req = http.request(
        { port, host: '127.0.0.1', path: '/remote/scrcpy/stop', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
        (res) => {
          let raw = ''
          res.setEncoding('utf8')
          res.on('data', (c) => {
            raw += c
          })
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw) }))
        },
      )
      req.on('error', reject)
      req.end(body)
    })
    assert.equal(stopRes.status, 200)
    assert.equal(stopRes.json.ok, true)
    await waitFor(() => service.state().entries.length === 0)
    await waitFor(() => sessions[0].running === false)
  } finally {
    try {
      a?.ws?.close()
    } catch {}
    try {
      b?.ws?.close()
    } catch {}
    try {
      ctl?.close()
    } catch {}
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {}
    }
    await new Promise((resolve) => server.close(() => resolve()))
    await service.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scrcpy service-client: 环境变量指向死服务时 fail-open，ROKID_REMOTE_SCRCPY_SERVICE=0 关闭', async () => {
  const keys = ['ROKID_REMOTE_SCRCPY_SERVICE', 'ROKID_REMOTE_SCRCPY_SERVICE_URL', 'ROKID_REMOTE_SCRCPY_SERVICE_TOKEN']
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  try {
    process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL = 'http://127.0.0.1:1'
    delete process.env.ROKID_REMOTE_SCRCPY_SERVICE_TOKEN
    delete process.env.ROKID_REMOTE_SCRCPY_SERVICE
    assert.equal(await ensureScrcpyService({ spawn: false, timeoutMs: 200 }), null)
    assert.equal(await stopScrcpyService('http://127.0.0.1:1', 'x', 'user-stop', ''), null)
    process.env.ROKID_REMOTE_SCRCPY_SERVICE = '0'
    assert.equal(await ensureScrcpyService({ spawn: false, timeoutMs: 200 }), null)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('scrcpy service-client: registry 中 token 错误时 fail-open 回退内嵌（不把 401 服务当可用）', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-svc-token-'))
  const saved = Object.fromEntries(['ROKID_REMOTE_SCRCPY_SERVICE', 'ROKID_REMOTE_SCRCPY_SERVICE_URL', 'ROKID_REMOTE_SCRCPY_SERVICE_TOKEN'].map((k) => [k, process.env[k]]))
  const service = await createScrcpyService({ port: 0, runtimeDir, log: () => {}, writeRegistry: false })
  await service.listen()
  try {
    delete process.env.ROKID_REMOTE_SCRCPY_SERVICE
    delete process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL
    delete process.env.ROKID_REMOTE_SCRCPY_SERVICE_TOKEN
    const registryFile = path.join(runtimeDir, 'scrcpy-service.json')
    writeRegistryFile(registryFile, {
      version: 1,
      name: 'rokid-remote-scrcpy-service',
      url: service.url,
      host: '127.0.0.1',
      port: service.port,
      pid: process.pid,
      startedAt: Date.now(),
      token: 'wrong-token',
    })
    assert.equal(await discoverScrcpyService({ registryFile, timeoutMs: 300 }), null)
    assert.equal(await ensureScrcpyService({ registryFile, spawn: false, timeoutMs: 300 }), null)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})


class FakeMrcUpstream extends EventEmitter {
  constructor() {
    super()
    this.started = false
    this.stopped = false
    this.connected = false
    this.frameCount = 0
  }
  async requestKeyframe() {
    return true
  }
  async start() {
    this.started = true
  }
  async stop() {
    this.stopped = true
  }
}

test('同一设备可同时开启 MRC 与 scrcpy：服务/租约/停止互相独立（不互斥）', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-coexist-'))
  const scrcpySessions = []
  const mrcUpstreams = []
  const scrcpyService = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      scrcpySessions.push(session)
      return session
    },
  })
  const mrcService = await createMrcService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    resolveBase: () => 'http://192.0.2.1:18080',
    createUpstream: () => {
      const upstream = new FakeMrcUpstream()
      mrcUpstreams.push(upstream)
      return upstream
    },
  })
  await scrcpyService.listen()
  await mrcService.listen()
  const serial = '192.0.2.77:5555'
  const worldKey = 'ip:192.0.2.77'
  const scrcpyWs = connectWs(
    `${scrcpyService.url.replace(/^http/, 'ws')}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&clientId=s&app=DSH&participant=DSH:1&token=${scrcpyService.token}`,
  )
  const mrcWs = connectWs(
    `${mrcService.url.replace(/^http/, 'ws')}/remote/mrc/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&clientId=m&app=DSH&participant=DSH:1&token=${mrcService.token}`,
  )
  try {
    await scrcpyWs.open
    await mrcWs.open
    await waitFor(() => scrcpySessions.length === 1 && scrcpySessions[0].running)
    await waitFor(() => mrcUpstreams.length === 1 && mrcUpstreams[0].started)
    assert.equal((await fetch(scrcpyService.url + '/__rokid-scrcpy/state', { headers: { 'x-rokid-scrcpy-token': scrcpyService.token } }).then((r) => r.json())).entries.length, 1)
    assert.equal((await fetch(mrcService.url + '/__rokid-mrc/state', { headers: { 'x-rokid-mrc-token': mrcService.token } }).then((r) => r.json())).entries.length, 1)
    const scrcpyLease = new DeviceLease({ dir: path.join(runtimeDir, 'scrcpy-leases') })
    const mrcLease = new DeviceLease({ dir: path.join(runtimeDir, 'mrc-leases') })
    assert.ok(scrcpyLease.read(worldKey))
    assert.ok(mrcLease.read(worldKey))

    // 停 scrcpy 不得影响同设备 MRC 会话与租约
    await stopScrcpyService(scrcpyService.url, serial, 'user-stop', scrcpyService.token).catch(() => {})
    await waitFor(() => scrcpySessions[0].running === false)
    assert.equal(scrcpyLease.read(worldKey), null)
    assert.equal(mrcUpstreams[0].stopped, false, '停 scrcpy 不得停 MRC 上游')
    assert.ok(mrcLease.read(worldKey), '停 scrcpy 不得释放 MRC 租约')
    assert.equal(mrcWs.closed, false, 'MRC 面板连接保持')
  } finally {
    try {
      scrcpyWs.ws.close()
    } catch {}
    try {
      mrcWs.ws.close()
    } catch {}
    await scrcpyService.close()
    await mrcService.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})


test('scrcpy active: display 重开会话后新 active 必须重新等关键帧，期间 delta 丢弃', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-display-key-'))
  const sessions = []
  let wanted = 2
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    resolveDisplayId: () => wanted,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const ws = connectWs(
    `${service.url.replace(/^http/, 'ws')}/remote/stream?serial=192.0.2.60:5555&visible=1&focused=1&clientId=k&app=DSH&participant=DSH:1&token=${service.token}`,
  )
  try {
    await ws.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    await waitFor(() => ws.texts.some((m) => m && m.type === 'config'))
    sessions[0].emitFrame(true, 1)
    await waitFor(() => ws.frames.length === 1)

    wanted = 3
    await service.hub._reconcileTick()
    await service.hub._reconcileTick()
    await waitFor(() => sessions.length === 2 && sessions[1].running)
    await waitFor(() => ws.texts.filter((m) => m && m.type === 'config').length >= 2)
    sessions[1].emitFrame(false, 2)
    await sleep(30)
    assert.equal(ws.frames.length, 1, 'display 重开后的新会话 delta 在关键帧前不得放行')
    sessions[1].emitFrame(true, 3)
    await waitFor(() => ws.frames.length === 2)
  } finally {
    try {
      ws.ws.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy active: 隐藏客户端驱逐 active / 空闲宽限期接入隐藏客户端 → 进后台宽限（bgGraceMs 到期才停）', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-hidden-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    maxClients: 1,
    idleStopMs: 5000,
    bgGraceMs: 80,
    leaseCheckMs: 25,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const base = `${service.url.replace(/^http/, 'ws')}/remote/stream?serial=192.0.2.61:5555&token=${service.token}`
  const a = connectWs(base + '&visible=1&focused=1&clientId=a&app=DSH&participant=DSH:1')
  let b = null
  let c = null
  try {
    await a.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    // maxClients=1：隐藏的 B 挤掉唯一 active A，无可见客户端 → 进后台宽限（bgGraceMs=80），到期才停
    b = connectWs(base + '&visible=0&focused=0&clientId=b&app=DSH&participant=DSH:1')
    await b.open
    await sleep(30)
    assert.equal(sessions[0].running, true, '驱逐 active 后隐藏客户端进后台宽限，宽限内保留会话')
    assert.equal(service.state().entries[0].active, null)
    await waitFor(() => sessions[0].running === false, 3000, '后台宽限到期无可见客户端后停会话')
    await waitFor(() => a.closed, 2000, '被驱逐客户端应收到关闭')
    assert.equal(service.state().entries.length, 1, '后台宽限到期保留 entry（隐藏 WS 仍连着）')
    // 同一隐藏 WS 不做新连接，只发 presence 重新可见 → 应重新起会话（不能卡在 standby）
    b.send({ type: 'presence', visible: true, focused: true, interactAt: 200 })
    await waitFor(() => sessions.length === 2 && sessions[1].running, 3000, '宽限到期后同 WS 重新可见应重新起会话')
    b.close(1000, 'released')
    await waitFor(() => service.state().entries[0]?.clients === 0)
    // 空闲宽限期（idleStopMs=5000）内隐藏客户端接入：进入后台宽限，到期无可见客户端才停会话（entry 保留）
    assert.equal(sessions[1].running, true, '空闲宽限期默认保留会话')
    c = connectWs(base + '&visible=0&focused=0&clientId=c&app=DSH&participant=DSH:1')
    await c.open
    await sleep(30)
    assert.equal(sessions[1].running, true, '后台宽限内隐藏客户端接入仍保留会话')
    await waitFor(() => sessions[1].running === false, 3000, '后台宽限到期后停会话')
    assert.equal(service.state().entries.length, 1, '隐藏客户端还在 → entry 保留（重新可见可恢复）')
  } finally {
    try {
      a.ws.close()
    } catch {}
    try {
      b?.ws.close()
    } catch {}
    try {
      c?.ws.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy active: 后台宽限到期后同一隐藏 WS 复活 → 租约心跳重新武装（续租 + 外部 claim 立即让出）', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-bg-lease-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    leaseTtlMs: 250,
    idleStopMs: 5000,
    bgGraceMs: 60,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const wsBase = service.url.replace(/^http/, 'ws')
  const serial = '192.0.2.77:5555'
  const streamKey = 'ip:192.0.2.77'
  const url = `${wsBase}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&token=${service.token}&focused=1&interactAt=100&since=100&clientId=a&app=DSH&participant=DSH:1&pid=1`
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'scrcpy-leases') })
  let a = null
  try {
    a = connectWs(url)
    await a.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    await waitFor(() => lease.read(streamKey)?.owner.id === 'DSH:1:a')
    // 隐藏 → 后台宽限到期停会话（隐藏 WS 与租约保留、entry 保留）
    a.send({ type: 'presence', visible: false })
    await waitFor(() => !sessions[0].running, 3000, '后台宽限到期停会话')
    assert.equal(service.state().entries.length, 1, '隐藏 WS 仍连着 → entry 保留')
    assert.equal(lease.read(streamKey)?.owner.id, 'DSH:1:a', '后台宽限到期租约仍保留')
    // 同 WS 复活（不发新连接）→ 重新起会话，租约心跳必须重新武装（复核 F1）
    const standbyBefore = a.texts.filter((m) => m && m.type === 'state' && m.state === 'standby').length
    a.send({ type: 'presence', visible: true, focused: true, interactAt: 200 })
    await waitFor(() => sessions.length === 2 && sessions[1].running, 3000, '同 WS 复活应重新起会话')
    await sleep(600) // > 2×leaseTtlMs：心跳仍在续租，租约不应过期
    assert.equal(lease.read(streamKey)?.owner.id, 'DSH:1:a', '复活后租约心跳应重新武装（续租有效）')
    // 外部宿主 claim → 必须立即让出：停会话 + 下发 standby，不能继续用过期前的旧租约喂帧
    lease.claim(streamKey, { id: 'OpenCode:9:b', app: 'OpenCode', pid: 9, clientId: 'b' })
    await waitFor(() => !sessions[1].running, 3000, '外部 claim 后应立即停会话让出')
    await waitFor(() => a.texts.some((m) => m && m.type === 'state' && m.state === 'standby'), 2000, '外部 claim 后应下发 standby')
    assert.equal(lease.read(streamKey)?.owner.id, 'OpenCode:9:b')
    assert.ok(a.texts.filter((m) => m && m.type === 'state' && m.state === 'standby').length > standbyBefore)
  } finally {
    try {
      a?.ws?.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy active: 全部窗口隐藏保留租约期间外部 claim → 立即停会话并下发 standby', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-hidden-claim-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    leaseCheckMs: 25,
    leaseTtlMs: 5000,
    idleStopMs: 5000,
    bgGraceMs: 4000,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const wsBase = service.url.replace(/^http/, 'ws')
  const serial = '192.0.2.79:5555'
  const streamKey = 'ip:192.0.2.79'
  const url = `${wsBase}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&token=${service.token}&focused=1&interactAt=100&since=100&clientId=a&app=DSH&participant=DSH:1&pid=1`
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'scrcpy-leases') })
  let a = null
  try {
    a = connectWs(url)
    await a.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    await waitFor(() => lease.read(streamKey)?.owner.id === 'DSH:1:a')
    const standbyBefore = a.texts.filter((m) => m && m.type === 'state' && m.state === 'standby').length
    // 全部窗口隐藏 → 后台宽限内保留会话 + 租约 + active
    a.send({ type: 'presence', visible: false })
    await sleep(30)
    assert.equal(sessions[0].running, true, '后台宽限内保留会话')
    assert.equal(lease.read(streamKey)?.owner.id, 'DSH:1:a', '后台宽限内保留租约')
    // 外部宿主 claim → 立即停会话让出 + 下发 standby
    lease.claim(streamKey, { id: 'OpenCode:9:b', app: 'OpenCode', pid: 9, clientId: 'b' })
    await waitFor(() => !sessions[0].running, 3000, '外部 claim 后应立即停会话让出')
    await waitFor(() => a.texts.some((m) => m && m.type === 'state' && m.state === 'standby'), 2000, '外部 claim 后应下发 standby')
    assert.ok(a.texts.filter((m) => m && m.type === 'state' && m.state === 'standby').length > standbyBefore)
    assert.equal(lease.read(streamKey)?.owner.id, 'OpenCode:9:b')
  } finally {
    try {
      a?.ws?.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy service: bgGraceMs=0 隐藏立即停会话但保留 entry/WS，重新可见可再起会话', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-bg-zero-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    bgGraceMs: 0,
    leaseCheckMs: 25,
    idleStopMs: 5000,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const wsBase = service.url.replace(/^http/, 'ws')
  const serial = '192.0.2.63:5555'
  const url = `${wsBase}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&interactAt=100&since=100&clientId=a&app=DSH&participant=DSH:6&pid=6&token=${service.token}`
  const a = connectWs(url)
  try {
    await a.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    a.send({ type: 'presence', visible: false })
    await waitFor(() => sessions[0].running === false, 2000, 'bgGraceMs=0 隐藏立即停会话')
    assert.equal(service.state().entries.length, 1, 'entry 保留（WS 仍连着，可恢复）')
    a.send({ type: 'presence', visible: true, focused: true, interactAt: 200 })
    await waitFor(() => sessions.length === 2 && sessions[1].running, 3000, '重新可见后重新起会话')
  } finally {
    try {
      a.ws.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy service: 通用 TTL env ROKID_REMOTE_LEASE_TTL_MS 生效（未显式传 leaseTtlMs）', async () => {
  const prev = process.env.ROKID_REMOTE_LEASE_TTL_MS
  const prevScrcpy = process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS
  delete process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS
  process.env.ROKID_REMOTE_LEASE_TTL_MS = '7777'
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-ttl-env-'))
  try {
    const service = await createScrcpyService({ port: 0, runtimeDir, log: () => {} })
    try {
      assert.equal(service.lease.ttlMs, 7777)
    } finally {
      await service.close()
    }
  } finally {
    if (prev === undefined) delete process.env.ROKID_REMOTE_LEASE_TTL_MS
    else process.env.ROKID_REMOTE_LEASE_TTL_MS = prev
    if (prevScrcpy !== undefined) process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS = prevScrcpy
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('scrcpy service: 后台宽限期间外部租约抢占 → 立即停会话让出并清 entry', async () => {
  const runtimeDir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-bg-preempt-'))
  const sessions = []
  const service = await createScrcpyService({
    port: 0,
    runtimeDir,
    log: () => {},
    bgGraceMs: 4000,
    idleStopMs: 5000,
    leaseCheckMs: 25,
    resolveDisplayId: () => 0,
    createSession: (options) => {
      const session = new FakeSession(options)
      sessions.push(session)
      return session
    },
  })
  await service.listen()
  const wsBase = service.url.replace(/^http/, 'ws')
  const serial = '192.0.2.62:5555'
  const streamKey = 'ip:192.0.2.62'
  const url = `${wsBase}/remote/stream?serial=${encodeURIComponent(serial)}&visible=1&focused=1&interactAt=100&since=100&clientId=a&app=DSH&participant=DSH:5&pid=5&token=${service.token}`
  const lease = new DeviceLease({ dir: path.join(runtimeDir, 'scrcpy-leases') })
  const a = connectWs(url)
  let a2 = null
  try {
    await a.open
    await waitFor(() => sessions.length === 1 && sessions[0].running)
    assert.equal(lease.read(streamKey).owner.id, 'DSH:5:a')

    a.close(1000, 'hidden')
    await waitFor(() => lease.read(streamKey) === null, 2000, '隐藏立即释放租约')
    await sleep(50)
    assert.equal(sessions[0].running, true, '后台宽限内保留会话')
    assert.equal(service.state().entries.length, 1)

    lease.claim(streamKey, { id: 'OpenCode:6:b', app: 'OpenCode', pid: 6, clientId: 'b' })
    await waitFor(() => sessions[0].running === false, 2000, '外部 focused 租约抢占必须立即停会话让出')
    await waitFor(() => service.state().entries.length === 0, 2000, '被抢占后清掉空 entry')

    // 抢占方释放后新客户端回来：重新起会话
    lease.release(streamKey, 'OpenCode:6:b')
    a2 = connectWs(url.replace('clientId=a', 'clientId=a2').replace('since=100', 'since=200'))
    await a2.open
    await waitFor(() => sessions.length === 2 && sessions[1].running, 3000, '抢占方释放后可重新起会话')
  } finally {
    try {
      a.ws.close()
    } catch {}
    try {
      a2?.ws?.close()
    } catch {}
    await service.close()
    rmSync(runtimeDir, { recursive: true, force: true })
  }
})

test('standalone scrcpy-service: 默认路径按配置/设备解析 Display 并裁眼镜屏左眼', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-scrcpy-standalone-'))
  const configFile = path.join(dir, 'config.json')
  writeFileSync(configFile, JSON.stringify({ scrcpyTransport: 'adb' }))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fixtures', 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const port = await freePort()
  const argvFile = path.join(dir, 'argv.jsonl')
  const stateFile = path.join(dir, 'state.json')
  const env = {
    ...process.env,
    ROKID_REMOTE_CONFIG: configFile,
    ROKID_REMOTE_ADB: fakeAdb,
    ROKID_REMOTE_SCRCPY_SERVER: path.join(repoRoot, 'vendor', 'scrcpy-server'),
    ROKID_REMOTE_SCRCPY_SERVICE_PORT: String(port),
    ROKID_REMOTE_SCRCPY_SERVICE_QUIET: '1',
    ROKID_REMOTE_SCRCPY_PARENT_PID: String(process.pid),
    FAKE_ADB_STATE: stateFile,
    FAKE_ADB_SERVER: path.join(here, 'fixtures', 'fake-server.mjs'),
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: argvFile,
  }
  const child = spawn(process.execPath, [path.join(repoRoot, 'standalone', 'scrcpy-service.js')], {
    env,
    stdio: 'ignore',
  })
  const registryFile = path.join(dir, 'scrcpy-service.json')
  let ws = null
  try {
    await waitFor(() => existsSync(registryFile), 6000, 'standalone registry')
    const reg = JSON.parse(readFileSync(registryFile, 'utf8'))
    assert.equal(reg.url, `http://127.0.0.1:${port}`)
    assert.ok(reg.token)
    ws = connectWs(
      `${reg.url.replace(/^http/, 'ws')}/remote/stream?serial=fake-serial&visible=1&focused=1&clientId=st&app=DSH&participant=DSH:1&token=${reg.token}`,
    )
    await ws.open
    await waitFor(() => ws.texts.some((m) => m && m.type === 'config'), 6000, 'standalone config')
    const config = ws.texts.find((m) => m && m.type === 'config')
    assert.equal(config.cropped, true, '不传 displayId 时也应按设备默认眼镜屏裁左眼')
    const argv = readFileSync(argvFile, 'utf8')
    assert.ok(argv.includes('display_id=2'), '应按 dumpsys 选中的默认 Display 2 起流')
    assert.ok(argv.includes('crop=1920:1200:0:0'), '3840×1200 眼镜屏必须传左眼裁剪参数')
  } finally {
    try {
      ws?.ws?.close()
    } catch {}
    try {
      child.kill('SIGTERM')
    } catch {}
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve()
      const timer = setTimeout(resolve, 1500)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    rmSync(dir, { recursive: true, force: true })
  }
})
