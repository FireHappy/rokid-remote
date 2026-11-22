// Orbit UXR —— 极简 WebSocket 服务端（RFC 6455 子集）
//
// 为什么不直接用 `ws`：插件要能在仓库里独立跑测试，而 profile 里才有 `ws`。
// 这里只实现插件需要的那部分：握手、text/binary 帧（含分片）、ping/pong、close。
// 不支持扩展协商（permessage-deflate 等），客户端照常能连。

import { createHash } from 'node:crypto'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const OP_CONT = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

const MAX_MESSAGE = 16 * 1024 * 1024

export function acceptKey(key) {
  return createHash('sha1').update(String(key) + GUID).digest('base64')
}

/** 生成服务端→客户端的帧（服务端不掩码） */
export function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = body.length
  let header
  if (len < 126) {
    header = Buffer.alloc(2)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, body])
}

/** 解析客户端→服务端的帧；返回 { frames, rest }，帧不完整时 frames 为空 */
export function decodeFrames(buf) {
  const frames = []
  let off = 0
  while (off + 2 <= buf.length) {
    const b0 = buf[off]
    const b1 = buf[off + 1]
    const fin = (b0 & 0x80) !== 0
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let p = off + 2
    if (len === 126) {
      if (p + 2 > buf.length) break
      len = buf.readUInt16BE(p)
      p += 2
    } else if (len === 127) {
      if (p + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(p))
      p += 8
    }
    if (len > MAX_MESSAGE) throw new Error('ws-frame-too-large')
    const maskLen = masked ? 4 : 0
    if (p + maskLen + len > buf.length) break
    const mask = masked ? buf.subarray(p, p + 4) : null
    p += maskLen
    const payload = Buffer.from(buf.subarray(p, p + len))
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4]
    }
    p += len
    frames.push({ fin, opcode, payload })
    off = p
  }
  return { frames, rest: buf.subarray(off) }
}

/**
 * 完成握手并挂上帧解析。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:net').Socket} socket
 * @param {Buffer} head  升级时已读出的残留字节
 * @param {{onMessage?:(data:Buffer, isText:boolean)=>void, onClose?:()=>void, onError?:(e:Error)=>void}} handlers
 */
export function upgradeToWebSocket(req, socket, head, handlers = {}) {
  const key = req.headers['sec-websocket-key']
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy()
    return null
  }

  socket.setNoDelay(true)
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' +
      acceptKey(key) +
      '\r\n\r\n',
  )

  let closed = false
  let buffered = head && head.length ? Buffer.from(head) : Buffer.alloc(0)
  let fragments = []
  let fragmentOp = 0

  const conn = {
    get closed() {
      return closed
    },
    send(data) {
      if (closed) return false
      // 慢客户端丢帧，而不是把整个宿主的 socket 缓冲撑爆
      if (socket.writableLength > 8 * 1024 * 1024) return false
      const isText = typeof data === 'string'
      return socket.write(encodeFrame(isText ? OP_TEXT : OP_BINARY, data))
    },
    text(value) {
      return conn.send(String(value))
    },
    binary(chunk) {
      return conn.send(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    },
    ping() {
      if (!closed) socket.write(encodeFrame(OP_PING, Buffer.alloc(0)))
    },
    close(code = 1000, reason = '') {
      if (closed) return
      closed = true
      try {
        const payload = Buffer.alloc(2 + Buffer.byteLength(reason))
        payload.writeUInt16BE(code, 0)
        payload.write(reason, 2)
        socket.write(encodeFrame(OP_CLOSE, payload))
      } catch {
        /* 对端已断 */
      }
      socket.end()
      handlers.onClose && handlers.onClose()
    },
    get readyState() {
      return closed ? 3 : 1
    },
  }

  const fail = (error) => {
    if (closed) return
    closed = true
    handlers.onError && handlers.onError(error)
    socket.destroy()
    handlers.onClose && handlers.onClose()
  }

  const onData = (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk
    let parsed
    try {
      parsed = decodeFrames(buffered)
    } catch (error) {
      fail(error)
      return
    }
    buffered = parsed.rest
    for (const frame of parsed.frames) {
      if (frame.opcode === OP_CLOSE) {
        conn.close(1000, '')
        return
      }
      if (frame.opcode === OP_PING) {
        socket.write(encodeFrame(OP_PONG, frame.payload))
        continue
      }
      if (frame.opcode === OP_PONG) continue

      if (frame.opcode === OP_CONT) {
        fragments.push(frame.payload)
      } else {
        fragments = [frame.payload]
        fragmentOp = frame.opcode
      }
      if (!frame.fin) continue

      const data = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments)
      fragments = []
      if (handlers.onMessage) handlers.onMessage(data, fragmentOp === OP_TEXT)
    }
  }

  socket.on('data', onData)
  socket.on('error', fail)
  socket.on('close', () => {
    if (closed) return
    closed = true
    handlers.onClose && handlers.onClose()
  })

  return conn
}

export const WS_TEXT = OP_TEXT
export const WS_BINARY = OP_BINARY
