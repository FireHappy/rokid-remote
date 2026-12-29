import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MrcHub } from '../src/mrc/hub.js'
import { DeviceLease } from '../src/lease.js'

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

function makeConn() {
  const sent = []
  return {
    sent,
    closed: false,
    readyState: 1,
    send(payload) {
      this.sent.push(payload)
    },
    close(code, reason) {
      this.closed = true
      this.code = code
      this.reason = reason
      this.readyState = 3
    },
  }
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

function makeHub(overrides = {}) {
  const upstreams = []
  const hub = new MrcHub({
    graceMs: 40,
    bgGraceMs: 40,
    retryMs: 30,
    resolveBase: () => 'http://192.0.2.1:18080',
    createUpstream: () => {
      const upstream = new FakeUpstream()
      upstreams.push(upstream)
      return upstream
    },
    log: () => {},
    ...overrides,
  })
  return { hub, upstreams }
}

const textOf = (entry) => {
  try {
    return JSON.parse(String(entry))
  } catch {
    return null
  }
}

test('hub: 单上游 active 仲裁：standby 不发帧，聚焦切换后补 config/PLI，不重建上游', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  assert.equal(upstreams.length, 1)
  await tick()

  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88])
  const delta = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a])
  upstreams[0].emit('config', { codec: 'avc1.64001F' })
  upstreams[0].emit('frame', { key: false, unit: delta })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 0, '等待关键帧前的 delta 不下发')

  upstreams[0].emit('frame', { key: true, unit: key })
  const binaries = a.sent.filter((p) => Buffer.isBuffer(p))
  assert.equal(binaries.length, 1)
  assert.equal(Buffer.compare(binaries[0], key), 0)

  // a 失焦但仍是唯一可见客户端：不得断开、不得让出，继续收帧
  hub.updatePresence('serial-1', a, { visible: true, focused: false })
  assert.equal(a.closed, false, '失焦不应断开连接')
  assert.equal(a.mrcRole, 'active', '没有更高优先级窗口时继续 active')
  const keyKeep = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x81])
  upstreams[0].emit('frame', { key: true, unit: keyKeep })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 2, '失焦后仍继续收帧')

  // b 可见且聚焦 = 更高优先级，请求流后接手；a 变 standby 但连接保持
  upstreams[0].connected = true
  upstreams[0].frameCount = 1
  const b = makeConn()
  hub.subscribe('serial-1', b, { visible: true, focused: true, since: 200, interactAt: 0 })
  assert.equal(upstreams.length, 1, '复用同一上游不重建')
  assert.equal(a.closed, false, '让出但不断开')
  assert.equal(a.mrcRole, 'standby')
  assert.equal(b.mrcRole, 'active')
  assert.equal(textOf(b.sent.find((p) => textOf(p)?.type === 'state' && textOf(p)?.state === 'active'))?.state, 'active')
  const bConfig = b.sent.map(textOf).find((m) => m && m.type === 'config')
  assert.equal(bConfig?.codec, 'avc1.64001F', '新 active 补发 config')
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 0, '热接入不补陈旧关键帧')
  assert.equal(upstreams[0].keyframeRequests, 1, '请求设备出新 IDR（PLI）')
  const key2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x99])
  upstreams[0].emit('frame', { key: true, unit: key2 })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 2, 'standby 不再收帧')
  const fresh = b.sent.filter((p) => Buffer.isBuffer(p))
  assert.equal(fresh.length, 1, '新 IDR 到达后只下发给 active')
  assert.equal(Buffer.compare(fresh[0], key2), 0)
  await hub.dispose()
})

test('hub: 可见窗口都无焦点时按先来后到（since 更早者 active），后来聚焦才抢占', async () => {
  const { hub, upstreams } = makeHub()
  const early = makeConn()
  const late = makeConn()
  hub.subscribe('serial-1', early, { visible: true, focused: false, since: 100, interactAt: 0 })
  hub.subscribe('serial-1', late, { visible: true, focused: false, since: 200, interactAt: 0 })
  await tick()
  assert.equal(early.mrcRole, 'active')
  assert.equal(late.mrcRole, 'standby')
  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa])
  upstreams[0].emit('frame', { key: true, unit: key })
  assert.equal(early.sent.filter((p) => Buffer.isBuffer(p)).length, 1)
  assert.equal(late.sent.filter((p) => Buffer.isBuffer(p)).length, 0)

  // 后开窗口获得焦点 → 更高优先级抢占；早开窗口变 standby 但不断开
  hub.updatePresence('serial-1', late, { focused: true })
  assert.equal(late.mrcRole, 'active')
  assert.equal(early.mrcRole, 'standby')
  assert.equal(early.closed, false)
  const key2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xbb])
  upstreams[0].emit('frame', { key: true, unit: key2 })
  assert.equal(early.sent.filter((p) => Buffer.isBuffer(p)).length, 1)
  const lateFrames = late.sent.filter((p) => Buffer.isBuffer(p))
  assert.ok(lateFrames.length >= 1, '新 active 收到关键帧')
  assert.equal(Buffer.compare(lateFrames.at(-1), key2), 0)
  await hub.dispose()
})

test('hub: 同窗口多面板（都 focused）按最近交互 interactAt 先后选 active', async () => {
  const { hub } = makeHub()
  const panelA = makeConn()
  const panelB = makeConn()
  hub.subscribe('serial-1', panelA, { visible: true, focused: true, since: 100, interactAt: 0 })
  hub.subscribe('serial-1', panelB, { visible: true, focused: true, since: 50, interactAt: 0 })
  await tick()
  assert.equal(panelB.mrcRole, 'active', 'interactAt 相同按 since 更早')
  assert.equal(panelA.mrcRole, 'standby')
  hub.updatePresence('serial-1', panelA, { interactAt: 500 })
  assert.equal(panelA.mrcRole, 'active', '最近交互的面板优先')
  assert.equal(panelB.mrcRole, 'standby')
  await hub.dispose()
})

test('hub: active 隐藏后由其它可见 standby 立即接手，上游不重建；全部隐藏进后台宽限，到期才释放', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  const b = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  hub.subscribe('serial-1', b, { visible: true, focused: false, since: 200, interactAt: 0 })
  await tick()
  assert.equal(upstreams.length, 1)
  assert.equal(a.mrcRole, 'active')
  assert.equal(b.mrcRole, 'standby')
  upstreams[0].connected = true
  upstreams[0].frameCount = 1

  hub.unsubscribe('serial-1', a, 'hidden')
  assert.equal(b.mrcRole, 'active', '隐藏后无需等待，下一可见窗口接手')
  assert.equal(upstreams[0].stopped, false, '上游不重建')
  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xcc])
  upstreams[0].emit('frame', { key: true, unit: key })
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 1)

  hub.unsubscribe('serial-1', b, 'hidden')
  await tick(20)
  assert.equal(upstreams[0].stopped, false, '全部隐藏：后台宽限内保留上游（bgGraceMs=40）')
  assert.equal(hub.entries.has('serial-1'), true)
  await tick(80)
  assert.equal(upstreams[0].stopped, true, '后台宽限到期且无客户端 → 释放上游')
  assert.equal(hub.entries.has('serial-1'), false)
  await hub.dispose()
})

test('hub: active 切换强制 PLI，切换后等新关键帧前的 delta 不发', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa])
  upstreams[0].emit('config', { codec: 'avc1.64001F' })
  upstreams[0].emit('frame', { key: true, unit: key })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 1)

  upstreams[0].connected = true
  upstreams[0].frameCount = 1
  // 模拟刚刚发过 PLI，命中常规 1s 节流；active 切换必须强制发出不受节流影响
  const entry = hub.entries.get('serial-1')
  entry.pliAt = Date.now()
  const pliBefore = upstreams[0].keyframeRequests
  const b = makeConn()
  hub.subscribe('serial-1', b, { visible: true, focused: true, since: 200, interactAt: 1 })
  assert.equal(b.mrcRole, 'active', '更高优先级 focused 窗口抢占')
  assert.equal(upstreams[0].keyframeRequests, pliBefore + 1, 'active 切换强制 PLI 不受 1s 节流')

  const delta = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a])
  upstreams[0].frameCount = 2
  upstreams[0].emit('frame', { key: false, unit: delta })
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 0, '新 active 拿到新 IDR 前不喂 delta')

  const key2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xbb])
  upstreams[0].emit('frame', { key: true, unit: key2 })
  const fresh = b.sent.filter((p) => Buffer.isBuffer(p))
  assert.equal(fresh.length, 1, '新 IDR 过后恢复发帧')
  assert.equal(Buffer.compare(fresh[0], key2), 0)
  await hub.dispose()
})

test('hub: 上游重建清空旧 config/关键帧缓存，新流 delta 不放行、不补旧 key', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  const oldKey = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x01])
  upstreams[0].emit('config', { codec: 'avc1.64001F' })
  upstreams[0].emit('frame', { key: true, unit: oldKey })
  const oldCount = a.sent.filter((p) => Buffer.isBuffer(p)).length
  assert.equal(oldCount, 1)

  // 上游异常关闭 → 自动重试出新上游
  upstreams[0].emit('closed')
  await tick(70)
  assert.equal(upstreams.length, 2, '重试后重建上游')
  const entry = hub.entries.get('serial-1')
  assert.equal(entry.pendingKey, null, '旧关键帧缓存已清空')
  assert.equal(entry.lastConfig, null, '旧 config 缓存已清空')

  const delta = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a])
  upstreams[1].frameCount = 2
  upstreams[1].emit('frame', { key: false, unit: delta })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, oldCount, '新上游关键帧前不发 delta')

  upstreams[1].connected = true
  upstreams[1].frameCount = 2
  const b = makeConn()
  hub.subscribe('serial-1', b, { visible: true, focused: true, since: 200, interactAt: 1 })
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 0, '不补发旧上游关键帧')
  assert.equal(b.sent.map(textOf).some((m) => m && m.type === 'config'), false, '不补旧上游 config')
  const newKey = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x02])
  upstreams[1].emit('frame', { key: true, unit: newKey })
  const bFrames = b.sent.filter((p) => Buffer.isBuffer(p))
  assert.equal(bFrames.length, 1)
  assert.equal(Buffer.compare(bFrames[0], newKey), 0)
  await hub.dispose()
})

test('hub: 所有客户端 visible=false 进入后台宽限（不立即释放），到期才释放；重新订阅可再起', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  hub.updatePresence('serial-1', a, { visible: false })
  await tick(20)
  assert.equal(hub.entries.has('serial-1'), true, '后台宽限内保留 entry')
  assert.equal(upstreams[0].stopped, false, '后台宽限内保留上游')
  assert.equal(a.closed, false)
  await tick(80)
  assert.equal(hub.entries.has('serial-1'), false, '后台宽限到期后才移除 entry')
  assert.equal(upstreams[0].stopped, true, '后台宽限到期后释放上游')
  assert.equal(a.closed, true)

  const b = makeConn()
  hub.subscribe('serial-1', b, { visible: true, focused: true, since: 200, interactAt: 0 })
  await tick()
  assert.equal(upstreams.length, 2, '重新可见订阅可再起上游')
  await hub.dispose()
})

test('hub: 全部窗口隐藏 → 保留 active/上游/画布，不降 standby；切回可见不重建、不重发 config', async () => {
  const { hub, upstreams } = makeHub({ graceMs: 5000, bgGraceMs: 5000 })
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xaa])
  upstreams[0].emit('config', { codec: 'avc1.64001F' })
  upstreams[0].emit('frame', { key: true, unit: key })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 1)
  const configsBefore = a.sent.map(textOf).filter((m) => m && m.type === 'config').length

  hub.updatePresence('serial-1', a, { visible: false })
  await tick(10)
  assert.equal(hub.entries.get('serial-1').activeConn, a, '全部隐藏后 active 仍是原连接')
  const statesAfterHidden = a.sent.map(textOf).filter((m) => m && m.type === 'state').map((m) => m.state)
  assert.equal(statesAfterHidden.includes('standby'), false, '全部隐藏不再下发 standby（客户端不拆画布/不重建解码器）')
  assert.equal(upstreams[0].stopped, false, '后台宽限内保留上游')

  // 隐藏期间仍是 active，继续收帧（页面只是隐藏，解码器/画布还在）
  const delta = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9b])
  upstreams[0].emit('frame', { key: false, unit: delta })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 2, '隐藏窗口宽限内继续收帧')

  // 切回页签：不重建上游、不重发 config（画布与解码器原样保留）
  hub.updatePresence('serial-1', a, { visible: true, focused: true })
  await tick(10)
  assert.equal(upstreams.length, 1, '切回不重建上游')
  assert.equal(a.sent.map(textOf).filter((m) => m && m.type === 'config').length, configsBefore, '切回不重发 config')
  assert.equal(a.mrcRole, 'active')
  await hub.dispose()
})

test('hub: 全部隐藏时租约保留并续租给 active；新可见窗口出现仍可接管（不重建上游）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 400 })
  try {
    const { hub, upstreams } = makeHub({ lease, graceMs: 5000, bgGraceMs: 5000, leaseCheckMs: 30 })
    const a = makeConn()
    hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 100, clientId: 'a', participant: 'DSH:1' })
    await tick()
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')

    hub.updatePresence('serial-1', a, { visible: false })
    await tick(10)
    assert.equal(lease.read('serial-1')?.owner.id, 'DSH:1:a', '全部隐藏不立即释放租约')
    await tick(500)
    assert.equal(lease.read('serial-1')?.owner.id, 'DSH:1:a', '后台宽限内隐藏的 active 仍续租（租约不因 TTL 过期被别人抢）')
    assert.equal(upstreams[0].stopped, false)
    assert.equal(upstreams.length, 1)

    // 新的可见窗口出现：owner 已隐藏 → 让出租约给新可见者，上游不重建
    const b = makeConn()
    hub.subscribe('serial-1', b, { visible: true, focused: true, since: 200, interactAt: 200, clientId: 'b', participant: 'DSH:1' })
    await tick(20)
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:b')
    assert.equal(a.mrcRole, 'standby')
    assert.equal(b.mrcRole, 'active')
    assert.equal(upstreams.length, 1, '隐藏→可见交接不重建上游')
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 一个可见 standby + 一个 presence visible=false 时，hidden 客户端不收帧且不改 active', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  const b = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  hub.subscribe('serial-1', b, { visible: true, focused: false, since: 200, interactAt: 0 })
  await tick()
  assert.equal(a.mrcRole, 'active')
  assert.equal(b.mrcRole, 'standby')
  hub.updatePresence('serial-1', b, { visible: false })
  assert.equal(hub.entries.get('serial-1').activeConn, a, 'hidden 客户端不改 active')
  assert.equal(hub.entries.has('serial-1'), true, '仍有可见 active 时不释放')
  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0xee])
  upstreams[0].emit('frame', { key: true, unit: key })
  assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 1)
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 0)
  await hub.dispose()
})

test('hub: close 无 reason 但 presence.visible=false 按 hidden 进入后台宽限', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  a.presence.visible = false
  hub.unsubscribe('serial-1', a, '')
  await tick(20)
  assert.equal(hub.entries.has('serial-1'), true, '后台宽限内保留')
  assert.equal(upstreams[0].stopped, false)
  await tick(80)
  assert.equal(hub.entries.has('serial-1'), false)
  assert.equal(upstreams[0].stopped, true)
  await hub.dispose()
})

test('hub: 最后一个窗口走后进入宽限期，宽限期结束才释放上游', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  hub.unsubscribe('serial-1', a)
  assert.equal(a.closed, false)
  assert.equal(upstreams[0].stopped, false, '宽限期内不释放')
  await tick(80)
  assert.equal(upstreams[0].stopped, true)
  await hub.dispose()
})

test('hub: 宽限期内窗口回来直接复用上游，不触发新上游', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  const b = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  hub.unsubscribe('serial-1', a)
  hub.subscribe('serial-1', b)
  await tick(80)
  assert.equal(upstreams.length, 1)
  assert.equal(upstreams[0].stopped, false)
  await hub.dispose()
})

test('hub: 上游异常关闭后在宽限期内自动重试', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  upstreams[0].emit('closed')
  await tick(80)
  assert.equal(upstreams.length, 2, '自动重建上游')
  await hub.dispose()
})

test('hub: stop 立即释放并关闭所有窗口', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  const b = makeConn()
  hub.subscribe('serial-1', a)
  hub.subscribe('serial-1', b)
  await tick()
  await hub.stop('serial-1')
  assert.equal(upstreams[0].stopped, true)
  assert.equal(a.closed, true)
  assert.equal(b.closed, true)
  await hub.dispose()
})

test('hub: 窗口隐藏关闭（reason=hidden）进后台宽限，到期才释放上游（不等同于普通 90s 宽限）', async () => {
  const { hub, upstreams } = makeHub({ graceMs: 500 })
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  hub.unsubscribe('serial-1', a, 'hidden')
  await tick(20)
  assert.equal(upstreams[0].stopped, false, '隐藏后后台宽限内保留上游')
  assert.equal(hub.entries.has('serial-1'), true)
  await tick(80)
  assert.equal(upstreams[0].stopped, true, '后台宽限（bgGraceMs=40）到期后释放上游')
  assert.equal(hub.entries.has('serial-1'), false, '到期后 entry 移除')
  await hub.dispose()
})

test('hub: requestKeyframe(serial) 让面板显式请求新 IDR', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  hub.requestKeyframe('serial-1')
  assert.equal(upstreams[0].keyframeRequests, 1)
  hub.requestKeyframe('unknown-serial') // 未知 serial 静默忽略
  await hub.dispose()
})

test('hub: 已有上游时不重复起第二条（防两个 viewer 在设备上互抢）', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  assert.equal(upstreams.length, 1)
  await tick()
  const b = makeConn()
  hub.subscribe('serial-1', b)
  assert.equal(upstreams.length, 1)
})

test('hub: 旧上游迟到的 closed 不清当前上游、不触发重复重试', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  const first = upstreams[0]

  // 当前上游断开 → 进入重试；重试后出现第二个上游
  first.emit('closed')
  await tick(60)
  assert.equal(upstreams.length, 2)
  const second = upstreams[1]

  // 旧上游再迟到一次 closed：不能清掉 second，也不能再起第三条
  first.emit('closed')
  await tick(60)
  assert.equal(upstreams.length, 2)
  assert.equal(hub.entries.get('serial-1').upstream, second)
  assert.equal(first.stopped, true)
})

test('hub: stop 关闭整个上游', async () => {
  const { hub, upstreams } = makeHub()
  hub.subscribe('serial-1', makeConn())
  await tick()
  await hub.stop('serial-1')
  assert.equal(upstreams[0].stopped, true)
})

test('hub: connected 后武装周期 PLI 保活', async () => {
  const { hub, upstreams } = makeHub({ keepaliveMs: 60 })
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  upstreams[0].state = 'connected'
  upstreams[0].emit('state', 'connected')
  const entry = hub.entries.get('serial-1')
  assert.ok(entry.keepaliveTimer, 'connected 后应有 keepalive 定时器')
  await tick(70)
  assert.ok(upstreams[0].keyframeRequests >= 1, '保活定时器会请求新 IDR')
  await hub.dispose()
  assert.equal(hub.entries.has('serial-1'), false)
})

test('hub: 上游 connected 时回调 onConnected（宿主据此立刻踢 adb 重连）', async () => {
  const connected = []
  const { hub, upstreams } = makeHub({ onConnected: (serial) => connected.push(serial) })
  hub.subscribe('serial-1', makeConn())
  await tick()
  upstreams[0].emit('state', 'connected')
  assert.deepEqual(connected, ['serial-1'])
  await hub.dispose()
})

test('hub: 上游异常关闭后指数退避重试（retryCount 递增）', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  upstreams[0].emit('closed')
  assert.equal(hub.entries.get('serial-1').retryCount, 1)
  await tick(80)
  assert.equal(upstreams.length, 2)
  upstreams[1].emit('closed')
  assert.equal(hub.entries.get('serial-1').retryCount, 2)
  await hub.dispose()
})

test('hub: 抢占式租约：focused 页面即抢占，失焦保留，新 focused/interactAt 覆盖', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  try {
    const { hub, upstreams } = makeHub({
      lease,
      leaseCheckMs: 60_000,
      participant: { id: 'DSH:1', app: 'DSH', pid: 1 },
    })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      app: 'DSH',
      participant: 'DSH:1',
    })
    assert.equal(upstreams.length, 1)
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')
    upstreams[0].emit('config', { codec: 'avc1.64001F' })
    const key1 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x01])
    upstreams[0].emit('frame', { key: true, unit: key1 })
    assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 1)

    // A 失焦但没被抢占：租约保留、连接不断、继续收帧
    hub.updatePresence('serial-1', a, { visible: true, focused: false })
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')
    assert.equal(a.closed, false)
    assert.equal(a.mrcRole, 'active')
    const key2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x02])
    upstreams[0].emit('frame', { key: true, unit: key2 })
    assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 2)

    // B 获得焦点（OpenCode 宿主）→ 直接覆盖租约抢占；A 保持 WS standby
    upstreams[0].connected = true
    upstreams[0].frameCount = 1
    const b = makeConn()
    hub.subscribe('serial-1', b, {
      visible: true,
      focused: true,
      since: 200,
      interactAt: 200,
      clientId: 'b',
      app: 'OpenCode',
      participant: 'OpenCode:2',
    })
    assert.equal(upstreams.length, 1, '抢占不重建上游')
    assert.equal(lease.read('serial-1').owner.id, 'OpenCode:2:b')
    assert.equal(a.mrcRole, 'standby')
    assert.equal(a.closed, false, '被抢占窗口不断开')
    assert.equal(b.mrcRole, 'active')
    const delta = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a])
    upstreams[0].emit('frame', { key: false, unit: delta })
    assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 0, '新 owner 等本代 IDR')
    const key3 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x03])
    upstreams[0].emit('frame', { key: true, unit: key3 })
    assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 1)
    assert.equal(a.sent.filter((p) => Buffer.isBuffer(p)).length, 2, 'standby 不再收帧')

    // A 重新获得焦点且交互更新 → 反抢回来
    hub.updatePresence('serial-1', a, { visible: true, focused: true, interactAt: 300 })
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')
    assert.equal(a.mrcRole, 'active')
    assert.equal(b.mrcRole, 'standby')
    assert.equal(b.closed, false)
    assert.equal(upstreams.length, 1)
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 租约 owner 隐藏/断开后下一可见客户端接手，上游不重建；全走后释放租约', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  try {
    const { hub, upstreams } = makeHub({ lease, graceMs: 40, leaseCheckMs: 60_000 })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      participant: 'DSH:1',
    })
    await tick()
    const b = makeConn()
    hub.subscribe('serial-1', b, {
      visible: true,
      focused: false,
      since: 200,
      interactAt: 0,
      clientId: 'b',
      participant: 'DSH:1',
    })
    assert.equal(upstreams.length, 1)
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a', '无焦点新客户端不抢租约')
    assert.equal(b.mrcRole, 'standby')

    // owner 隐藏 → 释放租约，b 立即接手（上游不重建）
    hub.updatePresence('serial-1', a, { visible: false })
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:b')
    assert.equal(upstreams.length, 1)
    assert.equal(b.mrcRole, 'active')
    assert.equal(a.closed, false)
    // 隐藏页面正常会关闭 WS；清理后只剩 b
    hub.unsubscribe('serial-1', a, 'hidden')

    hub.unsubscribe('serial-1', b, 'released')
    assert.equal(lease.read('serial-1'), null, '所有客户端离开释放租约')
    await tick(80)
    assert.equal(hub.entries.has('serial-1'), false)
    assert.equal(upstreams[0].stopped, true)
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 全部窗口隐藏保留租约期间外部 claim → 立即让出（停上游 + 下发 standby）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-hidden-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  try {
    const { hub, upstreams } = makeHub({ lease, graceMs: 4000, leaseCheckMs: 25 })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      app: 'DSH',
      participant: 'DSH:1',
    })
    await tick()
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')
    assert.equal(upstreams.length, 1)
    assert.equal(a.mrcRole, 'active')
    // 全部窗口隐藏：保留 active / 租约 / 上游（后台宽限）
    hub.updatePresence('serial-1', a, { visible: false })
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a', '隐藏期间保留租约')
    assert.equal(upstreams[0].stopped, false, '隐藏期间保留上游')
    assert.equal(a.mrcRole, 'active', '隐藏期间不降级 standby')
    // 外部宿主 claim → 立即让出：停上游、窗口降 standby、连接保留
    lease.claim('serial-1', { id: 'OpenCode:9:b', app: 'OpenCode', pid: 9, clientId: 'b' })
    await tick(80)
    assert.equal(upstreams[0].stopped, true, '外部 claim 后立即停上游')
    assert.equal(a.mrcRole, 'standby', '外部 claim 后本地窗口降为 standby')
    assert.equal(a.closed, false, '窗口连接保留')
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 外部租约占用时本地让出上游并保持 standby，租约释放后自动接手', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  try {
    lease.claim('serial-1', { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    const { hub, upstreams } = makeHub({ lease, leaseCheckMs: 25 })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: false,
      since: 100,
      interactAt: 0,
      clientId: 'a',
      app: 'DSH',
      participant: 'DSH:1',
    })
    assert.equal(upstreams.length, 0, '外部租约占用时本地不得起第二条上游')
    assert.equal(a.mrcRole, 'standby')
    assert.equal(lease.read('serial-1').owner.id, 'OpenCode:2:b')

    // 外部释放 → 本地按 since 接手并 claim
    lease.release('serial-1', 'OpenCode:2:b')
    await tick(80)
    assert.equal(upstreams.length, 1)
    assert.equal(a.mrcRole, 'active')
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')

    // 外部 focused 再次抢走租约 → 本地停上游、窗口保持连接 standby、不再重试
    lease.claim('serial-1', { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    await tick(80)
    assert.equal(upstreams[0].stopped, true)
    assert.equal(a.mrcRole, 'standby')
    assert.equal(a.closed, false)
    assert.equal(upstreams.length, 1, '让出期间不重建上游')
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: starting 期间被外部租约抢占后再释放，能补起新上游且无僵尸状态', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  const upstreams = []
  class DeferredUpstream extends EventEmitter {
    constructor() {
      super()
      this.stopped = false
      this.connected = false
      this.frameCount = 0
      this.keyframeRequests = 0
    }
    async requestKeyframe() {
      return true
    }
    async start() {
      return new Promise((resolve) => {
        this.resolveStart = resolve
      })
    }
    async stop() {
      this.stopped = true
    }
  }
  try {
    const { hub } = makeHub({
      lease,
      leaseCheckMs: 25,
      createUpstream: () => {
        const upstream = new DeferredUpstream()
        upstreams.push(upstream)
        return upstream
      },
    })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      app: 'DSH',
      participant: 'DSH:1',
    })
    const entry = hub.entries.get('serial-1')
    assert.equal(upstreams.length, 1)
    assert.equal(entry.starting, true, 'upstream.start 仍悬挂')
    assert.equal(entry.upstream, upstreams[0])

    // 启动悬挂期间外部宿主抢到租约：本地让出并作废在途 start
    lease.claim('serial-1', { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    await tick(100)
    assert.equal(upstreams[0].stopped, true)
    assert.equal(entry.starting, false, '在途 start 已作废，不阻塞后续启动')
    assert.equal(entry.activeConn, null)
    assert.equal(a.mrcRole, 'standby')
    assert.equal(a.closed, false)

    // 外部释放租约：即使旧 upstream.start 仍悬挂，也能立刻起新上游
    lease.release('serial-1', 'OpenCode:2:b')
    await tick(120)
    assert.equal(upstreams.length, 2, '应补起新的上游')
    assert.equal(entry.activeConn, a)
    assert.equal(a.mrcRole, 'active')
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:a')
    assert.equal(entry.upstream, upstreams[1])

    // 旧 start 晚到 resolve 不得覆盖/再起第三条上游
    upstreams[0].resolveStart()
    await tick(40)
    assert.equal(upstreams.length, 2)
    assert.equal(entry.upstream, upstreams[1])
    assert.equal(entry.activeConn, a)
    upstreams[1].resolveStart?.()
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 零客户端宽限期保留上游时，外部租约抢占立即释放避免双 viewer', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  try {
    const { hub, upstreams } = makeHub({ lease, graceMs: 400, leaseCheckMs: 25 })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      participant: 'DSH:1',
    })
    await tick()
    hub.unsubscribe('serial-1', a, 'released')
    assert.equal(lease.read('serial-1'), null, '正常离开释放租约')
    assert.equal(hub.entries.has('serial-1'), true, '宽限期内保留 entry/上游')
    assert.equal(upstreams[0].stopped, false)

    lease.claim('serial-1', { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    await tick(100)
    assert.equal(hub.entries.has('serial-1'), false, '外部抢占后立即移除宽限期 entry')
    assert.equal(upstreams[0].stopped, true)
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 租约心跳续租不过期；外部租约过期后本地自动接手', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 120 })
  try {
    const { hub, upstreams } = makeHub({ lease, leaseCheckMs: 25 })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      participant: 'DSH:1',
    })
    await tick(260)
    assert.equal(lease.read('serial-1')?.owner.id, 'DSH:1:a', '心跳续租后本地租约仍有效')
    assert.equal(upstreams.length, 1)

    // 外部宿主抢走且停止续租：本地先让出，TTL 过期后自动接手
    lease.claim('serial-1', { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    await tick(75)
    assert.equal(a.mrcRole, 'standby')
    assert.equal(upstreams[0].stopped, true)
    await tick(180)
    assert.equal(a.mrcRole, 'active')
    assert.equal(lease.read('serial-1')?.owner.id, 'DSH:1:a')
    assert.equal(upstreams.length, 2, '过期接手后重起本地上游')
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 宽限期 lease-lost 后同 serial 重新订阅，旧 grace timer 不得误删新 entry/上游', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-hub-lease-'))
  const lease = new DeviceLease({ dir, ttlMs: 5000 })
  try {
    const { hub, upstreams } = makeHub({ lease, graceMs: 120, leaseCheckMs: 20 })
    const a = makeConn()
    hub.subscribe('serial-1', a, {
      visible: true,
      focused: true,
      since: 100,
      interactAt: 100,
      clientId: 'a',
      participant: 'DSH:1',
    })
    await tick()
    // 正常离开进入宽限期（旧 releaseTimer 120ms）
    hub.unsubscribe('serial-1', a, 'released')
    assert.equal(hub.entries.has('serial-1'), true)

    // 宽限期内外部租约抢占 → lease-lost 释放旧 entry/上游并清旧 timer
    lease.claim('serial-1', { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    await tick(60)
    assert.equal(hub.entries.has('serial-1'), false)
    assert.equal(upstreams[0].stopped, true)

    // 新客户端重新订阅：创建 E2 + 新上游，focused 抢占租约
    const c = makeConn()
    hub.subscribe('serial-1', c, {
      visible: true,
      focused: true,
      since: 200,
      interactAt: 200,
      clientId: 'c',
      participant: 'DSH:1',
    })
    const entry2 = hub.entries.get('serial-1')
    assert.ok(entry2)
    assert.equal(upstreams.length, 2)
    assert.equal(entry2.activeConn, c)
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:c')

    // 等待超过旧 E1 的 graceMs：旧 timer 已被清，新 entry/上游/租约必须存活
    await tick(180)
    assert.equal(hub.entries.get('serial-1'), entry2, '新 entry 未被旧 timer 删除')
    assert.equal(upstreams[1].stopped, false, '新上游存活')
    assert.equal(entry2.activeConn, c)
    assert.equal(lease.read('serial-1').owner.id, 'DSH:1:c')
    await hub.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hub: 后台宽限期内重新订阅复用原上游（不重建）；bgGraceMs=0 立即释放', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  hub.unsubscribe('serial-1', a, 'hidden')
  await tick(20)
  assert.equal(hub.entries.has('serial-1'), true)
  assert.equal(upstreams[0].stopped, false)
  const b = makeConn()
  hub.subscribe('serial-1', b, { visible: true, focused: true, since: 200, interactAt: 0 })
  await tick()
  assert.equal(upstreams.length, 1, '后台宽限期内回来复用原上游，不重建')
  assert.equal(b.mrcRole, 'active')
  const key = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x01])
  upstreams[0].emit('frame', { key: true, unit: key })
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 1, '宽限期内回来的客户端能收到关键帧')
  await hub.dispose()

  const { hub: hub2, upstreams: ups2 } = makeHub({ bgGraceMs: 0 })
  const c = makeConn()
  hub2.subscribe('serial-1', c, { visible: true, focused: true, since: 100, interactAt: 0 })
  await tick()
  hub2.unsubscribe('serial-1', c, 'hidden')
  await tick(20)
  assert.equal(ups2[0].stopped, true, 'bgGraceMs=0 时隐藏立即释放（兼容旧行为）')
  assert.equal(hub2.entries.has('serial-1'), false)
  await hub2.dispose()
})

test('hub: 后台宽限默认 5 分钟，可用 bgGraceMs / env 覆盖（非法值回退默认）', () => {
  const prev = process.env.ROKID_REMOTE_MRC_BG_GRACE_MS
  try {
    delete process.env.ROKID_REMOTE_MRC_BG_GRACE_MS
    assert.equal(new MrcHub({ log: () => {} }).bgGraceMs, 300_000)
    assert.equal(new MrcHub({ log: () => {}, bgGraceMs: 0 }).bgGraceMs, 0)
    assert.equal(new MrcHub({ log: () => {}, bgGraceMs: 1234 }).bgGraceMs, 1234)
    process.env.ROKID_REMOTE_MRC_BG_GRACE_MS = '4321'
    assert.equal(new MrcHub({ log: () => {} }).bgGraceMs, 4321)
    process.env.ROKID_REMOTE_MRC_BG_GRACE_MS = '-5'
    assert.equal(new MrcHub({ log: () => {} }).bgGraceMs, 300_000)
    process.env.ROKID_REMOTE_MRC_BG_GRACE_MS = 'abc'
    assert.equal(new MrcHub({ log: () => {} }).bgGraceMs, 300_000)
  } finally {
    if (prev === undefined) delete process.env.ROKID_REMOTE_MRC_BG_GRACE_MS
    else process.env.ROKID_REMOTE_MRC_BG_GRACE_MS = prev
  }
})
