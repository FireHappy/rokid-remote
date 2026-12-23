import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MrcHub } from '../src/mrc/hub.js'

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

test('hub: 单上游扇出到多个窗口，config 与关键帧缓存补发', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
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

  // 流已在跑后第二个窗口接入 = 热接入：不得补陈旧关键帧，改为请求 PLI 等新 IDR
  upstreams[0].connected = true
  upstreams[0].frameCount = 1
  const b = makeConn()
  hub.subscribe('serial-1', b)
  assert.equal(upstreams.length, 1, '第二个窗口复用同一上游')
  assert.equal(textOf(b.sent[0])?.type, 'config')
  assert.equal(textOf(b.sent[0])?.codec, 'avc1.64001F')
  assert.equal(b.sent.filter((p) => Buffer.isBuffer(p)).length, 0, '热接入不补陈旧关键帧')
  assert.equal(upstreams[0].keyframeRequests, 1, '请求设备出新 IDR（PLI）')
  const key2 = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x99])
  upstreams[0].emit('frame', { key: true, unit: key2 })
  const fresh = b.sent.filter((p) => Buffer.isBuffer(p))
  assert.equal(fresh.length, 1, '新 IDR 到达后下发')
  assert.equal(Buffer.compare(fresh[0], key2), 0)
  await hub.dispose()
})

test('hub: viewerCount 反映当前订阅窗口数（诊断用）', async () => {
  const { hub } = makeHub()
  const a = makeConn()
  const b = makeConn()
  assert.equal(hub.viewerCount('serial-1'), 0)
  hub.subscribe('serial-1', a)
  assert.equal(hub.viewerCount('serial-1'), 1)
  hub.subscribe('serial-1', b)
  assert.equal(hub.viewerCount('serial-1'), 2)
  hub.unsubscribe('serial-1', a)
  assert.equal(hub.viewerCount('serial-1'), 1)
  hub.unsubscribe('serial-1', b, 'hidden')
  assert.equal(hub.viewerCount('serial-1'), 0)
  assert.equal(hub.viewerCount('no-such'), 0)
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

test('hub: 窗口隐藏关闭（reason=hidden）立即释放上游，不等宽限期', async () => {
  const { hub, upstreams } = makeHub()
  const a = makeConn()
  hub.subscribe('serial-1', a)
  await tick()
  hub.unsubscribe('serial-1', a, 'hidden')
  await tick(20)
  assert.equal(upstreams[0].stopped, true, '隐藏时立即停上游')
  assert.equal(hub.entries.has('serial-1'), false, 'entry 立即移除')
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
