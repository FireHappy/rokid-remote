// Rokid Remote —— ScrcpyHub 客户端接入测试
//
// 关键回归：scrcpy 只在一路流开头下发 SPS/PPS + IDR。页面刷新/晚加入的客户端如果接在
// 运行中的流上，只能收到 P 帧，解码器永远等不到关键帧 → 黑屏。hub 必须给新客户端补发
// 缓存的关键帧，同时不能重开流（重开会把其它客户端一起踢断，表现为「流断开，重连中」）。

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ScrcpyHub } from '../src/scrcpy/hub.js'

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
    assert.equal(second.frames[0][0], 1, '新客户端收到的首个二进制帧必须是关键帧')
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
