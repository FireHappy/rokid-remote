// Rokid Remote —— MRC 多窗口共享：宿主扮演唯一 viewer，本地 WS 扇出。
//
// 设备侧 mrc-server 只允许一个 WebRTC viewer（maxViewers=1，页载/手动会 takeover），
// 所以由宿主用 src/mrc/upstream.js 接一路 H.264（WebRTC），再以 Annex-B AU 分发给
// 本地所有面板窗口；窗口切换有 90s 宽限期，避免切源/重连时反复 takeover 黑屏。

import { MrcUpstream } from './upstream.js'

const DEFAULT_GRACE_MS = 90_000
/** 一体式扇出：serial → 上游 + 最后 config/keyframe + 客户端集合 */
export class MrcHub {
  constructor(opts = {}) {
    this.log = opts.log ?? (() => {})
    this.graceMs = Number(opts.graceMs ?? process.env.ROKID_REMOTE_MRC_GRACE_MS ?? DEFAULT_GRACE_MS)
    this.retryMs = Number(opts.retryMs ?? 800)
    this.retryMaxMs = Number(opts.retryMaxMs ?? 15_000)
    // 周期性 PLI 兜底：设备→宿主的 WebRTC 丢包/降级时，H.264 会一直花屏到下一个自然 IDR；
    // 定期请求新 IDR 让画面几秒内自愈（0 = 关闭）。
    this.keepaliveMs = Number(opts.keepaliveMs ?? process.env.ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS ?? 5_000)
    this.resolveBase = opts.resolveBase ?? (() => null)
    this.createUpstream = opts.createUpstream ?? ((base) => new MrcUpstream({ base, log: this.log }))
    // 上游 WebRTC 建连成功时回调（宿主据此立刻踢 adb 重连：投屏走 HTTP，常比 adb 先恢复）
    this.onConnected = opts.onConnected ?? (() => {})
    this.entries = new Map()
    this.disposed = false
  }

  /** 面板订阅该 serial 的 MRC 流；立即先发最近 config，再发缓存关键帧 */
  subscribe(serial, conn) {
    if (this.disposed) return null
    let entry = this.entries.get(serial)
    let created = false
    if (!entry) {
      entry = this._newEntry(serial)
      this.entries.set(serial, entry)
      created = true
    }
    this._clearTimer(entry)
    entry.clients.add(conn)
    if (created || (!entry.upstream && !entry.starting)) this._start(entry)
    if (entry.upstream && entry.upstream.connected) this._armKeepalive(entry)
    if (entry.lastConfig) this._send(conn, JSON.stringify({ type: 'config', codec: entry.lastConfig.codec }))
    // 冷启动（上游刚建、还没出过帧）：缓存关键帧就是第一帧，直接补发不会错位。
    // 热接入（流已在跑）：缓存关键帧已陈旧，补发会让客户端用旧 IDR 解后续 P 帧花屏，
    // 改为请求 PLI 让设备立刻出新 IDR；2s 内没等到才退化为缓存帧（至少出图）。
    const warm = Boolean(entry.upstream && entry.upstream.connected && entry.upstream.frameCount > 0)
    if (entry.pendingKey && !warm) {
      this._send(conn, entry.pendingKey)
    } else if (entry.pendingKey) {
      conn.freshSince = Date.now()
      this._requestKeyframe(entry)
      conn.keyFallback = setTimeout(() => {
        conn.keyFallback = null
        if (conn.readyState !== 1) return
        if (entry.keyAt >= conn.freshSince) return
        if (entry.pendingKey) this._send(conn, entry.pendingKey)
      }, 2000)
      conn.keyFallback.unref?.()
    }
    this.log(`[mrc-hub] +client serial=${serial} n=${entry.clients.size}`)
    return entry
  }

  /** 面板主动请求新关键帧（前端解码积压、跳过 delta 后立即要 IDR） */
  requestKeyframe(serial) {
    const entry = this.entries.get(serial)
    if (entry) this._requestKeyframe(entry)
  }

  /** 当前订阅该设备的 viewer 数（诊断用：多个可见窗口各一条 WS / 残留连接） */
  viewerCount(serial) {
    const entry = this.entries.get(serial)
    return entry ? entry.clients.size : 0
  }

  /** 最后一个客户端离开后进入宽限期；期内有窗口回来则直接复用上游 */
  unsubscribe(serial, conn, reason = '') {
    const entry = this.entries.get(serial)
    if (!entry) return
    if (conn.keyFallback) {
      clearTimeout(conn.keyFallback)
      conn.keyFallback = null
    }
    entry.clients.delete(conn)
    this.log(`[mrc-hub] -client serial=${serial} n=${entry.clients.size}${reason ? ' reason=' + reason : ''}`)
    if (entry.clients.size === 0 && !this.disposed) {
      // 窗口隐藏 = 用户不要后台连接：立即释放设备侧 viewer，不等宽限期。
      // 失焦/切源仍走 90s 宽限，保证切窗口秒接。
      if (reason === 'hidden') this._release(entry)
      else this._scheduleRelease(entry)
    }
  }

  async stop(serial, reason = 'mrc-released') {
    const entry = this.entries.get(serial)
    if (!entry) return
    this._clearTimer(entry)
    await this._release(entry, reason)
  }

  async dispose() {
    this.disposed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(entries.map((entry) => this._release(entry)))
  }

  _newEntry(serial) {
    return {
      serial,
      upstream: null,
      starting: false,
      state: 'idle',
      lastConfig: null,
      pendingKey: null,
      pendingKeyAt: 0,
      keyAt: 0,
      pliAt: 0,
      clients: new Set(),
      releaseTimer: null,
      retryTimer: null,
      keepaliveTimer: null,
      retryCount: 0,
    }
  }

  async _start(entry) {
    if (this.disposed || entry.starting || !entry.clients.size) return
    // 单上游不变量：已经有一路上游在跑就不再起第二条，否则两个 viewer 会在设备上
    // 互相 takeover（每 ~3s 交替一次），表现就是「两个窗口抢流」。
    if (entry.upstream) {
      if (entry.upstream.state !== 'closed') return
      entry.upstream = null
    }
    const base = this.resolveBase(entry.serial)
    if (!base) {
      this._broadcast(entry, JSON.stringify({ type: 'error', message: '设备没有可用 IP（需要 adb 走 TCP 或已回填 host）' }))
      entry.state = 'error'
      return
    }
    entry.starting = true
    entry.state = 'connecting'
    this._broadcast(entry, JSON.stringify({ type: 'state', state: 'connecting' }))
    const upstream = this.createUpstream(base)
    entry.upstream = upstream
    const current = () => entry.upstream === upstream
    upstream.on('config', (config) => {
      if (!current()) return
      entry.lastConfig = { codec: config.codec }
      this._broadcast(entry, JSON.stringify({ type: 'config', codec: config.codec }))
    })
    upstream.on('frame', (frame) => {
      if (!current()) return
      // 新客户端先只收关键帧，直到下一个 IDR，避免 delta 解不出来
      if (frame.key) {
        entry.pendingKey = frame.unit
        entry.pendingKeyAt = Date.now()
        entry.keyAt = entry.pendingKeyAt
        entry.retryCount = 0
      } else if (!entry.pendingKey) {
        return
      }
      this._broadcast(entry, frame.unit)
    })
    upstream.on('state', (state) => {
      if (!current()) return
      if (state === 'connected') {
        entry.retryCount = 0
        try {
          this.onConnected(entry.serial)
        } catch {
          /* 回调失败不影响投屏 */
        }
        // 建连后立刻要一个 IDR：设备自然关键帧很稀疏，不等 5s keepalive，重连首帧更快。
        this._requestKeyframe(entry)
        // 长跑兜底：设备编码器偶发降级/丢包时，定期请求新 IDR，几秒内自愈而不是一直花屏。
        this._armKeepalive(entry)
      }
      if (state === 'closed' || state === 'disconnected') return // closed 走下方兜底
      entry.state = state
      this._broadcast(entry, JSON.stringify({ type: 'state', state }))
    })
    upstream.on('error', (error) => {
      if (!current()) return
      this.log(`[mrc-hub] upstream error serial=${entry.serial}: ${error.message}`)
      this._broadcast(entry, JSON.stringify({ type: 'error', message: error.message }))
    })
    upstream.on('closed', () => {
      // 迟到的 closed（旧上游被接管/被替换后才触发）不能清掉当前上游，
      // 否则会触发 retry 再起一条，形成双上游互相抢占的循环。
      if (entry.upstream !== upstream) {
        upstream.stop().catch(() => {})
        return
      }
      entry.upstream = null
      upstream.stop().catch(() => {})
      if (this.disposed || entry.clients.size === 0) return
      // 上游异常断开（RTP 超时 / 设备侧重启）：在宽限期内自动重试，避免用户看到永久黑屏
      entry.state = 'retrying'
      this._broadcast(entry, JSON.stringify({ type: 'state', state: 'retrying' }))
      this._scheduleRetry(entry, true)
    })
    try {
      await upstream.start()
    } catch (error) {
      if (entry.upstream !== upstream) {
        upstream.stop().catch(() => {})
        return
      }
      entry.upstream = null
      this._broadcast(entry, JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : String(error) }))
      if (entry.clients.size) this._scheduleRetry(entry)
    } finally {
      entry.starting = false
    }
  }

  _scheduleRetry(entry, immediate = false) {
    if (entry.retryTimer || this.disposed) return
    if (!entry.clients.size) return
    this._clearTimer(entry)
    entry.retryCount += 1
    // 指数退避：0.8s → 1.6s → 3.2s → 6.4s → 12.8s（封顶 retryMaxMs）；首次断开立即重试一次，
    // 设备短暂断流（producer 切换/网络抖动）时不用等退避。
    const delay = immediate && entry.retryCount === 1
      ? 0
      : Math.min(this.retryMaxMs, this.retryMs * 2 ** Math.min(entry.retryCount - 1, 3))
    this.log(`[mrc-hub] retry serial=${entry.serial} in ${delay}ms (${entry.retryCount})`)
    entry.state = 'connecting'
    this._broadcast(entry, JSON.stringify({ type: 'state', state: 'connecting' }))
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null
      this._start(entry)
    }, delay)
    entry.retryTimer.unref?.()
  }

  _scheduleRelease(entry) {
    this._clearTimer(entry)
    this.log(`[mrc-hub] grace serial=${entry.serial} ${this.graceMs}ms`)
    entry.releaseTimer = setTimeout(() => {
      entry.releaseTimer = null
      if (entry.clients.size) return
      this._release(entry)
    }, this.graceMs)
    entry.releaseTimer.unref?.()
  }

  async _release(entry, reason = 'mrc-released') {
    this.entries.delete(entry.serial)
    if (entry.keepaliveTimer) {
      clearInterval(entry.keepaliveTimer)
      entry.keepaliveTimer = null
    }
    entry.state = 'closed'
    entry.pendingKey = null
    entry.lastConfig = null
    const upstream = entry.upstream
    entry.upstream = null
    // 只有用户显式「停止投屏」才让所有窗口进入停止态；内部重启/切换的释放不能让窗口误以为用户点了停止。
    this._broadcast(entry, JSON.stringify({ type: 'state', state: 'closed', reason }))
    for (const conn of entry.clients) {
      try {
        conn.close(1000, 'mrc-released')
      } catch {
        /* 对端已断 */
      }
    }
    entry.clients.clear()
    if (upstream) await upstream.stop().catch(() => {})
    this.log(`[mrc-hub] released serial=${entry.serial}`)
  }

  _armKeepalive(entry) {
    if (this.keepaliveMs <= 0 || entry.keepaliveTimer || this.disposed) return
    entry.keepaliveTimer = setInterval(() => {
      if (this.disposed || !this.entries.has(entry.serial) || !entry.clients.size) return
      if (entry.upstream && entry.upstream.state === 'connected') this._requestKeyframe(entry)
    }, this.keepaliveMs)
    entry.keepaliveTimer.unref?.()
  }

  _clearTimer(entry) {
    if (entry.releaseTimer) {
      clearTimeout(entry.releaseTimer)
      entry.releaseTimer = null
    }
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer)
      entry.retryTimer = null
    }
  }

  _requestKeyframe(entry) {
    const upstream = entry.upstream
    if (!upstream || typeof upstream.requestKeyframe !== 'function') return
    const now = Date.now()
    if (now - entry.pliAt < 1000) return // 1s 节流，多窗口同时接入只发一次
    entry.pliAt = now
    Promise.resolve(upstream.requestKeyframe())
      .then((sent) => {
        if (sent) this.log(`[mrc-hub] pli serial=${entry.serial}`)
      })
      .catch(() => {})
  }

  _broadcast(entry, payload) {
    for (const conn of entry.clients) this._send(conn, payload)
  }

  _send(conn, payload) {
    try {
      if (conn.readyState !== 1) return
      conn.send(payload)
    } catch {
      /* 慢客户端/已断开：丢掉这一帧即可 */
    }
  }
}
