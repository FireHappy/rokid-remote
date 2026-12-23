// Rokid Remote —— scrcpy 会话中枢
//
// 一个设备一条 ScrcpySession；多个页签/客户端共享同一条流（多播，不各开一路）。
// 客户端连上先收一条 config 文本帧，之后是二进制帧：[1 字节 key 标记][Annex-B access unit]。
// 客户端上行只收 JSON 文本：{ type: 'touch', action: 'down'|'move'|'up', x, y }。

import { ScrcpySession } from './session.js'

const IDLE_STOP_MS = 20_000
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
    // 同一设备最多 N 个客户端（页签）：多余的老连接会被踢掉，避免 N 份解码把 host/设备拖慢
    // 默认不限（0）：多窗口各自解码，收益是永不互踢；需要限流时显式传 maxClients 或 ROKID_REMOTE_MAX_CLIENTS
    this.maxClients = options.maxClients === 0 ? 0 : Number(options.maxClients) || 0
    // 设备流规范 key：同设备不同 serial 写法（如 IP:port）合并到同一会话，避免重复上游
    this.keyFor = typeof options.keyFor === 'function' ? options.keyFor : (serial) => serial
  }

  _key(serial) {
    const raw = String(serial || '').trim()
    return String(this.keyFor(raw) || raw)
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
      this.log('[scrcpy] 释放已结束的旧会话（released stale session）')
      await previous.stop().catch(() => {})
    }
    let transport = this.options.transport || 'adb'
    if (typeof this.options.resolveTransport === 'function') {
      try {
        transport = (await this.options.resolveTransport(serial, sessionKey)) || transport
      } catch {
        /* 读配置失败按默认走 */
      }
    }
    const session = new ScrcpySession({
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
      log: this.log,
    })

    session.on('config', (config) => this._broadcast(entry, 'text', JSON.stringify({ type: 'config', ...config })))
    session.on('frame', ({ unit, key }) => {
      entry.frames += 1
      const payload = Buffer.allocUnsafe(unit.length + 1)
      payload[0] = key ? 1 : 0
      unit.copy(payload, 1)
      this._broadcast(entry, 'binary', payload)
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
      if (this.disposed) return
      // 新会话从新的 IDR 开始：旧客户端需要再收一次 SPS/PPS 才能解码
      for (const conn of entry.clients) conn.needsParams = true
      if (!entry.clients.size) return
      if (reason === 'stopped' || reason === 'plugin-unload') return
      // 意外结束（adb 掉线、server 崩溃、视频 socket 断开）：带退避自动重启会话，
      // 页面不用手动刷新，也不会因为「流已结束」一直黑着。
      this.log('[scrcpy] 会话意外结束（' + (reason || 'unknown') + '），自动重启会话')
      this._scheduleRestart(entry, session.displayId)
    })

    entry.session = session
    entry.frames = 0
    try {
      await session.start()
      return session
    } catch (error) {
      if (entry.session === session) entry.session = null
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
      entry.session = null
      entry.frames = 0
      await previous.stop().catch(() => {})
      try {
        await this.ensure(entry.serial, { displayId: wantedId, ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}) })
      } catch (error) {
        this.log('[scrcpy] 切换 display 失败：' + (error instanceof Error ? error.message : String(error)))
      }
    }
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

    // 注意顺序：先 ensure（可能起会话）→ 发 config → 才把连接加入广播列表。
    // 如果先加入，运行中的会话会把 delta 帧先发出去（早于 config），
    // 客户端在没有尺寸/参数时会花屏，config 一到再重建解码器，就闪黑一下。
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
    // 超出上限时踢掉最早接入的客户端（新窗口接管画面），避免多页签叠加解码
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

  /**
   * 会话意外结束后按指数退避重新 ensure（1s → 2s → … → 15s，成功后清零）。
   * 只在该 serial 还有客户端时才重启，避免空会话反复拉起。
   */
  _scheduleRestart(entry, displayId) {
    if (this.disposed || entry.restartTimer || !entry.clients.size) return
    entry.restartFails = (entry.restartFails || 0) + 1
    const delay = Math.min(15_000, 1000 * 2 ** (entry.restartFails - 1))
    entry.restartTimer = setTimeout(() => {
      entry.restartTimer = null
      if (this.disposed || !entry.clients.size) return
      const overrides = {
        ...(Number.isInteger(displayId) && displayId >= 0 ? { displayId } : {}),
        ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
      }
      this.ensure(entry.serial, overrides)
        .then(() => {
          entry.restartFails = 0
        })
        .catch((error) => {
          this.log('[scrcpy] 自动重启失败：' + (error instanceof Error ? error.message : String(error)))
          this._scheduleRestart(entry, displayId)
        })
    }, delay)
    if (entry.restartTimer.unref) entry.restartTimer.unref()
  }

  removeClient(serial, conn) {
    const key = this._key(serial)
    const entry = this.entries.get(key)
    if (!entry) return
    entry.clients.delete(conn)
    if (entry.clients.size) return
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null
      if (entry.clients.size) return
      const session = entry.session
      entry.session = null
      if (session) session.stop().catch(() => {})
      if (this.entries.get(key) === entry && !entry.clients.size && !entry.session) this.entries.delete(key)
    }, IDLE_STOP_MS)
    entry.idleTimer.unref && entry.idleTimer.unref()
  }

  /** 处理客户端上行控制消息 */
  handleClientMessage(serial, raw) {
    const entry = this.entries.get(this._key(serial))
    const session = entry && entry.session
    if (!session || !session.running) return { ok: false, error: 'scrcpy-not-running' }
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
      const session = entry.session
      entry.session = null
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
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer)
      entry.restartTimer = null
    }
    entry.session = null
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
        // 新客户端从「带 SPS/PPS 的关键帧」起播（i-frame-interval=1 → 最多等 2s）
        // 关键帧一律补 SPS/PPS（不只给新客户端）：scrcpy 只在流开头发一次参数集，
        // 解码器长跑后出错重建时若关键帧不带 SPS，就再也起不来（HUD 冻结、画面定格）。
        // 参数集只有几十字节，每个关键帧重复带的成本可忽略。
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
