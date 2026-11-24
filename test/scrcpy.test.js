// Rokid Remote —— scrcpy 协议层 + 极简 WebSocket 单元测试
//
// 没有设备也能验的部分全在这里：H264 切分/AU 组装、codec 串、触摸消息字节布局、
// WebSocket 握手与帧收发。真机链路（adb push/forward/socket）另见 README 的手测清单。

import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'

import {
  AnnexBSplitter,
  H264AccessUnitParser,
  codecStringFromSps,
  findStartCode,
  nalType,
} from '../src/scrcpy/h264.js'
import { ACTION_DOWN, ACTION_MOVE, ACTION_UP, encodeTouch, toFramePoint } from '../src/scrcpy/control.js'
import { acceptKey, decodeFrames, encodeFrame, upgradeToWebSocket } from '../src/ws.js'
import { freePort } from '../src/scrcpy/session.js'

const START = Buffer.from([0, 0, 1])

function nal(type, payloadLength = 4) {
  const body = Buffer.alloc(payloadLength, 0xaa)
  return Buffer.concat([START, Buffer.from([type]), body])
}

function sps(profile = 0x42, constraints = 0xe0, level = 0x1e) {
  return Buffer.concat([START, Buffer.from([0x67, profile, constraints, level, 0x01])])
}

test('findStartCode 定位起始码', () => {
  const buf = Buffer.concat([Buffer.from([0x11]), START, Buffer.from([0x22])])
  assert.equal(findStartCode(buf), 1)
  assert.equal(findStartCode(Buffer.from([1, 2, 3])), -1)
  assert.equal(nalType(Buffer.concat([START, Buffer.from([0x65])])), 5)
  assert.equal(nalType(Buffer.concat([START, Buffer.from([0x41])])), 1)
})

test('codecStringFromSps 三个字节拼 avc1', () => {
  assert.equal(codecStringFromSps(sps(0x42, 0xe0, 0x1e)), 'avc1.42E01E')
  assert.equal(codecStringFromSps(sps(0x64, 0x00, 0x28)), 'avc1.640028')
  assert.equal(codecStringFromSps(nal(5)), null)
})

test('AnnexBSplitter 跨 chunk 保留半截 NAL', () => {
  const splitter = new AnnexBSplitter()
  const stream = Buffer.concat([nal(7), nal(8), nal(5)])
  const first = splitter.push(stream.subarray(0, 7))
  const second = splitter.push(stream.subarray(7))
  const total = [...first, ...second]
  assert.equal(total.length, 2, '最后一个 NAL 要等下一个起始码才成立')
  assert.equal(nalType(total[0]), 7)
  assert.equal(nalType(total[1]), 8)
  const tail = splitter.flush()
  assert.equal(tail.length, 1)
  assert.equal(nalType(tail[0]), 5)
})

test('H264AccessUnitParser 按 VCL 收口并标记关键帧', () => {
  const parser = new H264AccessUnitParser()
  const stream = Buffer.concat([sps(), nal(8), nal(5), nal(1)])
  const first = parser.push(stream)
  // 末尾 NAL 要等下一个起始码才算完整，所以这里还没收口（代价是一帧延迟，30fps 下 ~33ms）
  assert.equal(first.units.length, 0)
  assert.ok(first.sps && first.sps.length > 0)

  const second = parser.push(nal(1))
  assert.equal(second.units.length, 1, '下一个起始码到达时收口 AU1')
  assert.deepEqual(second.keyFlags, [true], '含 IDR → 关键帧')

  const last = parser.flush()
  // 收尾时把缓冲里那一个 NAL 落成 AU2，连同 flush 前挂着的 AU3
  assert.equal(last.units.length, 2)
  assert.deepEqual(last.keyFlags, [false, false])
})

test('H264AccessUnitParser 逐字节喂入结果一致', () => {
  const stream = Buffer.concat([sps(), nal(8), nal(5), nal(1), nal(1)])
  const oneShot = new H264AccessUnitParser()
  const a = oneShot.push(stream)
  const aTail = oneShot.flush()

  const byByte = new H264AccessUnitParser()
  const units = []
  const keys = []
  for (let i = 0; i < stream.length; i += 1) {
    const out = byByte.push(stream.subarray(i, i + 1))
    units.push(...out.units)
    keys.push(...out.keyFlags)
  }
  const tail = byByte.flush()
  units.push(...tail.units)
  keys.push(...tail.keyFlags)

  assert.equal(units.length, a.units.length + aTail.units.length)
  assert.deepEqual(keys, [...a.keyFlags, ...aTail.keyFlags])
})

test('encodeTouch 字节布局符合 scrcpy 协议', () => {
  const buf = encodeTouch({ action: ACTION_DOWN, x: 320, y: 240, width: 1280, height: 960 })
  assert.equal(buf.length, 32)
  assert.equal(buf.readUInt8(0), 2, 'INJECT_TOUCH_EVENT')
  assert.equal(buf.readUInt8(1), ACTION_DOWN)
  assert.equal(buf.readBigUInt64BE(2), 0xffffffffffffffffn, 'pointerId -1 补码')
  assert.equal(buf.readInt32BE(10), 320)
  assert.equal(buf.readInt32BE(14), 240)
  assert.equal(buf.readUInt16BE(18), 1280)
  assert.equal(buf.readUInt16BE(20), 960)
  assert.equal(buf.readUInt16BE(22), 0xffff, '按下时有压力')
  assert.equal(buf.readUInt32BE(24), 1, 'actionButton 主键')
  assert.equal(buf.readUInt32BE(28), 1, 'buttons 按下')

  const up = encodeTouch({ action: ACTION_UP, x: 1, y: 2, width: 100, height: 200 })
  assert.equal(up.readUInt16BE(22), 0, '抬手压力归零')
  assert.equal(up.readUInt32BE(28), 0, '抬手 buttons 归零')

  const move = encodeTouch({ action: ACTION_MOVE, x: 5, y: 6, width: 100, height: 200 })
  assert.equal(move.readUInt32BE(24), 0, 'move 不带 actionButton')
  assert.equal(move.readUInt32BE(28), 1, 'move 保持按下')
})

test('toFramePoint 归一化并钳制', () => {
  assert.deepEqual(toFramePoint({ x: 0.5, y: 0.25 }, 1280, 960), { x: 640, y: 240 })
  assert.deepEqual(toFramePoint({ x: 1.2, y: -1 }, 1280, 960), { x: 1279, y: 0 })
})

test('acceptKey 与 RFC 6455 示例一致', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
})

test('encodeFrame/decodeFrames 往返（客户端掩码）', () => {
  const payload = Buffer.from('hello scrcpy')
  const frame = encodeFrame(0x2, payload)
  assert.equal(frame[0], 0x82)
  assert.equal(frame[1], payload.length)

  // 手工造一个客户端帧（带掩码），验证解码与反掩码
  const mask = Buffer.from([0x01, 0x02, 0x03, 0x04])
  const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i % 4]))
  const clientFrame = Buffer.concat([Buffer.from([0x82, 0x80 | payload.length]), mask, masked])
  const { frames, rest } = decodeFrames(clientFrame)
  assert.equal(rest.length, 0)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].payload.toString(), 'hello scrcpy')
})

test('WebSocket 服务端握手 + 回显（真实 socket）', async () => {
  const sockets = []
  const server = http.createServer()
  server.on('upgrade', (req, socket, head) => {
    const conn = upgradeToWebSocket(req, socket, head, {
      onMessage: (data, isText) => {
        if (isText) conn.text('echo:' + data.toString())
        else conn.binary(Buffer.concat([Buffer.from('bin:'), data]))
      },
    })
    sockets.push(conn)
  })

  const port = await freePort()
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

  const messages = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/remote/stream`)
  ws.binaryType = 'arraybuffer'
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  ws.addEventListener('message', (event) => {
    messages.push(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8'))
  })

  try {
    await ready
    ws.send('ping')
    ws.send(Buffer.from([0xab]))
    const deadline = Date.now() + 3000
    while (messages.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.deepEqual(messages, ['echo:ping', 'bin:\ufffd'])
  } finally {
    ws.close()
    for (const conn of sockets) conn.close(1000, 'done')
    await new Promise((resolve) => server.close(resolve))
  }
})

test('freePort 返回可监听端口', async () => {
  const port = await freePort()
  assert.ok(port > 0 && port < 65536)
  const probe = http.createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', resolve)
  })
  await new Promise((resolve) => probe.close(resolve))
})
