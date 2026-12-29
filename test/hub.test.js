// Rokid Remote —— ScrcpyHub 客户端接入测试
//
// 关键回归：scrcpy 只在一路流开头下发 SPS/PPS + IDR。页面刷新/晚加入的客户端如果接在
// 运行中的流上，只能收到 P 帧，解码器永远等不到关键帧 → 黑屏。hub 必须给新客户端补发
// 缓存的 SPS/PPS（之后靠周期 IDR 起播），同时不能重开流（重开会把其它客户端一起踢断，
// 表现为「流断开，重连中」）。

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ScrcpyHub } from '../src/scrcpy/hub.js'
import { deviceStreamKey } from '../src/device.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fakeAdbScript = path.join(here, 'fixtures', 'fake-adb.mjs')
const fakeServerScript = path.join(here, 'fixtures', 'fake-server.mjs')
const serverJar = path.resolve(here, '..', 'vendor', 'scrcpy-server')

function waitFor(condition, timeoutMs = 6000, label = '') {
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
        reject(new Error('waitFor 超时: ' + label))
        return
      }
      setTimeout(tick, 20)
    }
    tick()
  })
}

function fakeConn() {
  return {
    closed: false,
    texts: [],
    frames: [],
    text(payload) {
      this.texts.push(String(payload))
    },
    binary(payload) {
      this.frames.push(payload)
    },
    close() {
      this.closed = true
    },
  }
}

test('ScrcpyHub：晚到的客户端补发缓存关键帧，且不踢断已有客户端', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar })
  const first = fakeConn()
  try {
    await hub.addClient('fake-serial', first, { displayId: 2 })
    assert.equal(first.texts.length > 0, true, '首个客户端应先收到 config 文本帧')
    await waitFor(() => first.frames.length >= 2, 6000, '第一个客户端收到帧')

    const second = fakeConn()
    await hub.addClient('fake-serial', second, { displayId: 2 })
    await waitFor(() => second.frames.length >= 1, 6000, '第二个客户端收到帧')

    const configs = second.texts
      .map((line) => JSON.parse(line))
      .filter((msg) => msg.type === 'config')
    assert.ok(configs.length >= 1, '新客户端必须收到 config 文本帧')

    // 真机 scrcpy 只在流开头带一次 SPS/PPS：晚加入的客户端必须先收到参数集，
    // 才能建出 avc1 解码器；之后它自己等下一个 IDR（i-frame-interval=1 → ≤2s）。
    const nalTypes = (buf) => {
      const types = []
      for (let i = 0; i + 4 < buf.length; i += 1) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) types.push(buf[i + 3] & 0x1f)
      }
      return types
    }
    // 直播中的 delta 帧会先到（客户端自己丢弃），但第一个关键帧必须带 SPS/PPS 才能起播
    await waitFor(() => second.frames.some((frame) => frame[0] === 1), 6000, '新客户端收到关键帧')
    const firstKey = second.frames.find((frame) => frame[0] === 1)
    const types = nalTypes(firstKey)
    assert.ok(types.includes(7), '第一个关键帧里必须补上 SPS')
    assert.ok(types.includes(8), '第一个关键帧里必须补上 PPS')
    const firstGotEnd = first.texts
      .map((line) => JSON.parse(line))
      .some((msg) => msg.type === 'end')
    assert.equal(firstGotEnd, false, '接入新客户端不得结束已有客户端的流')
    const firstFramesBefore = first.frames.length
    await waitFor(() => first.frames.length > firstFramesBefore, 6000, '已有客户端继续收帧')
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})


test('ScrcpyHub：Display 动态变化 → 连续两次确认后重开到新屏', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-dyn-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const argvFile = path.join(dir, 'argv.jsonl')
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: argvFile,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  let wanted = 13
  // reconcileMs 调小，避免测试等 3s×2
  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar, reconcileMs: 60, resolveDisplayId: () => wanted })
  const conn = fakeConn()
  const argvText = () => {
    try {
      return readFileSync(argvFile, 'utf8')
    } catch {
      return ''
    }
  }
  try {
    await hub.addClient('fake-serial', conn)
    await waitFor(() => argvText().includes('display_id=13'), 6000, '按解析结果以 display 13 启动')
    assert.equal(hub.entries.get('fake-serial').session.displayId, 13)

    wanted = 19
    await waitFor(() => argvText().includes('display_id=19'), 8000, 'Display 变化后重开到 19')
    assert.equal(hub.entries.get('fake-serial').session.displayId, 19)
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：resolveDisplayId 返回 { displayId, displays } 时不得误判为切屏（回归）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-dyn-obj-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const argvFile = path.join(dir, 'argv.jsonl')
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: argvFile,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  let wanted = { displays: [{ id: 13, width: 3840, height: 1200, type: 'EXTERNAL' }], displayId: 13 }
  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar, reconcileMs: 60, resolveDisplayId: () => wanted })
  const argvText = () => {
    try {
      return readFileSync(argvFile, 'utf8')
    } catch {
      return ''
    }
  }
  try {
    await hub.addClient('fake-serial', fakeConn())
    await waitFor(() => argvText().includes('display_id=13'), 6000, '按对象解析结果的 displayId 13 启动')
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(hub.entries.get('fake-serial').session.displayId, 13)
    const restarts = argvText().split('\n').filter((line) => line.includes('display_id=13')).length
    assert.equal(restarts, 1, '目标 display 未变化时不得重开会话（对象返回值曾被误判为切屏）')

    wanted = { displays: [{ id: 19, width: 3840, height: 1200, type: 'EXTERNAL' }], displayId: 19 }
    await waitFor(() => argvText().includes('display_id=19'), 8000, 'Display 真的变化后重开到 19')
    assert.equal(hub.entries.get('fake-serial').session.displayId, 19)
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：显式 displayId 时也按屏幕尺寸裁剪，并带周期关键帧参数', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-crop-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const argvFile = path.join(dir, 'argv.jsonl')
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: argvFile,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  // 客户端总是显式带 displayId：此时也必须先解析屏幕尺寸，否则 _cropFor 拿不到列表，
  // 3840×1200 眼镜屏会按全宽编码（像素/码率翻倍）。
  const hub = new ScrcpyHub({
    adbBin: fakeAdb,
    serverJar,
    resolveDisplayId: () => ({
      displays: [{ id: 2, width: 3840, height: 1200, type: 'EXTERNAL' }],
      displayId: 2,
    }),
  })
  const conn = fakeConn()
  try {
    await hub.addClient('fake-serial', conn, { displayId: 2 })
    const config = conn.texts.map((line) => JSON.parse(line)).find((msg) => msg.type === 'config')
    assert.ok(config, '应收到 config 文本帧')
    assert.equal(config.cropped, true, '显式 displayId 也必须裁剪（只编码左眼）')

    const argvText = readFileSync(argvFile, 'utf8')
    assert.ok(argvText.includes('display_id=2'), 'displayId 应进入 server 参数')
    assert.ok(argvText.includes('crop=1920:1200:0:0'), '起 server 必须带左眼裁剪参数')
    assert.ok(
      argvText.includes('video_codec_options=i-frame-interval=1'),
      '必须带周期关键帧参数（否则丢帧后永远等不到 IDR）',
    )
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：stop(serial) 给客户端发 end 并关闭连接', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-stop-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar })
  const conn = fakeConn()
  try {
    await hub.addClient('fake-serial', conn, { displayId: 2 })
    await waitFor(() => conn.frames.length >= 1, 6000, '收到帧')
    await hub.stop('fake-serial')
    const ends = conn.texts.map((line) => JSON.parse(line)).filter((msg) => msg.type === 'end')
    assert.ok(ends.length >= 1, '停止时必须通知客户端')
    assert.equal(ends[0].reason, 'stopped')
    assert.equal(conn.closed, true, '停止时必须关闭客户端连接')
  } finally {
    await hub.stop().catch(() => {})
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：reset(serial) 静默重启会话，客户端连接保持不断', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-reset-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar, resolveDisplayId: () => 2 })
  const conn = fakeConn()
  try {
    await hub.addClient('fake-serial', conn, { displayId: 2 })
    await waitFor(() => conn.frames.length >= 1, 6000, '收到帧')
    const entry = hub.entries.get('fake-serial')
    const before = entry.session
    const framesBefore = conn.frames.length
    const ok = await hub.reset('fake-serial')
    assert.equal(ok, true, '有会话有客户端时 reset 应返回 true')
    assert.notEqual(entry.session, before, 'reset 后应换成新会话')
    assert.equal(conn.closed, false, '刷新不能关闭客户端连接')
    const ends = conn.texts.map((line) => JSON.parse(line)).filter((msg) => msg.type === 'end')
    assert.equal(ends.length, 0, '静默重启不应给客户端发 end')
    await waitFor(() => conn.frames.length > framesBefore, 6000, '重置后继续收帧')
    assert.equal(await hub.reset('no-such-serial'), false, '没有会话时 reset 返回 false')
  } finally {
    await hub.stop().catch(() => {})
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：会话意外结束且仍有客户端时按显示屏自动重启', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-restart-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar, resolveDisplayId: () => 2 })
  const conn = fakeConn()
  let sessionRef = null
  try {
    await hub.addClient('fake-serial', conn, { displayId: 2 })
    await waitFor(() => conn.frames.length >= 1, 6000, '收到帧')
    const entry = hub.entries.get('fake-serial')
    sessionRef = entry.session
    const calls = []
    hub.ensure = (serial, overrides) => {
      calls.push([serial, overrides])
      return Promise.resolve(sessionRef)
    }
    sessionRef.emit('end', { reason: 'video-closed' })
    await waitFor(() => calls.length >= 1, 5000, '意外结束后自动重启')
    assert.equal(calls[0][0], 'fake-serial')
    assert.deepEqual(calls[0][1], { displayId: 2 }, '重启时应沿用原来的 displayId')
  } finally {
    if (sessionRef) await sessionRef.stop().catch(() => {})
    await hub.stop().catch(() => {})
    for (const key of Object.keys(env)) delete process.env[key]
  }
})


test('ScrcpyHub：客户端数超过上限时踢掉最早接入的连接', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-cap-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar, maxClients: 2 })
  const first = fakeConn()
  const second = fakeConn()
  const third = fakeConn()
  try {
    await hub.addClient('fake-serial', first, { displayId: 2 })
    await hub.addClient('fake-serial', second, { displayId: 2 })
    await hub.addClient('fake-serial', third, { displayId: 2 })

    const endOfFirst = first.texts.map((line) => JSON.parse(line)).find((msg) => msg.type === 'end')
    assert.ok(endOfFirst, '最早接入的客户端应收到 end 通知')
    assert.equal(endOfFirst.reason, 'evicted')
    assert.equal(first.closed, true, '最早接入的客户端应被关闭')
    assert.equal(second.closed, false, '次新客户端保留')
    assert.equal(third.closed, false, '新客户端保留')
    assert.equal(hub.stateList()[0].clients, 2, '同一设备最多保留 2 个客户端')
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：并发 ensure 只启动一个会话（防互杀 / 截断 jar）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-lock-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const argvFile = path.join(dir, 'argv.jsonl')
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: argvFile,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar, resolveDisplayId: () => 2 })
  try {
    const [a, b] = await Promise.all([
      hub.ensure('fake-serial', { displayId: 2 }),
      hub.ensure('fake-serial', { displayId: 2 }),
    ])
    assert.equal(a, b, '并发 ensure 必须复用同一个会话')
    assert.equal(a.running, true, '会话应已启动')
    const spawns = readFileSync(argvFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .filter((line) => line.includes('CLASSPATH=') && line.includes('app_process')).length
    assert.equal(spawns, 1, '并发 ensure 只允许启动一次 app_process')
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：已有客户端在流中途的关键帧也补 SPS/PPS（解码器重建可恢复）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const hub = new ScrcpyHub({ adbBin: fakeAdb, serverJar })
  const client = fakeConn()
  try {
    await hub.addClient('fake-serial', client, { displayId: 2 })
    // 等流中途的关键帧（fixture 每第 3 帧一个 IDR，且只有首帧带参数集）
    await waitFor(() => client.frames.filter((frame) => frame[0] === 1).length >= 2, 6000, '收到至少两个关键帧')
    const keys = client.frames.filter((frame) => frame[0] === 1)
    const nalTypes = (buf) => {
      const types = []
      for (let i = 0; i + 4 < buf.length; i += 1) {
        if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) types.push(buf[i + 3] & 0x1f)
      }
      return types
    }
    for (const frame of keys) {
      const types = nalTypes(frame)
      assert.ok(types.includes(7), '流中途的关键帧也必须带 SPS')
      assert.ok(types.includes(8), '流中途的关键帧也必须带 PPS')
    }
  } finally {
    await hub.stop()
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub：规范 key 下首个失效别名失败清 entry，后续有效别名接管，别名 stop 可命中', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-hub-alias-'))
  const fakeAdb = path.join(dir, 'adb')
  // 192.0.2.30:5555 模拟过期别名：adb 立即失败；同 key 的其它端口走正常假 adb
  writeFileSync(
    fakeAdb,
    `#!/bin/sh
if [ "$1" = "-s" ] && [ "$2" = "192.0.2.30:5555" ]; then
  echo "error: device offline" >&2
  exit 1
fi
exec "${process.execPath}" "${fakeAdbScript}" "$@"
`,
  )
  chmodSync(fakeAdb, 0o755)
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: path.join(dir, 'control.log'),
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  const hub = new ScrcpyHub({
    adbBin: fakeAdb,
    serverJar,
    keyFor: (serial) => deviceStreamKey(serial),
    reconcileMs: 60_000,
  })
  try {
    const bad = fakeConn()
    await assert.rejects(() => hub.addClient('192.0.2.30:5555', bad), '过期别名应启动失败')
    assert.equal(hub.entries.size, 0, '启动失败且无客户端时清理 entry，避免毒化规范 key')

    const good = fakeConn()
    await hub.addClient('192.0.2.30:6666', good, { displayId: 0 })
    const entry = hub.entries.get('ip:192.0.2.30')
    assert.ok(entry)
    assert.equal(entry.serial, '192.0.2.30:6666', '有效别名更新 entry.serial')
    await waitFor(() => good.frames.length >= 1, 6000, '有效别名收到帧')

    // 用同 key 的另一个别名 stop 应能命中并关闭客户端
    await hub.stop('192.0.2.30:9999')
    assert.equal(hub.entries.has('ip:192.0.2.30'), false)
    assert.equal(good.closed, true)
  } finally {
    await hub.dispose().catch(() => {})
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('ScrcpyHub: 后台宽限默认 5 分钟，可用 bgGraceMs / env 覆盖（非法值回退默认）', () => {
  const prev = process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS
  try {
    delete process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS
    assert.equal(new ScrcpyHub({ log: () => {} }).bgGraceMs, 300_000)
    assert.equal(new ScrcpyHub({ log: () => {}, bgGraceMs: 0 }).bgGraceMs, 0)
    assert.equal(new ScrcpyHub({ log: () => {}, bgGraceMs: 1234 }).bgGraceMs, 1234)
    process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS = '4321'
    assert.equal(new ScrcpyHub({ log: () => {} }).bgGraceMs, 4321)
    process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS = '-5'
    assert.equal(new ScrcpyHub({ log: () => {} }).bgGraceMs, 300_000)
    process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS = 'abc'
    assert.equal(new ScrcpyHub({ log: () => {} }).bgGraceMs, 300_000)
  } finally {
    if (prev === undefined) delete process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS
    else process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS = prev
  }
})
