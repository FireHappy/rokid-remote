// Rokid Remote —— scrcpy 会话中枢
//
// 一个设备一条 ScrcpySession；多个页签/客户端共享同一条流（多播，不各开一路）。
// 客户端连上先收一条 config 文本帧，之后是二进制帧：[1 字节 key 标记][Annex-B access unit]。
// 客户端上行只收 JSON 文本：{ type: 'touch', action: 'down'|'move'|'up', x, y }。
//
// active/standby 模式（传入 lease 或 activeArbitration=true）：
//   同 MRC 一样按 presence（visible/focused/since/interactAt）选唯一 active 并写抢占式租约；
//   只有 active 收帧，其它客户端保持 WS 等 state:standby；失焦保留、隐藏进入后台宽限
//   （保留会话 bgGraceMs 默认 5 分钟，期间被 focused 抢占即让出），其余断开按 idleStopMs 收尾。

import { randomUUID } from 'node:crypto'
import { ScrcpySession } from './session.js'

const IDLE_STOP_MS = 20_000
// 窗口隐藏（后台）宽限：保留会话 bgGraceMs 后再无客户端才停（期间 focused 抢占即让出）
const BG_GRACE_MS = 300_000
// Display id 会动态变化（HDMI 眼镜屏插拔、应用场景切换）：定期重新解析，
// 目标屏变了就重开会话，免得多看几秒旧屏/黑屏。
const RECONCILE_MS = 3_000
const DISPLAY_SWITCH_STREAK = 2

export class ScrcpyHub {
  constructor(options = {}) {
    this.options = options
    this.log = options.log || (() => {})
    this.entries = new Map()
    this.disposed = false
    this.reconcileTimer = null
    this.reconcileMs = Number(options.reconcileMs) || RECONCILE_MS
    this.idleStopMs = Number(options.idleStopMs) > 0 ? Number(options.idleStopMs) : IDLE_STOP_MS
    // 窗口隐藏（后台）宽限：0 = 旧行为（隐藏立即停会话）
    const rawBgGrace = options.bgGraceMs ?? process.env.ROKID_REMOTE_SCRCPY_BG_GRACE_MS
    this.bgGraceMs =
      Number.isFinite(Number(rawBgGrace)) && Number(rawBgGrace) >= 0 ? Number(rawBgGrace) : BG_GRACE_MS
    // 同一设备最多 N 个客户端（页签）：多余的老连接会被踢掉，避免 N 份解码把 host/设备拖慢
    // 默认不限（0）：多窗口各自解码，收益是永不互踢；需要限流时显式传 maxClients 或 ROKID_REMOTE_MAX_CLIENTS
    this.maxClients = options.maxClients === 0 ? 0 : Number(options.maxClients) || 0
    // 设备流规范 key：同设备不同 serial 写法（如 IP:port）合并到同一会话，避免重复上游
    this.keyFor = typeof options.keyFor === 'function' ? options.keyFor : (serial) => serial
    // 兼容/测试可注入会话实现
    this.createSession = typeof options.createSession === 'function' ? options.createSession : null
    this.cleanupStale = options.cleanupStale === true
    // 跨宿主抢占式租约（src/lease.js 复用同一实现，按设备落盘）
    this.lease = options.lease ?? null
    this.participant = options.participant ?? { id: `scrcpy:${process.pid}`, app: 'local', pid: process.pid }
    this.leaseCheckMs = Math.max(20, Number(options.leaseCheckMs ?? 500))
    this.activeArbitration = Boolean(options.activeArbitration)
  }

  get activeMode() {
    return Boolean(this.lease) || this.activeArbitration
  }

  _key(serial) {
    const raw = String(serial || '').trim()
    return String(this.keyFor(raw) || raw)
  }

  _isOpen(conn) {
    return Boolean(conn && !conn.closed && (conn.readyState === undefined || conn.readyState === 1))
  }

  _entry(serial) {
    const key = this._key(serial)
    let entry = this.entries.get(key)
    if (!entry) {
      entry = {
        serial: String(serial || '').trim(),
        key,
        session: null,
        clients: new Set(),
        pending: null,
        chain: null,
        idleTimer: null,
        frames: 0,
        displayStreak: 0,
        activeConn: null,
        nextOrder: 0,
        leaseTimer: null,
        restartTimer: null,
        restartFails: 0,
        sessionKey: '',
        lastConfig: null,
        lastDisplayId: null,
        startPromise: null,
        stopPromise: null,
      }
      this.entries.set(key, entry)
    }
    return entry
  }

  /**
   * 动态解析目标 display：调用方（插件层）注入 resolveDisplayId 后生效。
   * 返回值可以是 id（数字），也可以是 { displayId, displays }，便于按屏幕尺寸决定裁剪。
   */
  async _resolveDisplay(serial, sessionKey) {
    if (typeof this.options.resolveDisplayId !== 'function') return undefined
    try {
      return await this.options.resolveDisplayId(serial, sessionKey)
    } catch (error) {
      this.log('[scrcpy] 解析 display 失败：' + (error instanceof Error ? error.message : String(error)))
      return undefined
    }
  }

  /** 眼镜屏（3840×1200）是左右眼并排的立体画面，默认只编码左眼，延迟随之减半 */
  _cropFor(displayId) {
    if (this.options.crop === '' || this.options.crop === false) return ''
    if (typeof this.options.crop === 'string' && this.options.crop) return this.options.crop
    const display = (this.options.displays || []).find((item) => item && item.id === displayId)
    if (display && display.width === 3840 && display.height === 1200) return '1920:1200:0:0'
    return ''
  }

  /**
   * SPS/PPS 起始码 NAL（不含 VCL）。scrcpy 只在流开头带一次 SPS/PPS；晚加入的客户端
   * 必须把参数集并进它收到的第一个关键帧（不能单独发一包：浏览器解只带参数集的
   * chunk 会报 "A key frame is required"，而只给旧关键帧又缺参考帧）。
   */
  _codecParams(session) {
    const sps = session && session.sps
    const pps = session && session.pps
    if (!sps || !pps) return null
    return Buffer.concat([sps, pps])
  }

  _unitHasSps(unit) {
    for (let i = 0; i + 4 < unit.length; i += 1) {
      if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && (unit[i + 3] & 0x1f) === 7) return true
    }
    return false
  }

  _leaseOwnerId(serial) {
    if (!this.lease) return ''
    try {
      const lease = this.lease.read(serial)
      return lease && lease.owner && lease.owner.id ? String(lease.owner.id) : ''
    } catch {
      return ''
    }
  }

  _canStart(entry) {
    if (!this.activeMode) return true
    if (!entry.activeConn) return false
    if (!this.lease) return true
    const ownerId = this._leaseOwnerId(entry.key)
    return !ownerId || ownerId === entry.activeConn.ownerId
  }

  /**
   * 取得（必要时启动）某设备的会话；同一设备的调用串行化。
   * 并发 ensure（多个面板同时重连）如果各自起会话：后一个的「清理残留 server」
   * 会 kill 掉先一个（exit 137），两次 push 还会截断同一个 jar，server 启动时
   * ClassNotFoundException / abort（exit 134），表现就是反复重连。
   */
  ensure(serial, overrides = {}) {
    const raw = String(serial || '').trim()
    const entry = this._entry(raw)
    // 会话未在跑时更新为本次最新 raw serial：首个别名失效/端口变化后，后续可达别名能接管
    if (raw && (!entry.session || !entry.session.running)) entry.serial = raw
    const run = () => this._ensureOnce(entry, entry.serial, overrides)
    const next = entry.chain ? entry.chain.then(run, run) : run()
    entry.chain = next.then(() => undefined, () => undefined)
    return next
  }

  async _ensureOnce(entry, serial, overrides = {}) {
    if (this.disposed) return null
    if (!this._canStart(entry)) return entry.session
    const explicitDisplay =
      Number.isInteger(overrides.displayId) && overrides.displayId >= 0 ? overrides.displayId : null
    // 即使调用方显式给了 displayId，也要解析一次屏幕列表：裁剪参数（crop）靠屏幕尺寸决定。
    // 之前显式路径直接跳过解析 → _cropFor 拿到空列表 → 3840×1200 眼镜屏按全宽编码，
    // 像素翻倍、码率翻倍，编码/传输/解码每一环都更慢。
    const sessionKey = overrides.sessionKey || entry.sessionKey || ''
    const resolved = await this._resolveDisplay(serial, sessionKey)
    const resolvedId =
      resolved && typeof resolved === 'object' ? resolved.displayId : resolved
    if (resolved && typeof resolved === 'object' && Array.isArray(resolved.displays)) {
      this.options.displays = resolved.displays
    }
    const wantedDisplay =
      explicitDisplay !== null ? explicitDisplay : resolvedId ?? this.options.displayId
    if (entry.session && entry.session.running) {
      // display_id 是连接参数：目标屏幕变了就必须重开会话，否则永远停在旧屏
      if (wantedDisplay !== undefined && wantedDisplay !== null && entry.session.displayId !== wantedDisplay) {
        const previous = entry.session
        entry.session = null
        entry.lastConfig = null
        await previous.stop().catch(() => {})
      } else {
        return entry.session
      }
    }
    // 已结束（server 被杀 / 视频断开）的旧会话必须先释放监听端口与 forward，
    // 否则新会话换端口重连后，旧端口一直 LISTEN，越积越多（长期耗尽描述符、偶发撞端口）。
    if (entry.session) {
      const previous = entry.session
      entry.session = null
      entry.lastConfig = null
      this.log('[scrcpy] 释放已结束的旧会话（released stale session）')
      await previous.stop().catch(() => {})
    }
    if (entry.stopPromise) await entry.stopPromise.catch(() => {})
    if (this.disposed || !this._canStart(entry)) return null
    let transport = this.options.transport || 'adb'
    if (typeof this.options.resolveTransport === 'function') {
      try {
        transport = (await this.options.resolveTransport(serial, sessionKey)) || transport
      } catch {
        /* 读配置失败按默认走 */
      }
    }
    if (this.disposed || !this._canStart(entry)) return null
    const sessionOptions = {
      serial,
      transport,
      tcpHost: this.options.tcpHost,
      adbBin: this.options.adbBin,
      serverJar: this.options.serverJar,
      serverVersion: this.options.serverVersion,
      maxSize: overrides.maxSize || this.options.maxSize,
      bitRate: overrides.bitRate || this.options.bitRate,
      maxFps: overrides.maxFps || this.options.maxFps,
      crop: overrides.crop || this.options.crop || this._cropFor(wantedDisplay),
      displayId: wantedDisplay,
      cleanupStale: this.cleanupStale,
      log: this.log,
    }
    const session = this.createSession
      ? this.createSession(sessionOptions)
      : new ScrcpySession(sessionOptions)
    entry.lastDisplayId = wantedDisplay

    const sendConfig = (conn, config) => {
      if (!this._isOpen(conn)) return
      try {
        conn.text(JSON.stringify({ type: 'config', ...config }))
        conn.needsConfig = false
        // 新会话/display 重开的 config 后必须等本代关键帧，避免旧会话已收过 key 的 active 放行新会话 delta
        conn.needsParams = true
      } catch {
        /* 对端已断 */
      }
    }
    const configOf = (s) => ({
      codec: s.codec,
      width: s.width,
      height: s.height,
      deviceName: s.deviceName,
      cropped: Boolean(s.crop),
      state: s.state,
    })
    const sendConfigToActive = (config) => {
      const target = entry.activeConn
      if (!target) return
      sendConfig(target, config)
    }

    session.on('config', (config) => {
      entry.lastConfig = config
      if (this.activeMode) {
        sendConfigToActive(config)
      } else {
        this._broadcast(entry, 'text', JSON.stringify({ type: 'config', ...config }))
      }
    })
    session.on('frame', ({ unit, key }) => {
      entry.frames += 1
      const payload = Buffer.allocUnsafe(unit.length + 1)
      payload[0] = key ? 1 : 0
      unit.copy(payload, 1)
      if (this.activeMode) {
        const target = entry.activeConn
        if (!target || !this._isOpen(target)) return
        // 新 active/重连恢复必须等关键帧，先到的 delta 参考帧不完整，直接丢弃
        if (!key && target.needsParams) return
        this._sendFrame(entry, target, payload, key)
      } else {
        this._broadcast(entry, 'binary', payload)
      }
    })
    session.on('error', (error) => {
      this.log('[scrcpy] ' + (error instanceof Error ? error.message : String(error)))
      this._broadcast(entry, 'text', JSON.stringify({ type: 'error', message: String(error && error.message || error) }))
    })
    session.on('end', (info) => {
      const reason = info && info.reason
      // 已被替换 / 静默停止的旧会话（refresh 的 reset、切屏时的旧会话）：不再广播 end，
      // 也不触发自动重启——新会话已经（或即将由调用方）接上，旧会话收尾不能干扰它。
      if (entry.session !== session) return
      this._broadcast(entry, 'text', JSON.stringify({ type: 'end', reason }))
      entry.session = null
      entry.lastConfig = null
      if (this.disposed) return
      // 新会话从新的 IDR 开始：旧客户端需要再收一次 SPS/PPS 才能解码
      for (const conn of entry.clients) conn.needsParams = true
      if (!entry.clients.size) return
      if (reason === 'stopped' || reason === 'plugin-unload') return
      if (this.activeMode && !this._canStart(entry)) return
      // 意外结束（adb 掉线、server 崩溃、视频 socket 断开）：带退避自动重启会话，
      // 页面不用手动刷新，也不会因为「流已结束」一直黑着。
      this.log('[scrcpy] 会话意外结束（' + (reason || 'unknown') + '），自动重启会话')
      this._scheduleRestart(entry, session.displayId)
    })

    entry.session = session
    entry.frames = 0
    try {
      await session.start()
      if (this.activeMode && !this._canStart(entry)) {
        if (entry.session === session) {
          entry.session = null
          entry.lastConfig = null
        }
        await session.stop({ silent: true }).catch(() => {})
        return null
      }
      return session
    } catch (error) {
      if (entry.session === session) entry.session = null
      entry.lastConfig = null
      // 无客户端时清理失败 entry，避免过期别名残留阻塞同 key 后续请求
      if (!entry.clients.size && this.entries.get(entry.key) === entry) this.entries.delete(entry.key)
      throw error
    }
  }

  /** 启动 Display 跟随定时器（有会话在跑才会真的重开） */
  _scheduleReconcile() {
    if (this.reconcileTimer || this.disposed) return
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null
      this._reconcileTick()
        .catch((error) => this.log('[scrcpy] display 跟随失败：' + (error instanceof Error ? error.message : String(error))))
        .finally(() => this._scheduleReconcile())
    }, this.reconcileMs)
    if (this.reconcileTimer.unref) this.reconcileTimer.unref()
  }

  /**
   * Display 会动态变化：每隔几秒重新解析目标屏。连续两次指向新屏才切换，
   * 避免插拔瞬间的抖动把会话反复重开。
   */
  async _reconcileTick() {
    if (this.disposed) return
    for (const entry of this.entries.values()) {
      if (!entry.clients.size) continue
      const session = entry.session
      if (!session || !session.running) {
        entry.displayStreak = 0
        continue
      }
      const resolved = await this._resolveDisplay(entry.serial, entry.sessionKey)
      // await 期间可能 stop/隐藏 suspend/display 重开：旧 entry/session 已失效就跳过
      if (this.disposed || this.entries.get(entry.key) !== entry || entry.session !== session || !session.running || !entry.clients.size) {
        entry.displayStreak = 0
        continue
      }
      // resolveDisplayId 允许返回 id，也允许返回 { displayId, displays }；
      // 统一取出 id 再比较，否则对象与数字永远不相等，会每 6s 重开一次会话。
      const wanted = resolved && typeof resolved === 'object' ? resolved.displayId : resolved
      if (wanted === undefined || wanted === null) {
        entry.displayStreak = 0
        continue
      }
      const wantedId = Number(wanted)
      if (session.displayId !== null && session.displayId !== undefined && Number(session.displayId) === wantedId) {
        entry.displayStreak = 0
        continue
      }
      entry.displayStreak += 1
      if (entry.displayStreak < DISPLAY_SWITCH_STREAK) continue
      entry.displayStreak = 0
      this.log(`[scrcpy] display ${session.displayId} → ${wanted}，重开会话`)
      const previous = entry.session
      if (!previous) continue
      entry.session = null
      entry.lastConfig = null
      entry.frames = 0
      await previous.stop().catch(() => {})
      if (this.disposed || this.entries.get(entry.key) !== entry || !entry.clients.size) continue
      try {
        await this.ensure(entry.serial, { displayId: wantedId, ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}) })
      } catch (error) {
        this.log('[scrcpy] 切换 display 失败：' + (error instanceof Error ? error.message : String(error)))
      }
    }
  }

  // ── active / standby 仲裁（传 lease 或 activeArbitration=true 时启用）────────────

  _initPresence(entry, conn, overrides = {}) {
    const raw = overrides && overrides.presence ? overrides.presence : overrides || {}
    const now = Date.now()
    const clientId = raw.clientId ? String(raw.clientId) : randomUUID()
    const participant = raw.participant ? String(raw.participant) : this.participant.id
    const app = raw.app ? String(raw.app) : this.participant.app
    conn.presence = {
      visible: raw.visible !== false,
      focused: raw.focused !== false,
      since: Number.isFinite(Number(raw.since)) ? Number(raw.since) : now,
      interactAt: Number.isFinite(Number(raw.interactAt)) ? Number(raw.interactAt) : 0,
      order: ++entry.nextOrder,
      clientId,
      app,
      pid: raw.pid ? Number(raw.pid) : this.participant.pid,
    }
    conn.ownerId = `${participant}:${clientId}`
    conn.scrcpyRole = ''
    conn.needsConfig = true
    conn.needsParams = true
  }

  _visibleClients(entry) {
    const candidates = []
    for (const conn of entry.clients) {
      if (!this._isOpen(conn)) continue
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
    const focused = candidates.filter((conn) => (conn.presence || {}).focused !== false)
    const pool = focused.length ? focused : candidates
    pool.sort((a, b) => this._comparePresence(a, b))
    return pool[0] || null
  }

  _claimLease(entry, conn) {
    if (!this.lease || !conn) return
    try {
      this.lease.claim(entry.key, {
        id: conn.ownerId,
        app: (conn.presence && conn.presence.app) || this.participant.app,
        pid: (conn.presence && conn.presence.pid) || process.pid,
        clientId: (conn.presence && conn.presence.clientId) || '',
      })
    } catch (error) {
      this.log(`[scrcpy] lease claim failed serial=${entry.serial}: ${error.message}`)
    }
  }

  _maybePreemptLease(entry, conn) {
    if (!this.lease || !conn) return
    const p = conn.presence || {}
    if (p.visible === false || p.focused === false) return
    const focused = this._focusedClients(entry)
    if (!focused.length) return
    const best = focused[0]
    const lease = this.lease.read(entry.key)
    if (lease && lease.owner && lease.owner.id === best.ownerId) return
    this._claimLease(entry, best)
  }

  _releaseLocalLease(entry) {
    if (!this.lease) return
    try {
      const lease = this.lease.read(entry.key)
      if (!lease || !lease.owner) return
      const known = [...entry.clients].some((conn) => conn && conn.ownerId === lease.owner.id)
      if (known) this.lease.release(entry.key, lease.owner.id)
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
    if (this.disposed || !this.lease || this.entries.get(entry.key) !== entry) return
    let lease = null
    try {
      lease = this.lease.read(entry.key)
    } catch {
      return
    }
    if (entry.clients.size === 0) {
      if (lease && lease.owner) {
        if (entry.session) {
          // 后台宽限期间被外部 focused 宿主抢占：立即停会话让出，且没有窗口可留 → 清掉 entry
          this._applyActive(entry, null)
          this._clearLeaseTimer(entry)
          this._suspendForLease(entry)
          if (this.entries.get(entry.key) === entry && !entry.clients.size && !entry.session) {
            this.entries.delete(entry.key)
          }
        } else {
          this._clearLeaseTimer(entry)
        }
      } else if (!entry.session) {
        this._clearLeaseTimer(entry)
      }
      return
    }
    const conn = entry.activeConn
    if (lease && lease.owner && lease.owner.id) {
      const known = [...entry.clients].find((c) => c && c.ownerId === lease.owner.id)
      if (known && this._isOpen(known) && (known.presence || {}).visible !== false) {
        if (known !== conn) {
          this._selectActive(entry)
          this._ensureStarted(entry)
        } else {
          try {
            if (!this.lease.renew(entry.key, lease.owner.id)) this._selectActive(entry)
          } catch {
            /* ignore */
          }
          if ((!entry.session || !entry.session.running) && !entry.startPromise) this._ensureStarted(entry)
        }
      } else if (known) {
        if (known === conn && known.readyState === 1 && !this._visibleClients(entry).length) {
          // 全部窗口隐藏（后台宽限）：owner 仍是本地 active - 续租并保持 active，不降 standby
          try {
            if (!this.lease.renew(entry.key, lease.owner.id)) this._selectActive(entry)
          } catch {
            /* ignore */
          }
          if ((!entry.session || !entry.session.running) && !entry.startPromise) this._ensureStarted(entry)
        } else {
          this._selectActive(entry)
          this._ensureStarted(entry)
        }
      } else if (conn || entry.session) {
        // 外部宿主抢走租约：让出并停本地会话，本地客户端保持 standby
        this._selectActive(entry)
      }
      return
    }
    if (!conn) this._selectActive(entry)
    if (entry.activeConn) {
      const owned = this._leaseOwnerId(entry.key)
      if (!owned || owned !== entry.activeConn.ownerId) this._claimLease(entry, entry.activeConn)
    }
    this._ensureStarted(entry)
  }

  _stopEntrySession(entry, session, opts = { silent: true }) {
    if (!session) return null
    const job = Promise.resolve()
      .then(() => session.stop(opts))
      .catch(() => {})
      .finally(() => {
        if (entry.stopPromise === job) entry.stopPromise = null
      })
    entry.stopPromise = job
    return job
  }

  async _releaseActiveSession(entry) {
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = null
    }
    entry.restartFails = 0
    const session = entry.session
    entry.session = null
    entry.lastConfig = null
    entry.startPromise = null
    await this._stopEntrySession(entry, session, { silent: true })
  }

  _suspendForLease(entry) {
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = null
    }
    entry.restartFails = 0
    const session = entry.session
    entry.session = null
    entry.lastConfig = null
    entry.startPromise = null
    this._stopEntrySession(entry, session, { silent: true })
  }

  /**
   * 后台宽限：窗口隐藏（或全部客户端不可见）后保留会话 bgGraceMs，期间被 focused 抢占由
   * _leaseTick/_suspendForLease 立即让出；倒计时到期且仍无客户端才停会话并删 entry。
   * 复用 idleTimer 字段：addClient/stop/removeClient 本就会清它。
   */
  /**
   * 后台宽限到期的「停会话」动作：只停 scrcpy 会话，**保留 entry 与仍在的隐藏 WS 连接**。
   * 隐藏窗口只发 presence 不关 WS（lib/client.js stream effect），保留 entry 后窗口重新可见时
   * updatePresence(visible=true) → _selectActive → _ensureStarted 即可重新起会话；
   * 若到期时已没有任何客户端（WS 早断了）才删 entry。绝不能只删 entry 不通知客户端，否则
   * 客户端停在 standby 且不会再发 open，界面永久卡住。
   */
  _stopSessionForBackground(entry) {
    this._clearLeaseTimer(entry)
    this._releaseActiveSession(entry).catch(() => {})
    if (this.entries.get(entry.key) === entry && !entry.clients.size && !entry.session) {
      this.entries.delete(entry.key)
    }
  }

  _scheduleBackgroundRelease(entry) {
    if (this.disposed) return
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    if (!(this.bgGraceMs > 0)) {
      this._stopSessionForBackground(entry)
      return
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null
      if (this.disposed) return
      const anyVisible = [...entry.clients].some(
        (client) => this._isOpen(client) && (!client.presence || client.presence.visible !== false),
      )
      if (anyVisible) return
      this._stopSessionForBackground(entry)
    }, this.bgGraceMs)
    entry.idleTimer.unref && entry.idleTimer.unref()
  }

  _sendConfigToConn(entry, conn, config) {
    if (!this._isOpen(conn)) return
    try {
      conn.text(JSON.stringify({ type: 'config', ...config }))
      conn.needsConfig = false
      conn.needsParams = true
    } catch {
      /* 对端已断 */
    }
  }

  _configFromSession(session) {
    if (!session) return null
    return {
      codec: session.codec,
      width: session.width,
      height: session.height,
      deviceName: session.deviceName,
      cropped: Boolean(session.crop),
      state: session.state,
    }
  }

  _applyActive(entry, next) {
    const changed = entry.activeConn !== next
    entry.activeConn = next
    for (const conn of entry.clients) {
      const role = conn === next ? 'active' : 'standby'
      if (conn.scrcpyRole === role) continue
      conn.scrcpyRole = role
      try {
        if (this._isOpen(conn)) conn.text(JSON.stringify({ type: 'state', state: role }))
      } catch {
        /* ignore */
      }
    }
    if (changed && next) {
      next.needsParams = true
      if (entry.session && entry.session.running) {
        this._sendConfigToConn(entry, next, entry.lastConfig || this._configFromSession(entry.session))
      } else {
        next.needsConfig = true
      }
    }
  }

  _selectActive(entry) {
    if (!this.activeMode) return
    const visible = this._visibleClients(entry)
    let lease = null
    if (this.lease) {
      try {
        lease = this.lease.read(entry.key)
      } catch {
        lease = null
      }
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
      if (known && this._isOpen(known) && (known.presence || {}).visible !== false) {
        next = known
      } else if (known) {
        try {
          this.lease.release(entry.key, lease.owner.id)
        } catch {
          /* ignore */
        }
        lease = null
      } else {
        // 外部宿主持有租约：本地全部 standby，并停掉本地上游
        this._applyActive(entry, null)
        this._suspendForLease(entry)
        return
      }
    }
    if (!next) {
      next = this._pickActive(entry)
      if (next && this.lease) this._claimLease(entry, next)
    }
    this._applyActive(entry, next)
  }

  _ensureStarted(entry) {
    if (this.disposed || !entry.clients.size) return
    if (!this._canStart(entry)) return
    if (entry.session && entry.session.running) return
    if (entry.startPromise) return
    const sessionKey = entry.sessionKey || ''
    entry.startPromise = this.ensure(entry.serial, sessionKey ? { sessionKey } : {})
      .then((session) => {
        if (session) {
          entry.restartFails = 0
          if (entry.restartTimer) {
            clearTimeout(entry.restartTimer)
            entry.restartTimer = null
          }
        }
        return session
      })
      .catch((error) => {
        this.log('[scrcpy] 起会话失败：' + (error instanceof Error ? error.message : String(error)))
        if (this.activeMode && this._canStart(entry)) {
          this._scheduleRestart(entry, entry.lastDisplayId)
        }
        return null
      })
      .finally(() => {
        entry.startPromise = null
      })
  }

  /** 接入一个 WebSocket 客户端 */
  async addClient(serial, conn, overrides = {}) {
    const entry = this._entry(serial)
    if (overrides && overrides.sessionKey) entry.sessionKey = overrides.sessionKey
    this._scheduleReconcile()
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    // 只有带 SPS/PPS 的关键帧能让新客户端起播。
    conn.needsParams = true

    if (!this.activeMode) {
      // 旧模式：所有可见客户端共享广播（兼容单宿主老行为/测试）
      let session
      try {
        session = await this.ensure(serial, overrides)
      } catch (error) {
        throw error
      }
      if (conn.closed) {
        return session
      }

      conn.text(
        JSON.stringify({
          type: 'config',
          codec: session.codec,
          width: session.width,
          height: session.height,
          deviceName: session.deviceName,
          cropped: Boolean(session.crop),
          state: session.state,
        }),
      )
      while (this.maxClients > 0 && entry.clients.size >= this.maxClients) {
        const oldest = entry.clients.values().next().value
        if (!oldest) break
        entry.clients.delete(oldest)
        try {
          oldest.text(JSON.stringify({ type: 'end', reason: 'evicted' }))
          oldest.close(1000, 'evicted')
        } catch {
          /* 对端已断 */
        }
      }
      entry.clients.add(conn)
      return session
    }

    // active/standby 模式
    this._initPresence(entry, conn, overrides)
    entry.clients.add(conn)
    while (this.maxClients > 0 && entry.clients.size > this.maxClients) {
      const oldest = entry.clients.values().next().value
      if (!oldest || oldest === conn) break
      entry.clients.delete(oldest)
      if (entry.activeConn === oldest) entry.activeConn = null
      if (this.lease) {
        try {
          const lease = this.lease.read(entry.key)
          if (lease && lease.owner && lease.owner.id === oldest.ownerId) {
            this.lease.release(entry.key, oldest.ownerId)
          }
        } catch {
          /* ignore */
        }
      }
      try {
        oldest.text(JSON.stringify({ type: 'end', reason: 'evicted' }))
        oldest.close(1000, 'evicted')
      } catch {
        /* 对端已断 */
      }
    }
    if (this.lease) {
      this._ensureLeaseTimer(entry)
      this._maybePreemptLease(entry, conn)
    }
    this._selectActive(entry)
    if (entry.activeConn !== conn) {
      if (!entry.activeConn) {
        // 只剩隐藏客户端（或 maxClients 驱逐了唯一 active 而新客户端隐藏）：进后台宽限，
        // 默认保留会话 bgGraceMs，到期无可见客户端才停（被 focused 抢占由 _leaseTick 立即让出）。
        this._applyActive(entry, null)
        this._scheduleBackgroundRelease(entry)
      }
      return entry.session
    }
    try {
      const session = await this.ensure(serial, overrides)
      if (conn.closed) return session
      if (session && session.running && conn.needsConfig) {
        this._sendConfigToConn(entry, conn, entry.lastConfig || this._configFromSession(session))
      }
      return session
    } catch (error) {
      entry.clients.delete(conn)
      if (entry.activeConn === conn) {
        entry.activeConn = null
        conn.scrcpyRole = ''
      }
      if (entry.clients.size) {
        this._selectActive(entry)
        this._ensureStarted(entry)
      }
      throw error
    }
  }

  /** 客户端上报可见/焦点/交互时间；Hub 按 active 优先级切换并只向 active 发帧 */
  updatePresence(serial, conn, presence) {
    if (!this.activeMode) return false
    const entry = this.entries.get(this._key(serial))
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
    if (this.lease && entry.clients.size > 0) this._ensureLeaseTimer(entry)
    const anyVisible = [...entry.clients].some(
      (client) => this._isOpen(client) && (!client.presence || client.presence.visible !== false),
    )
    if (!anyVisible && entry.clients.size > 0 && !this.disposed) {
      // 后台宽限：窗口隐藏不再立即停会话、不发 standby/不拆画布（bgGraceMs 到期无客户端才停；
      // focused 抢占 / 外部租约仍由 _selectActive 正常让出）
      this._scheduleBackgroundRelease(entry)
    }
    return true
  }

  /**
   * 会话意外结束后按指数退避重新 ensure（1s → 2s → … → 15s，成功后清零）。
   * 只在该 serial 还有客户端时才重启，避免空会话反复拉起。
   */
  _scheduleRestart(entry, displayId) {
    if (this.disposed || entry.restartTimer || !entry.clients.size) return
    if (this.activeMode && !this._canStart(entry)) return
    entry.restartFails = (entry.restartFails || 0) + 1
    const delay = Math.min(15_000, 1000 * 2 ** (entry.restartFails - 1))
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null
      if (this.disposed || !entry.clients.size) return
      if (this.activeMode && !this._canStart(entry)) return
      const overrides = {
        ...(Number.isInteger(displayId) && displayId >= 0 ? { displayId } : {}),
        ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
      }
      this.ensure(entry.serial, overrides)
        .then((session) => {
          if (session) entry.restartFails = 0
        })
        .catch((error) => {
          this.log('[scrcpy] 自动重启失败：' + (error instanceof Error ? error.message : String(error)))
          this._scheduleRestart(entry, displayId)
        })
    }, delay)
    if (entry.restartTimer.unref) entry.restartTimer.unref()
  }

  removeClient(serial, conn, reason = '') {
    const key = this._key(serial)
    const entry = this.entries.get(key)
    if (!entry) return
    if (this.lease) {
      try {
        const lease = this.lease.read(entry.key)
        if (lease && lease.owner && lease.owner.id === conn.ownerId) {
          this.lease.release(entry.key, conn.ownerId)
        }
      } catch {
        /* ignore */
      }
    }
    const wasActive = entry.activeConn === conn
    entry.clients.delete(conn)
    if (wasActive) entry.activeConn = null
    if (this.activeMode) {
      this.log(`[scrcpy] -client serial=${entry.serial} n=${entry.clients.size}${reason ? ' reason=' + reason : ''}`)
      if (entry.clients.size > 0 && !this.disposed) {
        this._selectActive(entry)
        if (!entry.activeConn) {
          // 剩余客户端都不可见（例如只剩隐藏窗口）：进后台宽限，到期无可见客户端才停会话
          this._applyActive(entry, null)
          this._scheduleBackgroundRelease(entry)
        } else {
          this._ensureStarted(entry)
        }
        return
      }
      if (entry.clients.size === 0 && !this.disposed) {
        if (!(this.lease && entry.session)) this._clearLeaseTimer(entry)
        if (reason === 'hidden') {
          // 后台宽限：保留会话 bgGraceMs，期间新客户端回来直接复用；到期无客户端才停。
          // 保留 lease timer：宽限期若外部 focused 宿主抢到租约，_leaseTick 立即让出（不双 viewer）。
          this._scheduleBackgroundRelease(entry)
          return
        }
        if (entry.idleTimer) clearTimeout(entry.idleTimer)
        entry.idleTimer = setTimeout(() => {
          entry.idleTimer = null
          if (entry.clients.size) return
          this._clearLeaseTimer(entry)
          const session = entry.session
          entry.session = null
          entry.lastConfig = null
          if (session) session.stop().catch(() => {})
          if (this.entries.get(key) === entry && !entry.clients.size && !entry.session) this.entries.delete(key)
        }, this.idleStopMs)
        entry.idleTimer.unref && entry.idleTimer.unref()
      }
      return
    }
    if (entry.clients.size) return
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null
      if (entry.clients.size) return
      const session = entry.session
      entry.session = null
      entry.lastConfig = null
      if (session) session.stop().catch(() => {})
      if (this.entries.get(key) === entry && !entry.clients.size && !entry.session) this.entries.delete(key)
    }, this.idleStopMs)
    entry.idleTimer.unref && entry.idleTimer.unref()
  }

  /** 处理客户端上行控制消息；active 模式下只允许当前 active 连接/owner 注入触摸 */
  handleClientMessage(serial, raw, sender = null) {
    const entry = this.entries.get(this._key(serial))
    const session = entry && entry.session
    if (!session || !session.running) return { ok: false, error: 'scrcpy-not-running' }
    if (this.activeMode) {
      const active = entry.activeConn
      if (!active || !this._isOpen(active)) return { ok: false, error: 'scrcpy-standby' }
      if (!sender) return { ok: false, error: 'scrcpy-standby' }
      const senderId =
        typeof sender === 'string'
          ? sender
          : sender.ownerId
            ? String(sender.ownerId)
            : ''
      if (sender !== active && senderId !== active.ownerId) return { ok: false, error: 'scrcpy-standby' }
    }
    let message
    try {
      message = JSON.parse(String(raw))
    } catch {
      return { ok: false, error: 'bad-json' }
    }
    if (!message || message.type !== 'touch') return { ok: false, error: 'unsupported-message' }
    const action = message.action
    const point = { x: Number(message.x), y: Number(message.y) }
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return { ok: false, error: 'bad-point' }
    const ok =
      action === 'down' ? session.down(point) : action === 'move' ? session.move(point) : action === 'up' ? session.up(point) : false
    return ok ? { ok: true } : { ok: false, error: 'bad-action' }
  }

  stateList() {
    const out = []
    for (const entry of this.entries.values()) {
      out.push({ clients: entry.clients.size, ...(entry.session ? entry.session.state : { running: false, serial: entry.serial }) })
    }
    return out
  }

  async stop(serial) {
    if (serial) {
      const key = this._key(serial)
      const entry = this.entries.get(key)
      if (!entry) return true
      if (entry.restartTimer) {
        clearTimeout(entry.restartTimer)
        entry.restartTimer = null
      }
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
      this._clearLeaseTimer(entry)
      this._releaseLocalLease(entry)
      const session = entry.session
      entry.session = null
      entry.lastConfig = null
      // 主动停止：给所有客户端发 end 并关连接（之前只删 entry，页面会一直停在「流已结束」）
      for (const conn of entry.clients) {
        try {
          conn.text(JSON.stringify({ type: 'end', reason: 'stopped' }))
          conn.close(1000, 'stopped')
        } catch {
          /* 对端已断 */
        }
      }
      entry.clients.clear()
      if (session) await session.stop().catch(() => {})
      this.entries.delete(key)
      return true
    }
    // 不带 serial：逐个停，但 hub 保持可用（dispose 会把 disposed 置 true，
    // display 跟随、会话自动重启都会永久失效）
    for (const key of Array.from(this.entries.keys())) await this.stop(key)
    return true
  }

  /**
   * 「刷新」：静默重启该设备的投屏会话（客户端 WS 保持不动，新会话重新推 config / 关键帧）。
   * 没有会话或没有客户端订阅时返回 false（没有可刷新的东西）。
   */
  async reset(serial) {
    const entry = this.entries.get(this._key(serial))
    if (!entry || !entry.clients.size) return false
    const previous = entry.session
    if (!previous) return false
    if (this.activeMode && !this._canStart(entry)) return false
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = null
    }
    entry.session = null
    entry.lastConfig = null
    for (const conn of entry.clients) conn.needsParams = true
    await previous.stop({ silent: true }).catch(() => {})
    try {
      await this.ensure(entry.serial, { displayId: previous.displayId, ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}) })
    } catch (error) {
      this.log('[scrcpy] 刷新重启会话失败：' + (error instanceof Error ? error.message : String(error)))
      this._scheduleRestart(entry, previous.displayId)
    }
    return true
  }

  async dispose() {
    this.disposed = true
    const stops = []
    for (const entry of this.entries.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
      if (entry.restartTimer) clearTimeout(entry.restartTimer)
      this._clearLeaseTimer(entry)
      this._releaseLocalLease(entry)
      for (const conn of entry.clients) {
        try {
          conn.close(1001, 'plugin-unload')
        } catch {
          /* ignore */
        }
      }
      if (entry.session) stops.push(entry.session.stop().catch(() => {}))
    }
    this.entries.clear()
    await Promise.all(stops)
  }

  _sendFrame(entry, conn, payload, key) {
    if (!conn || !this._isOpen(conn)) return false
    const params = key ? this._codecParams(entry.session) : null
    let data = payload
    // 新客户端从「带 SPS/PPS 的关键帧」起播（i-frame-interval=1 → 最多等 2s）
    // 关键帧一律补 SPS/PPS（不只给新客户端）：scrcpy 只在流开头发一次参数集，
    // 解码器长跑后出错重建时若关键帧不带 SPS，就再也起不来（HUD 冻结、画面定格）。
    if (key) {
      conn.needsParams = false
      if (params && !this._unitHasSps(payload.subarray(1))) {
        data = Buffer.concat([Buffer.from([1]), params, payload.subarray(1)])
      }
    }
    try {
      conn.binary(data)
      return true
    } catch {
      return false
    }
  }

  _broadcast(entry, kind, payload) {
    const key = kind === 'binary' && payload[0] === 1
    const params = key ? this._codecParams(entry.session) : null
    for (const conn of entry.clients) {
      if (conn.closed) {
        entry.clients.delete(conn)
        continue
      }
      try {
        if (kind === 'text') {
          conn.text(payload)
          continue
        }
        let data = payload
        if (key && params && !this._unitHasSps(payload.subarray(1))) {
          conn.needsParams = false
          data = Buffer.concat([Buffer.from([1]), params, payload.subarray(1)])
        }
        conn.binary(data)
      } catch {
        entry.clients.delete(conn)
      }
    }
  }
}
