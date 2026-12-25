// Rokid Remote —— scrcpy 会话（纯 Node，无外部依赖）
//
// 直接说 scrcpy 协议，不依赖桌面 scrcpy 客户端：
//   1) adb push vendor/scrcpy-server → 设备
//   2) adb forward tcp:<port> localabstract:scrcpy_<scid>
//   3) adb shell 起 server（tunnel_forward=true / send_frame_meta=false）
//   4) 第一路 socket 读视频：先收 1 字节 dummy；随后必须先连第二路控制 socket，
//      server 才会在视频 socket 上发 64 字节设备名 + 4 字节 codec + 4 字节 session flags(scrcpy>=5) + 8 字节宽高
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
import os from 'node:os'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { H264AccessUnitParser, findStartCode, nalType } from './h264.js'
import { ACTION_DOWN, ACTION_MOVE, ACTION_UP, encodeTouch, toFramePoint } from './control.js'

const DEFAULT_SERVER_JAR = fileURLToPath(new URL('../../vendor/scrcpy-server', import.meta.url))
// 魔改版 server：支持 tcp_host/tcp_port，直接连回宿主端口，绕开 adb forward
const DIRECT_SERVER_JAR = fileURLToPath(new URL('../../vendor/scrcpy-server-direct', import.meta.url))
const DUMMY = 1
// 单个 access unit 上限：异常流（meta 头被写坏）时及时丢弃而不是无限等
const MAX_META_UNIT = 8 * 1024 * 1024

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 回退 adb 时必须换回原版 server jar（魔改版不带 tcp_host 也能跑 adb 模式，但版本一致更稳）
function options_jar_fallback(session) {
  return process.env.ROKID_REMOTE_SCRCPY_SERVER || DEFAULT_SERVER_JAR
}

/** 宿主在局域网里的 IPv4（优先与设备同网段，其次第一个非回环地址） */
export function detectHostIp(serial) {
  const deviceIp = String(serial || '').includes(':') ? String(serial).split(':')[0] : ''
  const prefix = deviceIp.split('.').slice(0, 3).join('.')
  const candidates = []
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue
      candidates.push({ address: addr.address, sameSubnet: Boolean(prefix) && addr.address.startsWith(prefix + '.') })
    }
  }
  const hit = candidates.find((item) => item.sameSubnet) || candidates[0]
  return hit ? hit.address : null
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
    // transport=direct：server 反过来连宿主端口（局域网直连，无 adb forward）
    this.transport = options.transport || process.env.ROKID_REMOTE_SCRCPY_TRANSPORT || 'adb'
    this.tcpHost = options.tcpHost || process.env.ROKID_REMOTE_TCP_HOST || null
    this.serverJar = options.serverJar || process.env.ROKID_REMOTE_SCRCPY_SERVER || (this.transport === 'direct' ? DIRECT_SERVER_JAR : DEFAULT_SERVER_JAR)
    this.serverVersion = options.serverVersion || process.env.ROKID_REMOTE_SCRCPY_VERSION || '5.0.1'
    // max_size=0 表示不缩放，按目标 Display 的原生分辨率编码（眼镜屏 3840×1200）。
    // 默认缩到 1280 会把眼镜的立体画面压成一条细缝，看起来像黑屏，所以默认不缩放。
    this.maxSize = Number.isInteger(options.maxSize) && options.maxSize > 0 ? options.maxSize : 0
    // 4Mbps 对 1920×1200@60 明显不够：画面一动就被量化得发糊。默认 12Mbps（面板每会话也按 12Mbps 传参）。
    this.bitRate = options.bitRate || 12_000_000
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
    // 兼容旧行为保留开关，但默认关闭：设备端 jar / forward 可能正被另一个宿主使用，
    // 启动时无条件清理会把别人的会话一起杀掉（多宿主互相踢断的根因）。单上游由 hub 租约保证。
    this.cleanupStale = options.cleanupStale === true

    this.scid = null
    this.port = null
    this.running = false
    this.starting = false
    for (const socket of this._directSockets || []) {
      if (socket && !socket.destroyed) socket.destroy()
    }
    this._directSockets = []
    if (this._directServer) {
      try {
        this._directServer.close()
      } catch {
        /* ignore */
      }
      this._directServer = null
    }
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
    this._directServer = null
    this._directSockets = []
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
      transport: this.transport,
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
      const message = error instanceof Error ? error.message : String(error)
      this.lastError = message
      await this.stop({ silent: true }).catch(() => {})
      if (this.transport === 'direct') {
        // 局域网直连失败（防火墙/网段/端口占用）自动退回 adb，不让面板直接黑屏
        this.log('direct 失败，回退 adb：' + message)
        this.transport = 'adb'
        this.serverJar = options_jar_fallback(this)
        try {
          await this._start()
          this.running = true
          this.startedAt = Date.now()
          return this
        } catch (error2) {
          this.lastError = error2 instanceof Error ? error2.message : String(error2)
          await this.stop({ silent: true }).catch(() => {})
          throw error2
        }
      }
      throw error
    } finally {
      this.starting = false
    }
  }

  async _start() {
    // 同一实例重试（direct 失败回退 adb、或外部再次 start）时，先释放上一次的监听端口与 forward，
    // 否则旧 server 句柄会一直 LISTEN，重连换端口后越积越多（长期耗尽端口/描述符）。
    if (this._directServer || this.proc) await this._releaseTransport()
    const serverJar = await readFile(this.serverJar).catch(() => null)
    if (!serverJar) throw new Error('scrcpy-server-jar-missing: ' + this.serverJar)

    // scrcpy server 用 Integer.parseInt(scid, 16) 解析，必须落在 int31 内，
    // 否则高位为 1 的 8 位 hex 会直接抛 NumberFormatException（启动即断流）。
    this.scid = (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0')
    // 固定文件名：老实现按 scid 命名（scrcpy-server-3.3.4_<scid>），每次会话一个文件，
    // 一旦宿主崩溃/进程被 kill（stop 没跑到）就会在 /data/local/tmp 里漏一个，长期能堆到几千个。
    // 固定名字后最多只有一个残留，下次会话直接覆盖；stop 时仍会清掉自己那份。
    const remoteJar = `/data/local/tmp/scrcpy-server-${this.serverVersion}`
    this.port = await freePort()
    let tcpHost = null
    if (this.transport === 'direct') {
      tcpHost = this.tcpHost || detectHostIp(this.serial)
      if (!tcpHost) throw new Error('scrcpy-direct-host-ip-unknown')
      // 先监听好，server 起来后会立刻连回来（顺序：video → control）
      this._directSockets = []
      const deviceIp = String(this.serial || '').split(':')[0]
      this._directServer = net.createServer((socket) => {
        // 只接受设备本机回连：监听在宿主 LAN 地址上，同网段其它主机也能连到这个端口
        const remote = String(socket.remoteAddress || '').replace(/^::ffff:/, '')
        if (deviceIp && remote && remote !== deviceIp) {
          this.log(`direct reject peer ${remote}`)
          socket.destroy()
          return
        }
        socket.setNoDelay(true)
        socket.setKeepAlive(true, 5000)
        // 兜底：从 accept 到 SocketReader / control 监听接管之前有一个空窗期，
        // 这期间 socket 上的 'error'（read ETIMEDOUT / ECONNRESET）如果没人接，
        // Node 会抛未捕获异常，把整个 DSH host 带走。
        socket.on('error', (error) => {
          this.log('direct socket error: ' + (error && error.message ? error.message : String(error)))
        })
        this._directSockets.push(socket)
      })
      await new Promise((resolve, reject) => {
        this._directServer.once('error', reject)
        this._directServer.listen(this.port, tcpHost, resolve)
      })
      this.log(`direct tcp ${tcpHost}:${this.port}`)
    }

    const adb = (...args) => run(this.adbBin, ['-s', this.serial, ...args])

    // 仅显式启用时才清理设备端残留（默认关闭）：设备上可能同时有别的宿主/旧会话在用
    // scrcpy server 或 forward，无条件 kill -9 / forward --remove 会造成跨宿主互杀。
    // 全局单上游由服务/抢占式租约保证；正常会话 stop() 只清理自己的资源。
    if (this.cleanupStale) {
      try {
        const stale = String(
          await adb(
            'shell',
            "ps -A -o PID,ARGS 2>/dev/null | grep 'com.genymobile.scrcpy.Server' | grep -v grep | awk '{print $1}'",
          ),
        )
          .split(/\s+/)
          .filter((item) => /^\d+$/.test(item))
        if (stale.length) {
          this.log(`清理残留 scrcpy server：${stale.join(',')}`)
          await adb('shell', `kill -9 ${stale.join(' ')}`).catch(() => {})
        }
      } catch {
        /* 清理是尽力而为 */
      }
      try {
        const forwardList = String(await adb('forward', '--list'))
        for (const line of forwardList.split('\n')) {
          const parts = line.trim().split(/\s+/)
          if (parts.length < 3) continue
          if (!parts[1].startsWith('tcp:') || !parts[2].startsWith('localabstract:scrcpy_')) continue
          this.log(`清理残留 forward：${parts[1]}`)
          await adb('forward', '--remove', parts[1]).catch(() => {})
        }
      } catch {
        /* 清理是尽力而为 */
      }
    }

    // 原子推送：先写临时文件再 mv。直接覆盖目标文件会 truncate+write，
    // 若此时另一个 app_process 正在启动并读取该 jar，会 ClassNotFoundException/abort。
    const stagingJar = `${remoteJar}.tmp-${this.scid}`
    this.log(`push ${this.serverJar} -> ${remoteJar}`)
    await adb('push', this.serverJar, stagingJar)
    try {
      await adb('shell', 'mv', '-f', stagingJar, remoteJar)
    } catch (error) {
      await adb('shell', 'rm', '-f', stagingJar).catch(() => {})
      throw error
    }
    this.remoteJar = remoteJar
    // 历史命名/其它版本 jar 不再无条件删除：可能正被其它宿主/版本的会话使用。
    // 固定文件名最多残留一个，下次 push 原子覆盖即可；仅在显式 cleanupStale 时才清理。
    if (this.cleanupStale) {
      adb('shell', `find /data/local/tmp -maxdepth 1 -name 'scrcpy-server-*' ! -name 'scrcpy-server-${this.serverVersion}' -delete`)
        .then(() => {})
        .catch(() => {})
    }

    if (this.transport !== 'direct') {
      await adb('forward', `tcp:${this.port}`, `localabstract:scrcpy_${this.scid}`)
    }

    const args = [
      `CLASSPATH=${remoteJar}`,
      'app_process',
      '/',
      'com.genymobile.scrcpy.Server',
      this.serverVersion,
      'log_level=info',
      `tunnel_forward=${this.transport === 'direct' ? 'false' : 'true'}`,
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
    if (this.transport === 'direct') {
      args.push(`tcp_host=${tcpHost}`)
      args.push(`tcp_port=${this.port}`)
    }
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
    let videoReader
    if (this.transport === 'direct') {
      // server 连回来的两路：第一路 video（带 dummy 字节），第二路 control
      await this._waitDirectSockets(15000)
      const [videoSocket, controlSocket] = this._directSockets
      this.video = videoSocket
      this.control = controlSocket
      this._watchControlSocket(controlSocket)
      videoReader = new SocketReader(videoSocket)
      await videoReader.read(DUMMY, 10000)
    } else {
      const video = await this._openStream(10000, async (reader) => {
        await reader.read(DUMMY)
      })
      this.video = video.socket
      videoReader = video.reader

      // 2) 控制 socket：必须赶在读设备名前连上；同一 forward 端口的第二条连接。
      //    只会有第一个 socket 收到 dummy，控制连接上不再有 dummy。
      this.control = (
        await this._openStream(5000, async () => {})
      ).socket
      this._watchControlSocket(this.control)
    }

    // 3) 视频头：设备名(64) + codec(4) + session flags(4, 仅 scrcpy>=5) + 宽高(8)
    const nameBuf = await videoReader.read(64)
    this.deviceName = nameBuf.toString('utf8').replace(/\0+$/, '')
    this.codec = (await videoReader.read(4)).toString('utf8')
    // scrcpy 5.x 起多 4 字节 session flags（最高位 0x80000000），3.3.x 及更早直接是宽高
    const first4 = await videoReader.read(4)
    let dims
    if ((first4.readUInt32BE(0) & 0x80000000) !== 0) {
      dims = await videoReader.read(8)
    } else {
      dims = Buffer.concat([first4, await videoReader.read(4)])
    }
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
      this._releaseTransport().catch(() => {})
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

  /** 等 direct 模式的两条回连就绪（server 会先连 video 再连 control） */
  _waitDirectSockets(timeoutMs) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + timeoutMs
      const tick = () => {
        if (this._directSockets.length >= 2) return resolve()
        if (this.proc && this.proc.exitCode !== null) {
          return reject(new Error(this.lastError || `scrcpy-server-exit:${this.proc.exitCode}`))
        }
        if (Date.now() > deadline) return reject(new Error('scrcpy-direct-accept-timeout'))
        setTimeout(tick, 20)
      }
      tick()
    })
  }

  /**
   * control socket 只写触摸、没人读；peer 静默掉线时内核会以 read ETIMEDOUT /
   * ECONNRESET 的形式报错。没有 'error' 监听时 Node 会抛未捕获异常把宿主带走，
   * 所以这里必须接住：记日志并让 hub 按意外结束重启会话。
   */
  _watchControlSocket(socket) {
    if (!socket) return
    socket.on('error', (error) => {
      this.lastError = 'scrcpy-control:' + ((error && error.code) || 'error')
      this.log('control socket error: ' + (error && error.message ? error.message : String(error)))
      if (this.running) this.emit('error', error)
    })
    socket.on('close', () => {
      if (this.running) {
        this.running = false
        this._releaseTransport().catch(() => {})
        this.emit('end', { reason: 'control-closed' })
      }
    })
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

  /**
   * 释放本会话占用的全部传输资源（幂等）：video/control socket、直连监听端口、
   * adb forward、设备端残留 jar 与进程。会话异常结束（video/control 被断）时也走这里，
   * 否则旧监听端口会一直处于 LISTEN，重连换端口后不断堆积。
   */
  async _releaseTransport() {
    const closes = []
    for (const socket of [this.video, this.control]) {
      if (socket && !socket.destroyed) {
        closes.push(new Promise((resolve) => socket.end(() => resolve())))
        socket.destroy()
      }
    }
    this.video = null
    this.control = null
    for (const socket of this._directSockets || []) {
      if (socket && !socket.destroyed) socket.destroy()
    }
    this._directSockets = []
    const server = this._directServer
    this._directServer = null
    if (server) {
      // close() 只是停止接受新连接，要等回调才真正释放监听句柄
      closes.push(
        new Promise((resolve) => {
          try {
            server.close(() => resolve())
          } catch {
            resolve()
          }
        }),
      )
    }
    if (this.proc) {
      try {
        this.proc.kill('SIGTERM')
      } catch {
        /* 已退出 */
      }
      this.proc = null
    }
    if (this.port) {
      await run(this.adbBin, ['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {})
    }
    // 固定文件名 jar 是设备级共享资源（别的宿主/版本/重连会话可能正在用），
    // 会话结束不再 rm；下次 push 原子覆盖，避免停旧会话时删掉新会话刚 push 的 jar。
    this.remoteJar = null
    await Promise.all(closes).catch(() => {})
  }

  async stop({ silent = false } = {}) {
    const wasRunning = this.running
    this.running = false
    await this._releaseTransport()
    this.parser = new H264AccessUnitParser()
    this.metaBuf = Buffer.alloc(0)
    this.sps = null
    this.pps = null
    if (wasRunning && !silent) this.emit('end', { reason: 'stopped' })
    return this
  }
}

export { ACTION_DOWN, ACTION_MOVE, ACTION_UP }
