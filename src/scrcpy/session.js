// Rokid Remote —— scrcpy 会话（纯 Node，无外部依赖）
//
// 直接说 scrcpy 协议，不依赖桌面 scrcpy 客户端：
//   1) adb push vendor/scrcpy-server → 设备
//   2) adb forward tcp:<port> localabstract:scrcpy_<scid>
//   3) adb shell 起 server（tunnel_forward=true / send_frame_meta=false）
//   4) 第一路 socket 读视频：先收 1 字节 dummy；随后必须先连第二路控制 socket，
//      server 才会在视频 socket 上发 64 字节设备名 + 4 字节 codec + 8 字节宽高
//   5) 第二路 socket 走控制：没有 dummy，之后写 INJECT_TOUCH_EVENT
//   scid 必须 ≤ 0x7fffffff（server 用 Integer.parseInt(scid, 16)）
//
// 事件：
//   'config' {codec, width, height, deviceName}
//   'frame'  {unit: Buffer, key: boolean}
//   'error'  Error
//   'end'    {reason}

import { EventEmitter } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { H264AccessUnitParser, findStartCode, nalType } from './h264.js'
import { ACTION_DOWN, ACTION_MOVE, ACTION_UP, encodeTouch, toFramePoint } from './control.js'

const DEFAULT_SERVER_JAR = fileURLToPath(new URL('../../vendor/scrcpy-server', import.meta.url))
const DUMMY = 1
// 单个 access unit 上限：异常流（meta 头被写坏）时及时丢弃而不是无限等
const MAX_META_UNIT = 8 * 1024 * 1024

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: opts.timeout || 20000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = String(stderr || '')
        reject(error)
        return
      }
      resolve(String(stdout || ''))
    })
  })
}

/** 询问系统要一个空闲端口 */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/**
 * socket 顺序读：先按需 await 精确字节数（握手），之后 forward 给流处理器。
 * 不用 socket.unshift()——流动模式里把字节塞回去并不可靠，会串位。
 */
class SocketReader {
  constructor(socket) {
    this.socket = socket
    this.buf = Buffer.alloc(0)
    this.waiters = []
    this.sink = null
    this.ended = false
    socket.on('data', (chunk) => this._onData(chunk))
    socket.on('error', (error) => this._fail(error))
    socket.on('close', () => this._fail(new Error('scrcpy-socket-closed')))
  }

  _onData(chunk) {
    if (this.sink) {
      this.sink(chunk)
      return
    }
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    this._pump()
  }

  _pump() {
    while (this.waiters.length) {
      const waiter = this.waiters[0]
      if (this.buf.length < waiter.n) return
      this.waiters.shift()
      clearTimeout(waiter.timer)
      const out = this.buf.subarray(0, waiter.n)
      this.buf = this.buf.subarray(waiter.n)
      waiter.resolve(out)
    }
  }

  _fail(error) {
    if (this.ended) return
    this.ended = true
    while (this.waiters.length) {
      const waiter = this.waiters.shift()
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  /** 读 n 字节 */
  read(n, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('scrcpy-read-timeout')), timeoutMs)
      this.waiters.push({ n, resolve, reject, timer })
      this._pump()
    })
  }

  /** 握手完成后把缓冲余量与后续数据交给流处理器 */
  forward(sink) {
    this.sink = sink
    if (this.buf.length) {
      const rest = this.buf
      this.buf = Buffer.alloc(0)
      sink(rest)
    }
  }
}

function connectOnce(port, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1' })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error('scrcpy-connect-timeout'))
    }, timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.setNoDelay(true)
      resolve(socket)
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    })
  })
}

async function waitForPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try {
      return await connectOnce(port)
    } catch (error) {
      last = error
      await sleep(100)
    }
  }
  throw last || new Error('scrcpy-connect-timeout')
}

export class ScrcpySession extends EventEmitter {
  constructor(options = {}) {
    super()
    this.serial = options.serial
    this.adbBin = options.adbBin || process.env.ROKID_REMOTE_ADB || 'adb'
    this.serverJar = options.serverJar || process.env.ROKID_REMOTE_SCRCPY_SERVER || DEFAULT_SERVER_JAR
    this.serverVersion = options.serverVersion || process.env.ROKID_REMOTE_SCRCPY_VERSION || '3.3.4'
    // max_size=0 表示不缩放，按目标 Display 的原生分辨率编码（眼镜屏 3840×1200）。
    // 默认缩到 1280 会把眼镜的立体画面压成一条细缝，看起来像黑屏，所以默认不缩放。
    this.maxSize = Number.isInteger(options.maxSize) && options.maxSize > 0 ? options.maxSize : 0
    this.bitRate = options.bitRate || 4_000_000
    // 眼镜屏是 60Hz：编码器实测能稳定吐 ~57fps；默认跟屏幕刷新率对齐，
    // 帧量化从 33ms 降到 17ms，指针拖动的"跟手"程度明显更好。
    this.maxFps = options.maxFps || 60
    // 眼镜屏是左右眼并排的立体画面（3840×1200）。只裁左眼编码，像素减半，
    // 编码/解码延迟都显著下降，客户端也不必再自行裁半边。
    this.crop = typeof options.crop === 'string' ? options.crop : ''
    // 多屏 / 3D 分屏：scrcpy server 3.x 的 display_id 参数（与 master scrcpy_model 对齐）
    this.displayId =
      Number.isInteger(options.displayId) && options.displayId >= 0 ? options.displayId : null
    // 关键帧间隔（秒）：scrcpy 默认 10s 才发一个 IDR，丢帧后要等十几秒才能恢复。
    // 1s → 编码器约每 2s 吐一个 IDR（实测 476/2340/4630…ms），码率几乎不变。
    this.keyFrameInterval =
      Number.isInteger(options.keyFrameInterval) && options.keyFrameInterval > 0
        ? options.keyFrameInterval
        : 1
    this.log = options.log || (() => {})

    this.scid = null
    this.port = null
    this.running = false
    this.starting = false
    this.video = null
    this.control = null
    this.proc = null
    this.parser = new H264AccessUnitParser()
    // send_frame_meta=true：每个视频包自带 [8B PTS][4B size]，不必等下一帧首 NAL
    // 才能切出上一帧（省掉一个编码帧的收口延迟，30fps 时约 33ms），也顺带拿到 PTS。
    this.frameMeta = options.frameMeta !== false
    this.metaBuf = Buffer.alloc(0)
    this.codec = null
    // 参数集：只随第一节 IDR 下发，晚加入的客户端要靠 hub 补发
    this.sps = null
    this.pps = null
    this.remoteJar = null
    this.width = 0
    this.height = 0
    this.deviceName = ''
    this.frames = 0
    this.bytes = 0
    this.startedAt = 0
    this.lastError = ''
  }

  get state() {
    return {
      running: this.running,
      serial: this.serial,
      scid: this.scid,
      port: this.port,
      codec: this.codec,
      width: this.width,
      height: this.height,
      deviceName: this.deviceName,
      frames: this.frames,
      bytes: this.bytes,
      displayId: this.displayId,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
      error: this.lastError || null,
    }
  }

  async start() {
    if (this.running) return this
    if (this.starting) throw new Error('scrcpy-already-starting')
    this.starting = true
    try {
      await this._start()
      this.running = true
      this.startedAt = Date.now()
      return this
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      await this.stop({ silent: true })
      throw error
    } finally {
      this.starting = false
    }
  }

  async _start() {
    const serverJar = await readFile(this.serverJar).catch(() => null)
    if (!serverJar) throw new Error('scrcpy-server-jar-missing: ' + this.serverJar)

    // scrcpy server 用 Integer.parseInt(scid, 16) 解析，必须落在 int31 内，
    // 否则高位为 1 的 8 位 hex 会直接抛 NumberFormatException（启动即断流）。
    this.scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0')
    const remoteJar = `/data/local/tmp/scrcpy-server-${this.serverVersion}_${this.scid}`
    this.port = await freePort()

    const adb = (...args) => run(this.adbBin, ['-s', this.serial, ...args])

    this.log(`push ${this.serverJar} -> ${remoteJar}`)
    await adb('push', this.serverJar, remoteJar)
    this.remoteJar = remoteJar

    await adb('forward', `tcp:${this.port}`, `localabstract:scrcpy_${this.scid}`)

    const args = [
      `CLASSPATH=${remoteJar}`,
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      this.serverVersion,
      'log_level=info',
      'tunnel_forward=true',
      `send_frame_meta=${this.frameMeta ? 'true' : 'false'}`,
      'stay_awake=true',
      'audio=false',
      'video=true',
      'control=true',
      `max_size=${this.maxSize}`,
      `video_bit_rate=${this.bitRate}`,
      `max_fps=${this.maxFps}`,
      'video_codec=h264',
      // 周期关键帧：否则编码器只在流开头发一个 IDR，客户端一旦丢帧就永远等不到关键帧
      `video_codec_options=i-frame-interval=${this.keyFrameInterval}`,
      'cleanup=false',
      `scid=${this.scid}`,
    ]
    if (this.crop) args.push(`crop=${this.crop}`)
    if (this.displayId !== null) args.push(`display_id=${this.displayId}`)

    this.log(`adb shell ${args.join(' ')}`)
    this.proc = spawn(this.adbBin, ['-s', this.serial, 'shell', args.join(' ')], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.proc.stdout.on('data', (chunk) => this.log('[server] ' + String(chunk).trim()))
    this.proc.stderr.on('data', (chunk) => this.log('[server:err] ' + String(chunk).trim()))
    this.proc.on('exit', (code) => {
      if (this.running) {
        this.lastError = 'scrcpy-server-exit:' + code
        this.emit('error', new Error(this.lastError))
      }
    })

    // adb forward 的 TCP 监听是先于设备端 abstract socket 就绪的：过早连上会让
    // adbd 直接报 "failed to connect to localabstract"，握手读到的是空 socket。
    // 因此握手失败要换一条连接重试，直到 server 真正 accept。
    // 1) 视频 socket：server accept 后立刻写 1 字节 dummy，随后阻塞在
    //    LocalServerSocket.accept() 等待 control 连接——设备名与视频头要等
    //    control 连接建立后才会发出（scrcpy 3.x DesktopConnection.open 的顺序）。
    const video = await this._openStream(10000, async (reader) => {
      await reader.read(DUMMY)
    })
    this.video = video.socket
    const videoReader = video.reader

    // 2) 控制 socket：必须赶在读设备名前连上；同一 forward 端口的第二条连接。
    //    只会有第一个 socket 收到 dummy，控制连接上不再有 dummy。
    this.control = (
      await this._openStream(5000, async () => {})
    ).socket

    // 3) 视频头：设备名(64) + codec(4) + 宽高(8)
    const nameBuf = await videoReader.read(64)
    this.deviceName = nameBuf.toString('utf8').replace(/\0+$/, '')
    this.codec = (await videoReader.read(4)).toString('utf8')
    const dims = await videoReader.read(8)
    this.width = dims.readUInt32BE(0)
    this.height = dims.readUInt32BE(4)

    if (this.codec !== 'h264') throw new Error('unsupported-codec: ' + this.codec)

    this.emit('config', {
      codec: this.codec,
      width: this.width,
      height: this.height,
      deviceName: this.deviceName,
      cropped: Boolean(this.crop),
    })

    videoReader.forward((chunk) => this._onVideo(chunk))
    this.video.on('error', (error) => this.emit('error', error))
    this.video.on('close', () => {
      this.running = false
      this.emit('end', { reason: 'video-closed' })
    })
    this.log(`scrcpy 已连接 ${this.serial} ${this.width}x${this.height} codec=${this.codec}`)
  }

  /** 连接本端 forward 端口并完成握手；server 尚未 accept 时换连接重试 */
  async _openStream(timeoutMs, handshake) {
    const deadline = Date.now() + timeoutMs
    let lastError = null
    while (Date.now() < deadline) {
      if (this.proc && this.proc.exitCode !== null) {
        throw new Error(this.lastError || `scrcpy-server-exit:${this.proc.exitCode}`)
      }
      let socket = null
      try {
        socket = await waitForPort(this.port, Math.min(2000, Math.max(200, deadline - Date.now())))
        const reader = new SocketReader(socket)
        await handshake(reader)
        return { socket, reader }
      } catch (error) {
        lastError = error
        try {
          socket?.destroy()
        } catch {
          /* ignore */
        }
        if (Date.now() >= deadline) break
        this.log(`stream 握手重试：${error.message}`)
        await sleep(120)
      }
    }
    throw lastError || new Error('scrcpy-connect-timeout')
  }

  _onVideo(chunk) {
    this.bytes += chunk.length
    if (this.frameMeta) {
      this._onMetaVideo(chunk)
      return
    }
    const { units, keyFlags, sps, pps } = this.parser.push(chunk)
    if (sps) this.sps = sps
    if (pps) this.pps = pps
    for (let i = 0; i < units.length; i += 1) {
      this.frames += 1
      this.emit('frame', { unit: units[i], key: Boolean(keyFlags[i]) })
    }
  }

  /** send_frame_meta 模式：每包 = [8 字节 PTS(µs)][4 字节长度][access unit] */
  _onMetaVideo(chunk) {
    this.metaBuf = this.metaBuf.length ? Buffer.concat([this.metaBuf, chunk]) : chunk
    while (this.metaBuf.length >= 12) {
      const size = this.metaBuf.readUInt32BE(8)
      if (!size || size > MAX_META_UNIT) {
        this.metaBuf = Buffer.alloc(0)
        return
      }
      if (this.metaBuf.length < 12 + size) return
      const pts = Number(this.metaBuf.readBigUInt64BE(0))
      const unit = Buffer.from(this.metaBuf.subarray(12, 12 + size))
      this.metaBuf = this.metaBuf.subarray(12 + size)
      this._emitUnit(unit, pts)
    }
  }

  /** 从完整 access unit 判关键帧并收集 SPS/PPS（晚加入客户端要靠 hub 补发参数集） */
  _emitUnit(unit, pts) {
    let key = false
    let hasVcl = false
    let i = 0
    while (i < unit.length) {
      const at = findStartCode(unit, i)
      if (at < 0) break
      const next = findStartCode(unit, at + 3)
      const end = next < 0 ? unit.length : next
      const nal = unit.subarray(at, end)
      const type = nalType(nal)
      if (type === 5) {
        key = true
        hasVcl = true
      } else if (type === 1) {
        hasVcl = true
      } else if (type === 7) this.sps = Buffer.from(nal)
      else if (type === 8) this.pps = Buffer.from(nal)
      if (next < 0) break
      i = end
    }
    // 纯参数集包（scrcpy 的 codec config，PTS 带 0x4000… 标记）不是画面帧：
    // 收下 SPS/PPS 即可，不计帧也不下发给客户端，免得新客户端在关键帧前空转。
    if (!hasVcl) return
    this.frames += 1
    this.emit('frame', { unit, key, pts })
  }

  /** 注入一次触摸；point 为 0..1 归一化坐标 */
  touch(action, point) {
    if (!this.running || !this.control || this.control.destroyed) return false
    const { x, y } = toFramePoint(point, this.width, this.height)
    const packet = encodeTouch({ action, x, y, width: this.width, height: this.height })
    this.control.write(packet)
    return true
  }

  down(point) {
    return this.touch(ACTION_DOWN, point)
  }

  move(point) {
    return this.touch(ACTION_MOVE, point)
  }

  up(point) {
    return this.touch(ACTION_UP, point)
  }

  async stop({ silent = false } = {}) {
    const wasRunning = this.running
    this.running = false
    const closes = []
    for (const socket of [this.video, this.control]) {
      if (socket && !socket.destroyed) {
        closes.push(new Promise((resolve) => socket.end(() => resolve())))
        socket.destroy()
      }
    }
    this.video = null
    this.control = null
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
      this.proc = null
    }
    if (this.scid && this.port) {
      await run(this.adbBin, ['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {})
    }
    // cleanup=false 时 server 不会自己删 jar：会话结束就清掉，别让 /data/local/tmp 越堆越多
    if (this.remoteJar) {
      await run(this.adbBin, ['-s', this.serial, 'shell', 'rm', '-f', this.remoteJar]).catch(() => {})
      this.remoteJar = null
    }
    this.parser = new H264AccessUnitParser()
    this.metaBuf = Buffer.alloc(0)
    this.sps = null
    this.pps = null
    await Promise.all(closes).catch(() => {})
    if (wasRunning && !silent) this.emit('end', { reason: 'stopped' })
    return this
  }
}

export { ACTION_DOWN, ACTION_MOVE, ACTION_UP }
