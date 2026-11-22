#!/usr/bin/env node
// 测试用假 scrcpy server：按 scrcpy 3.x 的握手顺序回放，
//   第 1 个连接 = 视频：1 字节 dummy + 64 字节设备名 + 4 字节 codec + 8 字节宽高，之后是 H264
//   第 2 个连接 = 控制：1 字节 dummy，之后只收包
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
    videoSocket = socket
    const name = Buffer.alloc(64)
    name.write('fake-device', 0, 'utf8')
    const dims = Buffer.alloc(8)
    dims.writeUInt32BE(1280, 0)
    dims.writeUInt32BE(720, 4)
    socket.write(Buffer.concat([Buffer.from([0x00]), name, Buffer.from('h264', 'utf8'), dims]))

    let n = 0
    frameTimer = setInterval(() => {
      if (socket.destroyed) return
      n += 1
      // 每个"帧"后跟下一个帧的起始码，逼出 AU 收口
      const payload = n % 3 === 0 ? Buffer.concat([sps, pps, idr]) : slice
      socket.write(payload)
    }, 10)
    socket.on('close', () => {
      if (frameTimer) clearInterval(frameTimer)
      videoSocket = null
    })
    return
  }

  // 控制 socket
  socket.write(Buffer.from([0x00]))
  socket.on('data', (chunk) => {
    if (controlFile) appendFileSync(controlFile, chunk.toString('hex') + '\n')
  })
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
