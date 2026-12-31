// Rokid Remote —— 极简 WebSocket 服务端（RFC 6455 子集）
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
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || socket.destroyed || socket.writable === false) {
    try {
      socket.destroy()
    } catch {
      /* ignore */
    }
    return null
  }

  socket.setNoDelay(true)
  // 握手写入可能遇到对端在等待期间已断开（如宿主 await ensureMrcService 后）：不能把异步 error 变成未捕获异常
  const earlyError = () => {}
  socket.on('error', earlyError)
  try {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' +
        acceptKey(key) +
        '\r\n\r\n',
    )
  } catch {
    socket.off('error', earlyError)
    try {
      socket.destroy()
    } catch {
      /* ignore */
    }
    return null
  }
  socket.off('error', earlyError)

  let closed = false
  let buffered = head && head.length ? Buffer.from(head) : Buffer.alloc(0)
  let fragments = []
  let fragmentOp = 0
  let fragmentBytes = 0

  const conn = {
    get closed() {
      return closed
    },
    send(data) {
      if (closed) return false
      // 慢客户端丢帧，而不是把整个宿主的 socket 缓冲撑爆
      if (socket.writableLength > 8 * 1024 * 1024) return false
      const isText = typeof data === 'string'
      try {
        return socket.write(encodeFrame(isText ? OP_TEXT : OP_BINARY, data))
      } catch {
        return false
      }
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
      // 把关闭码/原因透给上层：hub 用 'hidden' 区分「窗口隐藏」与「失焦/切源」，
      // 隐藏时上游进入后台宽限，失焦仍保留常规宽限期以便秒切。
      handlers.onClose && handlers.onClose({ code, reason: String(reason) })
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
    handlers.onClose && handlers.onClose({ code: 1006, reason: 'error' })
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
        let code = 1000
        let reason = ''
        if (frame.payload.length >= 2) {
          code = frame.payload.readUInt16BE(0)
          reason = frame.payload.subarray(2).toString('utf8')
        }
        conn.close(code, reason)
        return
      }
      if (frame.opcode === OP_PING) {
        // 控制帧必须 ≤125 字节；pong 也要走背压阈值，避免被慢客户端撑爆 socket 缓冲
        if (frame.payload.length > 125) {
          fail(new Error('ws-bad-control-frame'))
          return
        }
        if (socket.writableLength <= 8 * 1024 * 1024) socket.write(encodeFrame(OP_PONG, frame.payload))
        continue
      }
      if (frame.opcode === OP_PONG) continue

      if (frame.opcode === OP_CONT) {
        fragments.push(frame.payload)
        fragmentBytes += frame.payload.length
        // 分片总量也必须有上限：否则客户端连发非 FIN 分片可以把宿主内存打满
        if (fragmentBytes > MAX_MESSAGE) {
          fail(new Error('ws-message-too-big'))
          return
        }
      } else {
        fragments = [frame.payload]
        fragmentBytes = frame.payload.length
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

// —— 客户端（插件 → SDK 内 RokidRemote 服务）——

/**
 * 连接一个 WS 服务端，返回 { send(text), next(timeoutMs), close() }。
 * 用 Node 内置全局 WebSocket（Node 22+），不引第三方依赖。
 */
export function openWsClient(port, { host = '127.0.0.1', timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = new WebSocket(`ws://${host}:${port}`)
    } catch (error) {
      reject(error)
      return
    }

    const queue = []
    const waiters = []
    let closed = false
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        socket.close()
      } catch {}
      const error = new Error('WebSocket 连接超时')
      error.code = 'bridge-timeout'
      reject(error)
    }, timeoutMs)

    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
    }

    socket.addEventListener('open', () => {
      finish()
      resolve({
        send(text) {
          if (closed) throw new Error('WebSocket 已关闭')
          socket.send(text)
        },
        next(waitMs = timeoutMs) {
          if (queue.length) return Promise.resolve(queue.shift())
          return new Promise((resolveNext, rejectNext) => {
            const waiter = {
              resolve: resolveNext,
              reject: rejectNext,
              timer: setTimeout(() => {
                const index = waiters.indexOf(waiter)
                if (index >= 0) waiters.splice(index, 1)
                const error = new Error('等待桥响应超时')
                error.code = 'bridge-timeout'
                rejectNext(error)
              }, waitMs),
            }
            waiters.push(waiter)
            if (closed) {
              clearTimeout(waiter.timer)
              const index = waiters.indexOf(waiter)
              if (index >= 0) waiters.splice(index, 1)
              rejectNext(new Error('WebSocket 已关闭'))
            }
          })
        },
        close() {
          closed = true
          for (const waiter of waiters.splice(0)) {
            clearTimeout(waiter.timer)
            if (typeof waiter.reject === 'function') waiter.reject(new Error('WebSocket 已关闭'))
          }
          try {
            socket.close()
          } catch {}
        },
      })
    })

    socket.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : String(event.data)
      if (waiters.length) {
        const waiter = waiters.shift()
        clearTimeout(waiter.timer)
        waiter.resolve(text)
      } else {
        queue.push(text)
      }
    })

    socket.addEventListener('error', () => {
      if (settled) return
      finish()
      const error = new Error('WebSocket 连接失败')
      error.code = 'bridge-unreachable'
      reject(error)
    })

    socket.addEventListener('close', () => {
      closed = true
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer)
        if (typeof waiter.reject === 'function') waiter.reject(new Error('WebSocket 已关闭'))
      }
    })
  })
}

/**
 * 测试用最小 WS 服务端：onText(text) 返回响应字符串（可为 Promise）。
 * @returns {Promise<{port:number, url:string, close:()=>Promise<void>}>}
 */
export async function startWsServer({ port = 0, host = '127.0.0.1', onText } = {}) {
  const { createServer } = await import('node:http')

  const server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' })
    res.end('WebSocket only')
  })

  const sockets = new Set()
  server.on('upgrade', (req, socket, head) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const conn = upgradeToWebSocket(req, socket, head, {
      onMessage: (data, isText) => {
        if (!isText) return
        Promise.resolve()
          .then(() => onText(data.toString('utf8')))
          .then((reply) => {
            if (typeof reply === 'string') conn.text(reply)
          })
          .catch((error) => {
            conn.text(JSON.stringify({ ok: false, code: 'bridge-error', message: String(error && error.message) }))
          })
      },
    })
    if (!conn) return
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })

  const address = server.address()
  return {
    port: address.port,
    url: `ws://${host}:${address.port}`,
    close: () =>
      new Promise((done) => {
        // 常驻客户端会一直占着连接，close 前必须先把已升级的 socket 全部断开，否则 close 回调永远不来。
        for (const socket of sockets) socket.destroy()
        sockets.clear()
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
        server.close(() => done())
      }),
  }
}
