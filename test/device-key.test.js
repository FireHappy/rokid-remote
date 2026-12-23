// Rokid Remote —— 设备流规范 key（IP/SN）与 ScrcpyHub 聚合测试
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deviceStreamKey } from '../src/device.js'
import { ScrcpyHub } from '../src/scrcpy/hub.js'

test('deviceStreamKey：网络设备按 IP，USB/本地按 SN，幂等', () => {
  assert.equal(deviceStreamKey('192.168.3.102:5555'), 'ip:192.168.3.102')
  assert.equal(deviceStreamKey('192.168.3.102:6666'), 'ip:192.168.3.102')
  assert.equal(deviceStreamKey('ip:192.168.3.102'), 'ip:192.168.3.102')
  assert.equal(deviceStreamKey('IP:10.0.0.2'), 'ip:10.0.0.2')
  assert.equal(deviceStreamKey('2604092650030121'), 'sn:2604092650030121')
  assert.equal(deviceStreamKey('sn:2604092650030121'), 'sn:2604092650030121')
  assert.equal(deviceStreamKey(''), '')
  // 边界：空规范前缀/内部空格/规范前缀再带端口
  assert.equal(deviceStreamKey('   '), '')
  assert.equal(deviceStreamKey('ip:'), '')
  assert.equal(deviceStreamKey('sn:   '), '')
  assert.equal(deviceStreamKey('ip: 10.0.0.2'), 'ip:10.0.0.2')
  assert.equal(deviceStreamKey('ip:10.0.0.2:5555'), 'ip:10.0.0.2')
  assert.equal(deviceStreamKey('sn: abc '), 'sn:abc')
})

test('ScrcpyHub：keyFor 把同一设备的不同 serial 写法合并到同一会话 entry', () => {
  const hub = new ScrcpyHub({ keyFor: (serial) => deviceStreamKey(serial), log: () => {} })
  try {
    const a = hub._entry('192.168.3.102:5555')
    const b = hub._entry('192.168.3.102:6666')
    assert.equal(a, b, '同一 IP 的不同端口应共享同一 entry')
    assert.equal(hub.entries.size, 1)
    assert.equal(a.serial, '192.168.3.102:5555', '会话仍用首次的实际 adb serial')
    const c = hub._entry('2604092650030121')
    assert.equal(hub.entries.size, 2, '不同设备/SN 各自独立')
    assert.equal(c.key, 'sn:2604092650030121')
    assert.equal(hub._entry('sn:2604092650030121'), c, '规范 key 幂等')
  } finally {
    hub.dispose().catch(() => {})
  }
})

test('ScrcpyHub：resolveDisplayId 透传 sessionKey（会话级 Display 配置）', async () => {
  const calls = []
  const hub = new ScrcpyHub({
    log: () => {},
    resolveDisplayId: async (serial, sessionKey) => {
      calls.push([serial, sessionKey])
      return 2
    },
  })
  try {
    const out = await hub._resolveDisplay('192.168.3.102:5555', 'sess-A')
    assert.equal(out, 2)
    assert.deepEqual(calls, [['192.168.3.102:5555', 'sess-A']])
  } finally {
    await hub.dispose().catch(() => {})
  }
})
