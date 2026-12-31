// Rokid Remote —— MRC 多窗口共享：宿主扮演唯一 viewer，本地 WS 扇出。
//
// 设备侧 mrc-server 只允许一个 WebRTC viewer（maxViewers=1，页载/手动会 takeover），
// 所以由宿主用 src/mrc/upstream.js 接一路 H.264（WebRTC），再以 Annex-B AU 分发给
// 本地所有面板窗口；窗口切换有 90s 宽限期，避免切源/重连时反复 takeover 黑屏。
// 窗口隐藏（后台）不再立即释放：保留上游 bgGraceMs（默认 5 分钟，可配），期间 focused
// 窗口/宿主通过租约抢占即让出，超时且无客户端才真正释放。

import { randomUUID } from 'node:crypto'
import { MrcUpstream } from './upstream.js'

const DEFAULT_GRACE_MS = 90_000
const DEFAULT_BG_GRACE_MS = 300_000
/** 一体式扇出：serial → 上游 + 最后 config/keyframe + 客户端集合 */
export class MrcHub {
  constructor(opts = {}) {
    this.log = opts.log ?? (() => {})
    this.graceMs = Number(opts.graceMs ?? process.env.ROKID_REMOTE_MRC_GRACE_MS ?? DEFAULT_GRACE_MS)
    // 窗口隐藏（后台）宽限：隐藏后不再立即释放上游，保留 bgGraceMs 后无客户端才释放；
    // 期间 focused 窗口/宿主仍按租约抢占。0 = 旧行为（隐藏立即释放）。
    this.bgGraceMs = Number(opts.bgGraceMs ?? process.env.ROKID_REMOTE_MRC_BG_GRACE_MS ?? DEFAULT_BG_GRACE_MS)
    if (!Number.isFinite(this.bgGraceMs) || this.bgGraceMs < 0) this.bgGraceMs = DEFAULT_BG_GRACE_MS
    this.retryMs = Number(opts.retryMs ?? 800)
    this.retryMaxMs = Number(opts.retryMaxMs ?? 15_000)
    // 周期性 PLI 兜底：设备→宿主的 WebRTC 丢包/降级时，H.264 会一直花屏到下一个自然 IDR；
    // 定期请求新 IDR 让画面几秒内自愈（0 = 关闭）。
    this.keepaliveMs = Number(opts.keepaliveMs ?? process.env.ROKID_REMOTE_MRC_PLI_KEEPALIVE_MS ?? 5_000)
    this.resolveBase = opts.resolveBase ?? (() => null)
    this.createUpstream = opts.createUpstream ?? ((base) => new MrcUpstream({ base, log: this.log }))
    // 上游 WebRTC 建连成功时回调（宿主据此立刻踢 adb 重连：投屏走 HTTP，常比 adb 先恢复）
    this.onConnected = opts.onConnected ?? (() => {})
    // 上游启动失败回调（服务用于识别 EHOSTUNREACH 是否为本地网络权限失效并触发 failover）
    this.onStartError = opts.onStartError ?? (() => {})
    // 可选跨宿主抢占式租约（src/lease.js）：focused 覆盖抢流、失焦保留；隐藏保留 active/租约，断开/停止让出
    this.lease = opts.lease ?? null
    this.participant = opts.participant ?? { id: `mrc:${process.pid}`, app: 'local', pid: process.pid }
    this.leaseCheckMs = Math.max(20, Number(opts.leaseCheckMs ?? 500))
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
    const clientId = presence && presence.clientId ? String(presence.clientId) : randomUUID()
    const participant =
      presence && presence.participant ? String(presence.participant) : this.participant.id
    const app = presence && presence.app ? String(presence.app) : this.participant.app
    conn.presence = {
      visible: !presence || presence.visible !== false,
      focused: !presence || presence.focused !== false,
      since: presence && Number.isFinite(Number(presence.since)) ? Number(presence.since) : now,
      interactAt: presence && Number.isFinite(Number(presence.interactAt)) ? Number(presence.interactAt) : 0,
      order: ++entry.nextOrder,
      clientId,
      app,
      pid: presence && Number(presence.pid) ? Number(presence.pid) : this.participant.pid,
    }
    // ownerId 必须由可信的 participant + clientId 推导，禁止客户端自带 ownerId 冒充其它连接/宿主
    conn.ownerId = `${participant}:${clientId}`
    conn.mrcRole = ''
    if (this.lease) {
      this._ensureLeaseTimer(entry)
      this._maybePreemptLease(entry, conn)
    }
    this._selectActive(entry)
    this._ensureStarted(entry)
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
    if (this.lease && p.focused === true) {
      // 获得焦点/最近交互 → 直接抢占租约（隐藏时的交接由 _selectActive 按可见客户端处理）
      this._maybePreemptLease(entry, conn)
    }
    this._selectActive(entry)
    this._ensureStarted(entry)
    // 所有客户端都不可见（例如 visible=false 后 WS 尚未断开/关闭帧丢失）：进入后台宽限，
    // 保留上游 bgGraceMs（期间 focused 窗口/宿主抢占即让出；0 = 立即释放）。
    const anyVisible = [...entry.clients].some(
      (client) => client.readyState === 1 && (!client.presence || client.presence.visible !== false),
    )
    if (!anyVisible && entry.clients.size > 0 && !this.disposed) {
      this._scheduleRelease(entry, this.bgGraceMs)
    }
    return true
  }

  _visibleClients(entry) {
    const candidates = []
    for (const conn of entry.clients) {
      if (!conn || conn.readyState !== 1) continue
      const p = conn.presence || {}
      if (p.visible === false) continue
      candidates.push(conn)
    }
    return candidates
  }

  _comparePresence(a, b) {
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
  }

  _focusedClients(entry) {
    return this._visibleClients(entry)
      .filter((conn) => (conn.presence || {}).focused !== false)
      .sort((a, b) => this._comparePresence(a, b))
  }

  _pickActive(entry) {
    const candidates = this._visibleClients(entry)
    if (!candidates.length) {
      // 全部窗口隐藏（后台宽限期内）：保留当前 active 连接继续收帧，切回页签即续帧，不重建解码器
      const cur = entry.activeConn
      if (cur && entry.clients.has(cur) && cur.readyState === 1) return cur
      return null
    }
    candidates.sort((a, b) => this._comparePresence(a, b))
    return candidates[0]
  }

  _claimLease(entry, conn) {
    if (!this.lease || !conn) return
    try {
      this.lease.claim(entry.serial, {
        id: conn.ownerId,
        app: (conn.presence && conn.presence.app) || this.participant.app,
        pid: (conn.presence && conn.presence.pid) || process.pid,
        clientId: (conn.presence && conn.presence.clientId) || '',
      })
    } catch (error) {
      this.log(`[mrc-hub] lease claim failed serial=${entry.serial}: ${error.message}`)
    }
  }

  /** 可见且 focused 的客户端按交互时间选最优者；若它不是当前租约 owner 则直接覆盖抢占 */
  _maybePreemptLease(entry, conn) {
    if (!this.lease || !conn) return
    const p = conn.presence || {}
    if (p.visible === false || p.focused === false) return
    const focused = this._focusedClients(entry)
    if (!focused.length) return
    const best = focused[0]
    let lease = null
    try {
      lease = this.lease.read(entry.serial)
    } catch {
      lease = null
    }
    // 已是 owner：不在这里重复写盘续租（交互/pointerdown 会很频繁），续租交给 leaseTick 心跳
    if (lease && lease.owner && lease.owner.id === best.ownerId) return
    this._claimLease(entry, best)
  }

  _releaseLocalLease(entry) {
    if (!this.lease) return
    try {
      const lease = this.lease.read(entry.serial)
      if (!lease || !lease.owner) return
      const known = [...entry.clients].some((conn) => conn && conn.ownerId === lease.owner.id)
      if (known) this.lease.release(entry.serial, lease.owner.id)
    } catch {
      /* ignore */
    }
  }

  _ensureLeaseTimer(entry) {
    if (!this.lease || entry.leaseTimer || this.disposed) return
    entry.leaseTimer = setInterval(() => this._leaseTick(entry), this.leaseCheckMs)
    entry.leaseTimer.unref?.()
  }

  _clearLeaseTimer(entry) {
    if (entry.leaseTimer) {
      clearInterval(entry.leaseTimer)
      entry.leaseTimer = null
    }
  }

  _leaseTick(entry) {
    if (this.disposed || this.entries.get(entry.serial) !== entry) return
    let lease = null
    try {
      lease = this.lease.read(entry.serial)
    } catch {
      return
    }
    if (entry.clients.size === 0) {
      // 零客户端宽限期仍可能保留上游：外部宿主抢到租约时必须立即释放，避免设备双 viewer 互踢
      if (lease && lease.owner) {
        if (entry.upstream || entry.starting) this._release(entry, 'lease-lost').catch(() => {})
        else this._clearLeaseTimer(entry)
      }
      return
    }
    const conn = entry.activeConn
    if (lease && lease.owner && lease.owner.id) {
      const known = [...entry.clients].find((c) => c && c.ownerId === lease.owner.id)
      if (known && known.readyState === 1 && (known.presence || {}).visible !== false) {
        if (known !== conn) {
          this._selectActive(entry)
          this._ensureStarted(entry)
        } else {
          try {
            if (!this.lease.renew(entry.serial, lease.owner.id)) this._selectActive(entry)
          } catch {
            /* ignore */
          }
          // 上游可能在上一次抢占/启动悬挂中被清掉：owner 仍是本地 active 时补起
          if (!entry.upstream && !entry.starting) this._ensureStarted(entry)
        }
      } else if (known) {
        if (known === conn && known.readyState === 1 && !this._visibleClients(entry).length) {
          // 全部窗口隐藏（后台宽限）：owner 仍是本地 active - 续租并保持 active，不降 standby
          try {
            if (!this.lease.renew(entry.serial, lease.owner.id)) this._selectActive(entry)
          } catch {
            /* ignore */
          }
          if (!entry.upstream && !entry.starting) this._ensureStarted(entry)
        } else {
          // owner 连接还在但不可见：释放/交接
          this._selectActive(entry)
          this._ensureStarted(entry)
        }
      } else if (conn || entry.upstream) {
        // 外部宿主通过租约抢走：让出上游，保持窗口连接 standby
        this._selectActive(entry)
      }
      return
    }
    // 无有效租约：本地重新选 active 并补 claim
    if (!conn) this._selectActive(entry)
    if (entry.activeConn) {
      try {
        const owned = this.lease.read(entry.serial)
        if (!owned || !owned.owner || owned.owner.id !== entry.activeConn.ownerId) {
          this._claimLease(entry, entry.activeConn)
        }
      } catch {
        /* ignore */
      }
    }
    this._ensureStarted(entry)
  }

  /** 外部租约持有设备流：停本地上游、清缓存，客户端保持 WS 收 standby */
  _suspendForLease(entry) {
    this._clearTimer(entry)
    if (entry.keepaliveTimer) {
      clearInterval(entry.keepaliveTimer)
      entry.keepaliveTimer = null
    }
    // 作废在途 _start（含 upstream.start() 悬挂）：其 finally 不再覆盖 starting 或补起上游
    entry.startRun = (entry.startRun || 0) + 1
    entry.starting = false
    const upstream = entry.upstream
    entry.upstream = null
    entry.state = 'standby'
    if (upstream || entry.lastConfig || entry.pendingKey) this._resetUpstreamCache(entry)
    if (upstream) upstream.stop().catch(() => {})
  }

  _applyActive(entry, next) {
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

  _selectActive(entry) {
    if (!this.lease) {
      this._applyActive(entry, this._pickActive(entry))
      return
    }
    const visible = this._visibleClients(entry)
    let lease = null
    try {
      lease = this.lease.read(entry.serial)
    } catch {
      lease = null
    }
    // 全部窗口隐藏（后台宽限 5 分钟）：保留当前 active 连接与租约，切回页签不重建解码器；
    // 一旦租约被外部宿主抢走（owner 非本地）仍走下面逻辑让出（standby + suspendForLease）。
    if (!visible.length) {
      const keeper = entry.activeConn
      const ownerId = lease && lease.owner && lease.owner.id
      const ownerLocal = !ownerId || [...entry.clients].some((c) => c && c.ownerId === ownerId)
      if (keeper && entry.clients.has(keeper) && keeper.readyState === 1 && ownerLocal) {
        if (ownerId !== keeper.ownerId) this._claimLease(entry, keeper)
        return
      }
    }
    let next = null
    if (lease && lease.owner && lease.owner.id) {
      const known = [...entry.clients].find((c) => c && c.ownerId === lease.owner.id)
      if (known && known.readyState === 1 && (known.presence || {}).visible !== false) {
        next = known
      } else if (known) {
        // 本地 owner 已不可见/断开：释放陈旧租约，让剩余可见客户端接手
        try {
          this.lease.release(entry.serial, lease.owner.id)
        } catch {
          /* ignore */
        }
        lease = null
      } else {
        // 外部 owner：不抢、不起上游，本地全部 standby
        this._applyActive(entry, null)
        this._suspendForLease(entry)
        return
      }
    }
    if (!next) {
      const focused = this._focusedClients(entry)
      const candidates = [...visible].sort((a, b) => this._comparePresence(a, b))
      next = focused[0] || candidates[0] || null
      if (next) this._claimLease(entry, next)
    }
    this._applyActive(entry, next)
  }

  _ensureStarted(entry) {
    if (this.disposed || !entry.clients.size) return
    if (entry.upstream || entry.starting) {
      if (entry.upstream && entry.upstream.connected) this._armKeepalive(entry)
      return
    }
    if (this.lease && !entry.activeConn) return
    this._start(entry)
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
    if (this.lease) {
      try {
        const lease = this.lease.read(entry.serial)
        if (lease && lease.owner && lease.owner.id === conn.ownerId) {
          this.lease.release(entry.serial, conn.ownerId)
        }
      } catch {
        /* ignore */
      }
    }
    entry.clients.delete(conn)
    if (wasActive) entry.activeConn = null
    this.log(`[mrc-hub] -client serial=${serial} n=${entry.clients.size}${reason ? ' reason=' + reason : ''}`)
    if (entry.clients.size > 0 && !this.disposed) {
      this._selectActive(entry)
      this._ensureStarted(entry)
      return
    }
    if (entry.clients.size === 0 && !this.disposed) {
      // 宽限期若仍保留上游，保留租约定时器监测外部抢占；无上游才清掉
      if (!(this.lease && entry.upstream)) this._clearLeaseTimer(entry)
      // 保持 WS 的隐藏只上报 presence.visible=false，由 _selectActive 保留 active/租约；
      // 此处 WS 已断开时租约已释放，仅让上游进入后台宽限 bgGraceMs（默认 5 分钟），
      // 期间 focused 窗口/宿主抢占租约即让出；0 = 立即释放。
      // 失焦/切源仍走 90s 宽限期，保证切窗口秒接。
      const hidden = reason === 'hidden' || Boolean(conn.presence && conn.presence.visible === false)
      if (hidden) this._scheduleRelease(entry, this.bgGraceMs)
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
      leaseTimer: null,
      startRun: 0,
      retryCount: 0,
    }
  }

  async _start(entry) {
    if (this.disposed || entry.starting || !entry.clients.size) return
    if (this.lease) {
      // 没有本地 active 或租约属于外部宿主时不得建上游（设备 maxViewers=1）
      if (!entry.activeConn) return
      let lease = null
      try {
        lease = this.lease.read(entry.serial)
      } catch {
        lease = null
      }
      if (lease && lease.owner && lease.owner.id !== entry.activeConn.ownerId) return
    }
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
    const run = ++entry.startRun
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
      try {
        this.onStartError(entry.serial, error)
      } catch {
        /* 回调失败不影响重试 */
      }
      if (entry.clients.size) this._scheduleRetry(entry)
    } finally {
      if (entry.startRun === run) {
        entry.starting = false
        // 启动期间若状态变化导致没有上游且没有待执行的失败重试，落地后按最新状态补起（防 active 无流）
        if (
          !this.disposed &&
          entry.clients.size &&
          entry.activeConn &&
          !entry.upstream &&
          !entry.retryTimer &&
          !entry.releaseTimer
        ) {
          this._ensureStarted(entry)
        }
      }
    }
  }

  _scheduleRetry(entry, immediate = false) {
    if (entry.retryTimer || this.disposed || this.entries.get(entry.serial) !== entry) return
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
      if (this.disposed || this.entries.get(entry.serial) !== entry) return
      this._start(entry)
    }, delay)
    entry.retryTimer.unref?.()
  }

  _scheduleRelease(entry, delayMs = this.graceMs) {
    this._clearTimer(entry)
    const delay = Number.isFinite(Number(delayMs)) && Number(delayMs) >= 0 ? Number(delayMs) : this.graceMs
    if (delay <= 0) {
      this._release(entry).catch(() => {})
      return
    }
    this.log(`[mrc-hub] grace serial=${entry.serial} ${delay}ms`)
    entry.releaseTimer = setTimeout(() => {
      entry.releaseTimer = null
      if (this.disposed || this.entries.get(entry.serial) !== entry) return
      // 宽限到期：仍有可见/新订阅客户端则不动（订阅时也已清定时器）；只剩隐藏客户端（后台宽限）
      // 或没有客户端 → 才真正释放。
      const anyVisible = [...entry.clients].some(
        (client) => client.readyState === 1 && (!client.presence || client.presence.visible !== false),
      )
      if (anyVisible) return
      this._release(entry)
    }, delay)
    entry.releaseTimer.unref?.()
  }

  async _release(entry, reason = 'mrc-released') {
    // 宽限期/重试 timer 必须先清掉：否则旧 entry 的 grace 回调晚到可能删掉同 serial 的新 entry
    this._clearTimer(entry)
    if (this.entries.get(entry.serial) === entry) this.entries.delete(entry.serial)
    entry.startRun = (entry.startRun || 0) + 1
    entry.starting = false
    this._clearLeaseTimer(entry)
    this._releaseLocalLease(entry)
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
