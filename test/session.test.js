// Rokid Remote —— ScrcpySession 会话链路集成测试（假 adb + 假 scrcpy server）
//
// 没有真机时，这条用例负责回答"握手/两路 socket/帧解析/控制注入到底通不通"：
//   adb push → adb forward → adb shell → 视频 socket 握手 → 控制 socket → 触摸包字节。

import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { ScrcpySession } from '../src/scrcpy/session.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const fakeAdbScript = path.join(here, 'fixtures', 'fake-adb.mjs')
const fakeServerScript = path.join(here, 'fixtures', 'fake-server.mjs')
const serverJar = path.join(repoRoot, 'vendor', 'scrcpy-server')

function waitFor(condition, timeoutMs = 5000, label = '') {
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

test('ScrcpySession：握手 → 帧下发 → 控制注入', async () => {
  assert.ok(existsSync(serverJar), 'vendor/scrcpy-server 应该随仓库提供')

  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-scrcpy-'))
  const stateFile = path.join(dir, 'state.json')
  const controlFile = path.join(dir, 'control.log')
  const argvFile = path.join(dir, 'argv.jsonl')
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)

  const env = {
    FAKE_ADB_STATE: stateFile,
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONTROL: controlFile,
    FAKE_ADB_ARGV: argvFile,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value

  const logs = []
  const session = new ScrcpySession({
    serial: 'fake-serial',
    adbBin: fakeAdb,
    serverJar,
    displayId: 2,
    log: (line) => logs.push(line),
  })
  const frames = []
  session.on('frame', (frame) => frames.push(frame))
  const configPromise = new Promise((resolve) => session.once('config', resolve))

  try {
    await session.start()
    const config = await configPromise
    assert.equal(config.codec, 'h264')
    assert.equal(config.width, 1280)
    assert.equal(config.height, 720)
    assert.equal(config.deviceName, 'fake-device')
    assert.equal(session.state.running, true)
    assert.equal(session.state.displayId, 2, 'displayId 应进入会话状态')

    // scid 必须是 int31：scrcpy server 用 Integer.parseInt(scid, 16) 解析，
    // 8 位 hex 高位为 1 会直接抛 NumberFormatException（启动即断流）。
    assert.match(session.scid, /^[0-9a-f]{8}$/)
    assert.ok(parseInt(session.scid, 16) <= 0x7fffffff, 'scid 必须落在 int31 范围内')

    // scrcpy server 参数里出现 display_id（多屏 / 3D 屏选择）
    const shellArgs = readFileSync(argvFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .find((line) => line.some((item) => String(item).includes('app_process')))
    assert.ok(shellArgs, '应记录到起 server 的 adb shell 参数')
    assert.equal(shellArgs.some((item) => String(item).includes('display_id=2')), true)
    // 周期关键帧：默认 10s 才一个 IDR，客户端丢了帧要冻十几秒；i-frame-interval=1 实测约 2s 一个
    assert.equal(
      shellArgs.some((item) => String(item).includes('video_codec_options=i-frame-interval=1')),
      true,
      '起 server 应带 i-frame-interval',
    )

    // 帧自带 meta 头：server 不再需要等下一帧首 NAL 才能收口，省一个编码帧的延迟
    assert.equal(
      shellArgs.some((item) => String(item).includes('send_frame_meta=true')),
      true,
      '起 server 应带 send_frame_meta=true',
    )

    await waitFor(() => frames.length >= 2 && frames.some((frame) => frame.key), 5000, 'frames')
    assert.equal(frames.length >= 2, true)
    assert.equal(frames.some((frame) => frame.key), true, '应解析出 IDR 关键帧')
    assert.ok(session.sps && session.pps, '应收集 SPS/PPS 供晚加入客户端补发')

    // 触摸注入：down → move → up
    session.down({ x: 0.5, y: 0.5 })
    session.move({ x: 0.6, y: 0.4 })
    session.up({ x: 0.6, y: 0.4 })

    // 控制包可能被合并在一次 data 事件里，所以按 32 字节（64 hex）切分
    const controlHex = () => (existsSync(controlFile) ? readFileSync(controlFile, 'utf8').replace(/\s+/g, '') : '')
    await waitFor(() => controlHex().length >= 64 * 3, 5000, 'control')

    const hex = controlHex()
    const packets = []
    for (let i = 0; i + 64 <= hex.length; i += 64) packets.push(Buffer.from(hex.slice(i, i + 64), 'hex'))
    assert.equal(packets.length >= 3, true)
    assert.equal(packets[0].length, 32, 'INJECT_TOUCH_EVENT 固定 32 字节')
    assert.equal(packets[0].readUInt8(0), 2, '消息类型 = INJECT_TOUCH_EVENT')
    assert.equal(packets[0].readUInt8(1), 0, 'down')
    assert.equal(packets[1].readUInt8(1), 2, 'move')
    assert.equal(packets[2].readUInt8(1), 1, 'up')
    // 0.5 * 1280 = 640，0.5 * 720 = 360
    assert.equal(packets[0].readInt32BE(10), 640)
    assert.equal(packets[0].readInt32BE(14), 360)
    assert.equal(packets[0].readUInt16BE(18), 1280)
    assert.equal(packets[0].readUInt16BE(20), 720)
  } finally {
    await session.stop().catch(() => {})
    for (const key of Object.keys(env)) delete process.env[key]
  }

  assert.equal(session.state.running, false)

  // 会话结束要清掉设备端 jar（cleanup=false 时 server 自己不删，否则 /data/local/tmp 越堆越多）
  const allArgs = readFileSync(argvFile, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.ok(
    allArgs.some(
      (args) =>
        args.includes('shell') &&
        args.includes('rm') &&
        args.some((item) => String(item).includes('/data/local/tmp/scrcpy-server-')),
    ),
    '停会话应删除设备端 scrcpy jar',
  )
  // jar 用固定文件名（不再按 scid 命名），否则每次会话一个文件，崩溃/被 kill 就会漏一个，
  // /data/local/tmp 能堆到几千个（实测 2312 个）。
  assert.ok(
    allArgs.some(
      (args) =>
        args.includes('push') &&
        args.some((item) => /\/data\/local\/tmp\/scrcpy-server-5\.0\.1(?:\.tmp-[0-9a-f]+)?$/.test(String(item))),
    ),
    '推 jar 应用固定文件名 scrcpy-server-5.0.1（先写临时文件）',
  )
  assert.ok(
    allArgs.some(
      (args) => args.includes('shell') && args.includes('mv') && args.includes('-f'),
    ),
    '推完 jar 应原子 mv 到最终文件名，避免截断正在使用的 jar',
  )
  // 启动前应清掉设备上残留的 scrcpy server（宿主崩溃留下的 app_process 会白烧 CPU）
  assert.ok(
    allArgs.some(
      (args) =>
        args.includes('shell') &&
        args.some((item) => String(item).includes('ps -A') && String(item).includes('com.genymobile.scrcpy.Server')),
    ),
    '启动前应清理残留 scrcpy server',
  )
  // 清理必须真的拿到 PID 列（ps -A -o PID,ARGS 的第 1 列），否则 kill 静默失效
  assert.ok(
    allArgs.some(
      (args) =>
        args.includes('shell') && args.some((item) => String(item).trim().startsWith('kill -9 4321')),
    ),
    '清理残留 server 时 kill 应使用 ps 输出的 PID 列',
  )
})

test('意外结束会释放直连监听端口（回归：重连换端口后旧端口泄漏）', async () => {
  const net = await import('node:net')
  const session = new ScrcpySession({
    serial: '127.0.0.1:5555',
    adbBin: '/usr/bin/true',
    serverJar,
    transport: 'direct',
    tcpHost: '127.0.0.1',
    log: () => {},
  })
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  session._directServer = server
  session.port = server.address().port
  const port = session.port
  await session._releaseTransport()
  assert.equal(session._directServer, null, '监听句柄应被清空')
  // 端口必须能立即重新绑定，否则说明旧监听仍在 LISTEN
  await new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', () => probe.close(resolve))
  })
})
