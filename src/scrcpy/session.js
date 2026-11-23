// Orbit UXR —— scrcpy 会话（纯 Node，无外部依赖）
//
// 直接说 scrcpy 协议，不依赖桌面 scrcpy 客户端：
//   1) adb push vendor/scrcpy-server → 设备
//   2) adb forward tcp:<port> localabstract:scrcpy_<scid>
//   3) adb shell 起 server（tunnel_forward=true / send_frame_meta=false）
//   4) 第一路 socket 读视频：1 字节 dummy + 64 字节设备名 + 4 字节 codec + 8 字节宽高
//   5) 第二路 socket 走控制：再读 1 字节 dummy，之后写 INJECT_TOUCH_EVENT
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

import { H264AccessUnitParser } from './h264.js'
import { ACTION_DOWN, ACTION_MOVE, ACTION_UP, encodeTouch, toFramePoint } from './control.js'

const DEFAULT_SERVER_JAR = fileURLToPath(new URL('../../vendor/scrcpy-server', import.meta.url))
const DUMMY = 1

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
    this.adbBin = options.adbBin || process.env.ORBIT_ADB || 'adb'
    this.serverJar = options.serverJar || process.env.ORBIT_SCRCPY_SERVER || DEFAULT_SERVER_JAR
    this.serverVersion = options.serverVersion || process.env.ORBIT_SCRCPY_VERSION || '3.3.4'
    this.maxSize = options.maxSize || 1280
    this.bitRate = options.bitRate || 4_000_000
    this.maxFps = options.maxFps || 30
    // 多屏 / 3D 分屏：scrcpy server 3.x 的 display_id 参数（与 master scrcpy_model 对齐）
    this.displayId =
      Number.isInteger(options.displayId) && options.displayId >= 0 ? options.displayId : null
    this.log = options.log || (() => {})

    this.scid = null
    this.port = null
    this.running = false
    this.starting = false
    this.video = null
    this.control = null
    this.proc = null
    this.parser = new H264AccessUnitParser()
    this.codec = null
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

    this.scid = randomBytes(4).toString('hex')
    const remoteJar = `/data/local/tmp/scrcpy-server-${this.serverVersion}_${this.scid}`
    this.port = await freePort()

    const adb = (...args) => run(this.adbBin, ['-s', this.serial, ...args])

    this.log(`push ${this.serverJar} -> ${remoteJar}`)
    await adb('push', this.serverJar, remoteJar)

    await adb('forward', `tcp:${this.port}`, `localabstract:scrcpy_${this.scid}`)

    const args = [
      `CLASSPATH=${remoteJar}`,
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      this.serverVersion,
      'log_level=info',
      'tunnel_forward=true',
      'send_frame_meta=false',
      'stay_awake=true',
      'audio=false',
      'video=true',
      'control=true',
      `max_size=${this.maxSize}`,
      `video_bit_rate=${this.bitRate}`,
      `max_fps=${this.maxFps}`,
      'video_codec=h264',
      'cleanup=false',
      `scid=${this.scid}`,
    ]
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

    // 视频 socket：dummy(1) + 设备名(64) + codec(4) + 宽高(8)
    this.video = await waitForPort(this.port, 10000)
    const videoReader = new SocketReader(this.video)
    await videoReader.read(DUMMY)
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
    })

    // 控制 socket：再连一次，读 dummy
    this.control = await waitForPort(this.port, 5000)
    const controlReader = new SocketReader(this.control)
    await controlReader.read(DUMMY)

    videoReader.forward((chunk) => this._onVideo(chunk))
    this.video.on('error', (error) => this.emit('error', error))
    this.video.on('close', () => {
      this.running = false
      this.emit('end', { reason: 'video-closed' })
    })
    this.log(`scrcpy 已连接 ${this.serial} ${this.width}x${this.height} codec=${this.codec}`)
  }

  _onVideo(chunk) {
    this.bytes += chunk.length
    const { units, keyFlags } = this.parser.push(chunk)
    for (let i = 0; i < units.length; i += 1) {
      this.frames += 1
      this.emit('frame', { unit: units[i], key: Boolean(keyFlags[i]) })
    }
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
    this.parser = new H264AccessUnitParser()
    await Promise.all(closes).catch(() => {})
    if (wasRunning && !silent) this.emit('end', { reason: 'stopped' })
    return this
  }
}

export { ACTION_DOWN, ACTION_MOVE, ACTION_UP }
