// Orbit UXR —— scrcpy 会话中枢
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
  }

  _entry(serial) {
    let entry = this.entries.get(serial)
    if (!entry) {
      entry = {
        serial,
        session: null,
        clients: new Set(),
        pending: null,
        idleTimer: null,
        frames: 0,
        displayStreak: 0,
      }
      this.entries.set(serial, entry)
    }
    return entry
  }

  /** 动态解析目标 display：调用方（插件层）注入 resolveDisplayId 后生效 */
  async _resolveDisplay(serial) {
    if (typeof this.options.resolveDisplayId !== 'function') return undefined
    try {
      const id = await this.options.resolveDisplayId(serial)
      return Number.isInteger(id) && id >= 0 ? id : undefined
    } catch (error) {
      this.log('[scrcpy] 解析 display 失败：' + (error instanceof Error ? error.message : String(error)))
      return undefined
    }
  }

  /** 取得（必要时启动）某设备的会话 */
  async ensure(serial, overrides = {}) {
    const entry = this._entry(serial)
    const explicitDisplay =
      Number.isInteger(overrides.displayId) && overrides.displayId >= 0 ? overrides.displayId : null
    const wantedDisplay =
      explicitDisplay !== null
        ? explicitDisplay
        : (await this._resolveDisplay(serial)) ?? this.options.displayId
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
    if (entry.pending) {
      await entry.pending.catch(() => {})
      return this.ensure(serial, overrides)
    }

    const session = new ScrcpySession({
      serial,
      adbBin: this.options.adbBin,
      serverJar: this.options.serverJar,
      serverVersion: this.options.serverVersion,
      maxSize: overrides.maxSize || this.options.maxSize,
      bitRate: overrides.bitRate || this.options.bitRate,
      maxFps: overrides.maxFps || this.options.maxFps,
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
      this._broadcast(entry, 'text', JSON.stringify({ type: 'end', reason: info && info.reason }))
      if (entry.session === session) entry.session = null
    })

    entry.session = session
    entry.frames = 0
    entry.pending = session.start()
    try {
      await entry.pending
      return session
    } catch (error) {
      if (entry.session === session) entry.session = null
      throw error
    } finally {
      entry.pending = null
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
      const wanted = await this._resolveDisplay(entry.serial)
      if (wanted === undefined || session.displayId === wanted) {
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
        await this.ensure(entry.serial, { displayId: wanted })
      } catch (error) {
        this.log('[scrcpy] 切换 display 失败：' + (error instanceof Error ? error.message : String(error)))
      }
    }
  }

  /** 接入一个 WebSocket 客户端 */
  async addClient(serial, conn, overrides = {}) {
    const entry = this._entry(serial)
    this._scheduleReconcile()
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = null
    }
    // scrcpy 只在一路流开头发 SPS/PPS + IDR：中途加入的客户端拿不到关键帧会一直黑屏。
    // 已有流在跑且已经出过帧时重开一路，让新客户端从关键帧开始解码。
    if (entry.session && entry.session.running && entry.frames > 0) {
      const previous = entry.session
      entry.session = null
      entry.frames = 0
      await previous.stop().catch(() => {})
    }
    entry.clients.add(conn)

    let session
    try {
      session = await this.ensure(serial, overrides)
    } catch (error) {
      entry.clients.delete(conn)
      throw error
    }
    if (conn.closed) {
      this.removeClient(serial, conn)
      return session
    }

    // 补一份当前参数；流本身已经从头重开过（见上面 addClient 开头的重开逻辑），
    // 新客户端接下来收到的第一帧就是关键帧
    conn.text(
      JSON.stringify({
        type: 'config',
        codec: session.codec,
        width: session.width,
        height: session.height,
        deviceName: session.deviceName,
        state: session.state,
      }),
    )
    return session
  }

  removeClient(serial, conn) {
    const entry = this.entries.get(serial)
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
      if (this.entries.get(serial) === entry && !entry.clients.size && !entry.session) this.entries.delete(serial)
    }, IDLE_STOP_MS)
    entry.idleTimer.unref && entry.idleTimer.unref()
  }

  /** 处理客户端上行控制消息 */
  handleClientMessage(serial, raw) {
    const entry = this.entries.get(serial)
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
      const entry = this.entries.get(serial)
      if (!entry) return true
      const session = entry.session
      entry.session = null
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
      if (session) await session.stop().catch(() => {})
      this.entries.delete(entry.serial)
      return true
    }
    await this.dispose()
    return true
  }

  async dispose() {
    this.disposed = true
    const stops = []
    for (const entry of this.entries.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer)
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
    for (const conn of entry.clients) {
      if (conn.closed) {
        entry.clients.delete(conn)
        continue
      }
      try {
        if (kind === 'text') conn.text(payload)
        else conn.binary(payload)
      } catch {
        entry.clients.delete(conn)
      }
    }
  }
}
