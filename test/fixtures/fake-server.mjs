#!/usr/bin/env node
// 测试用假 scrcpy server：按 scrcpy 3.x DesktopConnection.open() 的真实顺序回放，
//   第 1 个连接 = 视频：先只回 1 字节 dummy，然后阻塞等待控制连接
//   第 2 个连接 = 控制：不回 dummy；控制连接建立后，视频连接上才发
//     64 字节设备名 + 4 字节 codec + 8 字节宽高，随后是 H264 帧
// 收到的控制字节追加写入 controlFile（以 JSON 行记录十六进制），供断言。

import net from 'node:net'
import { appendFileSync } from 'node:fs'

const port = Number(process.argv[2])
const controlFile = process.argv[3] || ''

const START = Buffer.from([0, 0, 1])
const sps = Buffer.concat([START, Buffer.from([0x67, 0x42, 0xe0, 0x1e, 0x01])])
const pps = Buffer.concat([START, Buffer.from([0x68, 0xce, 0x3c, 0x80])])
const idr = Buffer.concat([START, Buffer.from([0x65, 0x88, 0x84, 0x21])])
const slice = Buffer.concat([START, Buffer.from([0x41, 0x9a, 0x02, 0x11])])

let videoSocket = null
let frameTimer = null

const server = net.createServer((socket) => {
  socket.setNoDelay(true)
  socket.on('error', () => {})
  if (!videoSocket) {
    // 视频连接：只发 dummy，等控制连接建立后才发设备名与视频头
    videoSocket = socket
    socket.write(Buffer.from([0x00]))
    socket.on('close', () => {
      if (frameTimer) clearInterval(frameTimer)
      videoSocket = null
    })
    return
  }

  // 控制 socket：没有 dummy；它的建立把视频连接上的握手"放开"
  socket.on('data', (chunk) => {
    if (controlFile) appendFileSync(controlFile, chunk.toString('hex') + '\n')
  })
  const video = videoSocket
  if (!video || video.destroyed) return
  const name = Buffer.alloc(64)
  name.write('fake-device', 0, 'utf8')
  const dims = Buffer.alloc(8)
  dims.writeUInt32BE(1280, 0)
  dims.writeUInt32BE(720, 4)
  video.write(Buffer.concat([name, Buffer.from('h264', 'utf8'), dims]))

  let n = 0
  frameTimer = setInterval(() => {
    if (video.destroyed) return
    n += 1
    // 每个"帧"后跟下一个帧的起始码，逼出 AU 收口。
    // 真机 scrcpy 只在流开头带一次 SPS/PPS，之后的关键帧不带：晚加入的客户端
    // 必须靠 hub 补发参数集才能解码（fixture 也照此回放，避免掩盖该问题）。
    const payload = n === 1 ? Buffer.concat([sps, pps, idr]) : n % 3 === 0 ? idr : slice
    // send_frame_meta=true：[8B PTS][4B size][payload]
    const meta = Buffer.alloc(12)
    meta.writeBigUInt64BE(BigInt(Date.now()) * 1000n, 0)
    meta.writeUInt32BE(payload.length, 8)
    video.write(Buffer.concat([meta, payload]))
  }, 10)
})

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`fake-scrcpy-server listening ${port}\n`)
})

const shutdown = () => {
  if (frameTimer) clearInterval(frameTimer)
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 200)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
