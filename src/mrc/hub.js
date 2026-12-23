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

  /** 面板订阅该 serial 的 MRC 流；按 presence 选 active，只向 active 发帧 */
  subscribe(serial, conn, presence) {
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
    const now = Date.now()
    conn.presence = {
      visible: !presence || presence.visible !== false,
      focused: !presence || presence.focused !== false,
      since: presence && Number.isFinite(Number(presence.since)) ? Number(presence.since) : now,
      interactAt: presence && Number.isFinite(Number(presence.interactAt)) ? Number(presence.interactAt) : 0,
      order: ++entry.nextOrder,
    }
    conn.mrcRole = ''
    if (created || (!entry.upstream && !entry.starting)) this._start(entry)
    if (entry.upstream && entry.upstream.connected) this._armKeepalive(entry)
    this._selectActive(entry)
    this.log(`[mrc-hub] +client serial=${serial} n=${entry.clients.size}`)
    return entry
  }

  /** 客户端上报可见/焦点/交互时间；Hub 按 active 优先级切换并只向 active 发帧 */
  updatePresence(serial, conn, presence) {
    const entry = this.entries.get(serial)
    if (!entry || !entry.clients.has(conn)) return false
    const p = conn.presence || {}
    if (presence && presence.visible !== undefined) p.visible = presence.visible !== false
    if (presence && presence.focused !== undefined) p.focused = presence.focused === true
    if (presence && Number.isFinite(Number(presence.since))) p.since = Number(presence.since)
    if (presence && Number.isFinite(Number(presence.interactAt))) p.interactAt = Number(presence.interactAt)
    if (p.order === undefined) p.order = ++entry.nextOrder
    conn.presence = p
    this._selectActive(entry)
    // 所有客户端都不可见（例如 visible=false 后 WS 尚未断开/关闭帧丢失）：立即释放上游，不等宽限期
    const anyVisible = [...entry.clients].some(
      (client) => client.readyState === 1 && (!client.presence || client.presence.visible !== false),
    )
    if (!anyVisible && entry.clients.size > 0 && !this.disposed) {
      this._release(entry, 'hidden').catch(() => {})
    }
    return true
  }

  _pickActive(entry) {
    const candidates = []
    for (const conn of entry.clients) {
      if (!conn || conn.readyState !== 1) continue
      const p = conn.presence || {}
      if (p.visible === false) continue
      candidates.push(conn)
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => {
      const pa = a.presence || {}
      const pb = b.presence || {}
      const fa = pa.focused !== false
      const fb = pb.focused !== false
      if (fa !== fb) return fa ? -1 : 1
      if (fa && fb) {
        const ia = Number(pa.interactAt) || 0
        const ib = Number(pb.interactAt) || 0
        if (ia !== ib) return ib - ia
      }
      const sa = Number(pa.since) || 0
      const sb = Number(pb.since) || 0
      if (sa !== sb) return sa - sb
      return (Number(pa.order) || 0) - (Number(pb.order) || 0)
    })
    return candidates[0]
  }

  _selectActive(entry) {
    const next = this._pickActive(entry)
    const changed = entry.activeConn !== next
    entry.activeConn = next
    if (changed && next && next.keyFallback) {
      clearTimeout(next.keyFallback)
      next.keyFallback = null
    }
    for (const conn of entry.clients) {
      const role = conn === next ? 'active' : 'standby'
      if (conn.mrcRole === role) continue
      conn.mrcRole = role
      try {
        if (conn.readyState === 1) conn.send(JSON.stringify({ type: 'state', state: role }))
      } catch {
        /* ignore */
      }
    }
    if (changed && next) this._activateClient(entry, next)
  }

  _activateClient(entry, conn) {
    if (conn.keyFallback) {
      clearTimeout(conn.keyFallback)
      conn.keyFallback = null
    }
    // 新 active 在拿到本代新 IDR 前不得吃 delta（旧窗口重新 active 时旧解码链也可能缺参考帧）
    conn.awaitKey = true
    conn.freshSince = Date.now()
    if (entry.lastConfig) this._send(conn, JSON.stringify({ type: 'config', codec: entry.lastConfig.codec }))
    // 冷启动（新上游/还没出过帧）：缓存关键帧就是本代第一帧，可直接补发（rebuild 时缓存已清空）。
    // 热切换（流已在跑）：请求 PLI 立即出新 IDR 且不受 1s 节流限制；2s 没等到才回退缓存帧，
    // 回退前再请求一次 PLI，避免陈旧 IDR + 当前 P 帧参考链断裂。
    const warm = Boolean(entry.upstream && entry.upstream.connected && entry.upstream.frameCount > 0)
    if (warm) {
      this._requestKeyframe(entry, true)
      conn.keyFallback = setTimeout(() => {
        conn.keyFallback = null
        if (conn.readyState !== 1 || entry.activeConn !== conn) return
        if (entry.keyAt >= conn.freshSince) return
        this._requestKeyframe(entry, true)
        if (entry.pendingKey) {
          this._send(conn, entry.pendingKey)
          conn.awaitKey = false
        }
      }, 2000)
      conn.keyFallback.unref?.()
    } else if (entry.pendingKey) {
      this._send(conn, entry.pendingKey)
      conn.awaitKey = false
    }
  }

  /** 上游代际切换（closed/失败/新上游启动）：清掉上一条流的 config/关键帧缓存，重置所有客户端等新 key */
  _resetUpstreamCache(entry) {
    entry.lastConfig = null
    entry.pendingKey = null
    entry.pendingKeyAt = 0
    entry.keyAt = 0
    entry.pliAt = 0
    for (const conn of entry.clients) {
      if (conn.keyFallback) {
        clearTimeout(conn.keyFallback)
        conn.keyFallback = null
      }
      conn.awaitKey = true
      conn.freshSince = Date.now()
    }
  }

  /** 面板主动请求新关键帧（前端解码积压、跳过 delta 后立即要 IDR） */
  requestKeyframe(serial) {
    const entry = this.entries.get(serial)
    if (entry) this._requestKeyframe(entry)
  }

  /** 最后一个客户端离开后进入宽限期；期内有窗口回来则直接复用上游 */
  unsubscribe(serial, conn, reason = '') {
    const entry = this.entries.get(serial)
    if (!entry) return
    if (conn.keyFallback) {
      clearTimeout(conn.keyFallback)
      conn.keyFallback = null
    }
    const wasActive = entry.activeConn === conn
    entry.clients.delete(conn)
    if (wasActive) entry.activeConn = null
    this.log(`[mrc-hub] -client serial=${serial} n=${entry.clients.size}${reason ? ' reason=' + reason : ''}`)
    if (entry.clients.size > 0 && !this.disposed) {
      this._selectActive(entry)
      return
    }
    if (entry.clients.size === 0 && !this.disposed) {
      // 窗口隐藏 = 用户不要后台连接：立即释放设备侧 viewer，不等宽限期（无 close 帧时按 presence.visible=false 兜底）。
      // 失焦/切源仍走 90s 宽限，保证切窗口秒接。
      const hidden = reason === 'hidden' || Boolean(conn.presence && conn.presence.visible === false)
      if (hidden) this._release(entry)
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
      activeConn: null,
      nextOrder: 0,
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
    // 新上游代际：清掉上一条流的 config/关键帧缓存，避免新流 delta 用旧 pendingKey 放行或补陈旧帧
    this._resetUpstreamCache(entry)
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
      this._sendFrame(entry, frame.unit, Boolean(frame.key))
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
        // 建连后立刻要一个 IDR：设备自然关键帧很稀疏，不等 5s keepalive，重连首帧更快；
        // 新上游代际不受旧代 PLI 的 1s 节流限制。
        this._requestKeyframe(entry, true)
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
      this._resetUpstreamCache(entry)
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
      this._resetUpstreamCache(entry)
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
    entry.activeConn = null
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

  _requestKeyframe(entry, force = false) {
    const upstream = entry.upstream
    if (!upstream || typeof upstream.requestKeyframe !== 'function') return
    const now = Date.now()
    if (!force && now - entry.pliAt < 1000) return // 常规 1s 节流；active 切换/新上游首帧用 force
    entry.pliAt = now
    Promise.resolve(upstream.requestKeyframe())
      .then((sent) => {
        if (sent) this.log(`[mrc-hub] pli serial=${entry.serial}`)
      })
      .catch(() => {})
  }

  _sendFrame(entry, payload, isKey = false) {
    const conn = entry.activeConn
    if (!conn || conn.readyState !== 1) return
    if (conn.awaitKey) {
      if (!isKey) return
      conn.awaitKey = false
    }
    this._send(conn, payload)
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
