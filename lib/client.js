// Rokid Remote —— 客户端（ModuleLoader chunk）
//
// 挂载：DSH 右侧边栏「Rokid Remote」页签 + 左侧栏全局入口（sidebar.panellist/main 面板）。
//   GET  /remote/state        设备详情（SN/名称/型号/厂商/Android/SDK）+ Display 列表
//   GET  /remote/screenshot   截屏（轮询 / 截屏下载）
//   POST /remote/tap|swipe|key|connect|display
//
// 约束：纯 h() 手写、无构建步骤、无外部依赖；颜色全部使用 DSH 主题变量。
//   注意：本文件导出的 inject 是 cordis **服务键**（slots），不是包名。
window.__ModuleLoader__.load({
  id: 'rokid-remote',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const POLL_MS = 2000
    const SHOT_MS = 700
    const TAP_SLOP = 6
    // 右键拖拽灵敏度（度/像素）：编辑器运行窗口的手感，比 0.3 慢一半多
    const CAM_ROTATE_DEG_PER_PX = 0.12
    const STREAM_PATH = '/remote/stream'
    // 每会话码率：设备画面一动就糊，主要是 4Mbps 对 1920×1200@60 太低；默认 12Mbps，
    // 可用 localStorage['rokid-remote:bitrate'] 临时覆盖（1–40Mbps），无需重启 host。
    function streamBitRate() {
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('rokid-remote:bitrate') : null
        const value = Number(raw)
        if (Number.isFinite(value) && value >= 1_000_000 && value <= 40_000_000) return Math.round(value)
      } catch {
        /* ignore */
      }
      return 12_000_000
    }

    // 与 src/device-profiles.js 保持一致：旧服务端没有返回 capabilities 时，客户端按设备型号/名称兜底识别 Rokid 设备
    const ROKID_FALLBACK_MODELS = ['rg-station3', 'rg_station3']
    const ROKID_FALLBACK_NAMES = ['station3', 'rg-station3', 'rg_station3']
    function fallbackCapabilities(device) {
      const info = (device && device.info) || {}
      const model = String(info.model || '').trim().toLowerCase()
      const name = String(info.name || '').trim().toLowerCase()
      const rokid = Boolean(
        (model && ROKID_FALLBACK_MODELS.includes(model)) || (name && ROKID_FALLBACK_NAMES.includes(name)),
      )
      return {
        profile: rokid ? 'station3' : 'generic',
        profileName: rokid ? 'Rokid Station 3' : '通用 Android 设备',
        rokid,
        mrc: rokid,
        uxr: rokid,
        scrcpy: true,
        scrcpyControl: true,
        control: rokid ? 'uxr+scrcpy' : 'scrcpy',
      }
    }

    const C = {
      text: 'var(--dsw-alias-label-primary, #2c3138)',
      sub: 'var(--dsw-alias-label-secondary, #8a919c)',
      faint: 'var(--dsw-alias-label-tertiary, #b3bac4)',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.16))',
      hairline: 'var(--dsw-alias-hairline, rgba(127,127,127,0.10))',
      surface: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
      accent: 'var(--dsw-alias-brand-primary, #4f8ef7)',
      success: 'var(--dsw-alias-state-success-primary, #3ecf8e)',
      warn: 'var(--dsw-alias-state-warn-primary, #e8a33d)',
      error: 'var(--dsw-alias-state-error-primary, #e5484d)',
      mono: 'var(--dsl-terminal-font, ui-monospace, SFMono-Regular, Menlo, monospace)',
      radius: 'var(--dsl-web-radius, 10px)',
    }

    function sessionHeaders(sessionKey, base) {
      const headers = { ...(base || {}) }
      if (sessionKey) {
        try {
          headers['x-rokid-session'] = encodeURIComponent(String(sessionKey))
        } catch {
          headers['x-rokid-session'] = String(sessionKey)
        }
      }
      return headers
    }
    async function requestJson(url, init, sessionKey) {
      const nextInit = { credentials: 'same-origin', ...(init || {}) }
      const headers = sessionHeaders(sessionKey, nextInit.headers)
      if (Object.keys(headers).length) nextInit.headers = headers
      else delete nextInit.headers
      const res = await fetch(url, nextInit)
      const text = await res.text()
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch {
        payload = { ok: false, error: { code: 'bad-response', message: text.slice(0, 200) } }
      }
      if (!res.ok && payload && payload.ok !== false) {
        payload = { ok: false, error: { code: 'http-' + res.status, message: text.slice(0, 200) } }
      }
      return payload
    }

    // 每个面板/页签实例自己持有当前设备 serial（React state/ref），请求显式带 serial：
    // 同一页面里挂多个面板也互不影响；不同页签/会话可各自切不同设备。
    // 持久化按面板作用域隔离（DSH sessionId / better-sidebar scope / URL ?panel=）：
    // 嵌入式宿主里多个页签共享 sessionStorage，不能都用同一个 key，否则重开页签会串设备；
    // 无作用域的普通浏览器页签仍用 sessionStorage（浏览器本身按 tab 隔离）。
    // 同设备的 scrcpy/MRC 流由服务端按 IP/SN 规范 key 聚合，始终唯一。
    function normalizePanelKey(value) {
      return String(value || '')
        .trim()
        .replace(/[^a-zA-Z0-9._:-]/g, '_')
        .slice(0, 120)
    }
    function readUrlQuery() {
      try {
        return new URLSearchParams(globalThis.location && globalThis.location.search)
      } catch {
        return new URLSearchParams()
      }
    }
    function readPanelKey(props) {
      const query = readUrlQuery()
      for (const name of ['panel', 'tab']) {
        const fromUrl = query.get(name)
        if (fromUrl) return normalizePanelKey(fromUrl)
      }
      const p = props || {}
      // 宿主注入的 sessionId 优先于通用 URL ?session=（后者可能是全局会话而非面板作用域）
      const fromProps = normalizePanelKey(p.panelKey || p.sessionId || (p.scope && p.scope.sessionId) || p.panelId || '')
      if (fromProps) return fromProps
      const fromSession = query.get('session')
      return fromSession ? normalizePanelKey(fromSession) : ''
    }
    function serialStorageKey(panelKey) {
      const key = normalizePanelKey(panelKey)
      return key ? 'rokid-remote:serial:' + key : 'rokid-remote:serial'
    }
    function readPageSerial(panelKey) {
      try {
        const fromUrl = readUrlQuery().get('serial')
        if (fromUrl) return fromUrl
      } catch {
        /* ignore */
      }
      try {
        return sessionStorage.getItem(serialStorageKey(panelKey)) || ''
      } catch {
        return ''
      }
    }
    function savePageSerial(serial, panelKey) {
      const next = String(serial || '').trim()
      try {
        const key = serialStorageKey(panelKey)
        if (next) sessionStorage.setItem(key, next)
        else sessionStorage.removeItem(key)
      } catch {
        /* ignore */
      }
    }
    // 服务端会话配置 key：DSH 用 sessionId（panelKey）；普通浏览器页签生成稳定 tab 会话 id
    function readSessionKey(panelKey) {
      const key = normalizePanelKey(panelKey)
      if (key) return key
      try {
        const existing = sessionStorage.getItem('rokid-remote:session')
        if (existing) return existing
        const created = 'tab-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8)
        sessionStorage.setItem('rokid-remote:session', created)
        return created
      } catch {
        return ''
      }
    }
    // 「显示」来源选择按会话 + 设备（serial）记忆：同一台 Rokid 选 MRC/Rgb、另一台手机选 scrcpy 不互相覆盖。
    // 旧版只按会话存一份，而且首屏 capabilities 未到（mrcSupported=false）时会把已存的 mrc:* 重置成 scrcpy。
    function sourcesStorageKey(sessionKey) {
      const key = normalizePanelKey(sessionKey)
      return key ? 'rokid-remote:sources:' + key : 'rokid-remote:sources'
    }
    function readDeviceSources(sessionKey) {
      try {
        const raw = localStorage.getItem(sourcesStorageKey(sessionKey))
        const parsed = raw ? JSON.parse(raw) : null
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        const out = {}
        for (const [serial, source] of Object.entries(parsed)) {
          if (typeof source === 'string' && /^(mrc:|scrcpy)/.test(source)) out[serial] = source
        }
        return out
      } catch {
        return {}
      }
    }
    function saveDeviceSource(sessionKey, serial, source) {
      const key = String(serial || '').trim()
      if (!key || !source) return
      try {
        const map = readDeviceSources(sessionKey)
        map[key] = source
        localStorage.setItem(sourcesStorageKey(sessionKey), JSON.stringify(map))
      } catch {
        /* ignore */
      }
    }
    // 记住某会话+设备的来源（同时写新 map 与旧 legacy key，保证默认来源 effect 现读一致）
    function rememberDeviceSource(sessionKey, serial, source, legacyKey) {
      try {
        saveDeviceSource(sessionKey, serial, source)
        if (legacyKey) localStorage.setItem(legacyKey, source)
      } catch {
        /* ignore */
      }
    }
    // 支持 MRC 的 Rokid 设备默认 MRC · Gray；普通设备默认 scrcpy。
    function defaultSourceFor(mrcSupported) {
      return mrcSupported ? 'mrc:gray' : 'scrcpy'
    }
    // 显式选过的来源优先（mrc 需设备支持）；没有选择或与能力不匹配时按设备能力给默认。
    function resolveSourceForDevice(savedSource, mrcSupported) {
      const saved = String(savedSource || '').trim()
      if (saved.startsWith('mrc:') && mrcSupported) return saved
      if (saved.startsWith('scrcpy:')) return saved
      if (saved === 'scrcpy' && !mrcSupported) return 'scrcpy'
      return defaultSourceFor(mrcSupported)
    }
    // 某会话 + 设备现在该用的来源：每次从 localStorage 现读，不能缓存快照——
    // changeSource 写完新选择后 effect 立刻重跑，旧快照会把刚点的 scrcpy 又改回 MRC。
    function resolveDeviceSource(sessionKey, serial, mrcSupported, legacyKey) {
      const key = String(serial || '').trim()
      if (!key) return defaultSourceFor(mrcSupported)
      const map = readDeviceSources(sessionKey)
      let saved = map[key]
      if (saved === undefined && Object.keys(map).length === 0) {
        // 旧版按会话只存一份：第一次见到设备时迁到它名下
        try {
          const legacy = localStorage.getItem(legacyKey) || localStorage.getItem('rokid-remote:source')
          if (legacy) {
            saved = legacy
            map[key] = legacy
            localStorage.setItem(sourcesStorageKey(sessionKey), JSON.stringify(map))
          }
        } catch {
          /* ignore */
        }
      }
      return saved === undefined ? defaultSourceFor(mrcSupported) : resolveSourceForDevice(saved, mrcSupported)
    }
    function withSerialUrl(url, serial) {
      const value = String(serial || '').trim()
      if (!value || !url.startsWith('/remote/') || url.startsWith('/remote/connect')) return url
      if (/[?&]serial=/.test(url)) return url
      return url + (url.includes('?') ? '&' : '?') + 'serial=' + encodeURIComponent(value)
    }
    const getJson = (url, serial, sessionKey) => requestJson(withSerialUrl(url, serial), undefined, sessionKey)
    const postJson = (url, body, serial, sessionKey) => {
      const payload = body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : {}
      const value = String(serial || '').trim()
      if (
        value &&
        url.startsWith('/remote/') &&
        !url.startsWith('/remote/connect') &&
        payload.serial === undefined
      ) {
        payload.serial = value
      }
      return requestJson(
        url,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
        sessionKey,
      )
    }

    function errorText(payload) {
      if (!payload) return '无响应'
      if (payload.ok) return ''
      if (payload.error && payload.error.message) return payload.error.message
      if (payload.message) return payload.message
      if (payload.code) return payload.code
      return '请求失败'
    }

    /**
     * 实时流 WS 的源地址。
     * 浏览器里页面与后端同源，直接用 location；DSH 桌面壳的页面跑在 dsh-app://app 下，
     * 桌面壳会注入 __DSH_TRANSPORT__.streamBaseUrl（后端 http 源），WS 必须指到它才能真正建连。
     */
    function streamOrigin() {
      const transport = globalThis.__DSH_TRANSPORT__
      if (transport && typeof transport.streamBaseUrl === 'string' && transport.streamBaseUrl) {
        try {
          const url = new URL(transport.streamBaseUrl)
          return (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host
        } catch (error) {
          // 注入值不合法时回退到同源
        }
      }
      return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host
    }

    // 是否可以把 MRC 收帧/解码/绘制放进 Worker + OffscreenCanvas（不可用时回退主线程路径）。
    function mrcWorkerSupported(env) {
      const g = env || globalThis
      try {
        return (
          typeof g.Worker === 'function' &&
          typeof g.OffscreenCanvas === 'function' &&
          typeof g.Blob === 'function' &&
          typeof g.URL !== 'undefined' &&
          typeof g.URL.createObjectURL === 'function' &&
          typeof g.HTMLCanvasElement !== 'undefined' &&
          typeof g.HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'
        )
      } catch {
        return false
      }
    }

    // 角标文案（Worker stats 到达时主线程只改这一行 DOM textContent）。
    function mrcBadgeText(strategy, width, height, fps) {
      const label = strategy === 'gray' ? 'Gray' : strategy === 'rgb' ? 'Rgb' : ''
      return 'HUB' + (label ? ' · ' + label : '') + ' · ' + width + '×' + height + ' · ' + fps + 'fps'
    }

    /**
     * MRC 解码 Worker 的自包含入口（用 fn.toString() + Blob URL 创建 Worker）。
     * 这个函数不能引用外层作用域的任何变量：它会在独立 Worker 全局里运行。
     * 负责：WebSocket 收 Annex-B 帧 → VideoDecoder → OffscreenCanvas 2D drawImage；
     * 主线程只收每秒一条 stats 用来刷新角标。
     */
    function mrcWorkerMain() {
      let alive = true
      let ws = null
      let decoder = null
      let gotKey = false
      let fails = 0
      let retryTimer = null
      let frameCount = 0
      let skipped = 0
      let lastRefresh = 0
      let surface = null
      let ctx2d = null
      let width = 0
      let height = 0
      let connectUrl = ''
      let presence = { visible: true, focused: true, since: 0, interactAt: 0 }
      const post = (message) => {
        try {
          self.postMessage(message)
        } catch (error) {
          /* 已关闭 */
        }
      }
      const visibleNow = () => presence.visible !== false
      // Annex-B 单元里第一个 NAL 是 SPS(7)/IDR(5) 就按关键帧处理
      const isKeyUnit = (bytes) => {
        for (let i = 0; i + 4 < bytes.length; i += 1) {
          if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
            const type = bytes[i + 4] & 0x1f
            return type === 5 || type === 7
          }
        }
        return false
      }
      const closeDecoder = () => {
        if (decoder) {
          try {
            decoder.close()
          } catch (error) {
            /* 已关闭 */
          }
          decoder = null
        }
        gotKey = false
      }
      const sendPresence = () => {
        if (!ws || ws.readyState !== 1) return
        try {
          ws.send(
            JSON.stringify({
              type: 'presence',
              visible: presence.visible,
              focused: presence.focused,
              since: presence.since,
              interactAt: presence.interactAt,
            }),
          )
        } catch (error) {
          /* 已断 */
        }
      }
      const drawFrame = (frame) => {
        if (!surface) {
          try {
            frame.close()
          } catch (error) {
            /* 已关闭 */
          }
          return
        }
        try {
          if (surface.width !== frame.displayWidth || surface.height !== frame.displayHeight) {
            surface.width = frame.displayWidth
            surface.height = frame.displayHeight
            ctx2d = surface.getContext('2d')
            width = frame.displayWidth
            height = frame.displayHeight
          }
          if (ctx2d) {
            try {
              ctx2d.drawImage(frame, 0, 0)
            } catch (error) {
              /* 帧损坏：跳过 */
            }
            frameCount += 1
          }
        } finally {
          try {
            frame.close()
          } catch (error) {
            /* 已关闭 */
          }
        }
      }
      const schedule = () => {
        if (!alive) return
        // 隐藏期间不重连（隐藏即断开释放）；可见但失焦仍保持连接（standby/active 由 Hub 仲裁）。
        if (!visibleNow()) return
        fails += 1
        if (fails >= 5) post({ type: 'error', message: '本地 MRC 流暂时不可用，正在重试…' })
        // 统一 300ms：首次 0ms，之后固定 300ms 重试（不再指数退避）
        retryTimer = setTimeout(connect, fails <= 1 ? 0 : 300)
      }
      const connect = () => {
        if (!alive) return
        if (!visibleNow()) return
        try {
          ws = new WebSocket(connectUrl)
          ws.binaryType = 'arraybuffer'
        } catch (error) {
          schedule()
          return
        }
        ws.onopen = () => {
          fails = 0
          sendPresence()
        }
        ws.onmessage = (event) => {
          if (!alive) return
          if (typeof event.data === 'string') {
            let msg = null
            try {
              msg = JSON.parse(event.data)
            } catch (error) {
              msg = null
            }
            if (msg && msg.type === 'config' && msg.codec) {
              // 每个 config 都重建解码器：active 切换/上游代际重建后旧解码链的参考帧状态不可复用
              closeDecoder()
              try {
                decoder = new VideoDecoder({
                  output: drawFrame,
                  error: () => {
                    closeDecoder()
                    try {
                      ws.close()
                    } catch (error) {
                      /* 已断 */
                    }
                  },
                })
                decoder.configure({ codec: msg.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
              } catch (error) {
                post({ type: 'error', message: '视频解码器初始化失败' })
              }
            } else if (msg && msg.type === 'error') {
              post({ type: 'error', message: String(msg.message || 'MRC 流不可用') })
            } else if (msg && msg.type === 'state') {
              if (msg.state === 'standby') {
                post({ type: 'standby', value: true })
              } else if (msg.state === 'active') {
                post({ type: 'standby', value: false })
                // 从 standby/重连恢复 active：丢弃旧解码状态，等 Hub 补发 config + 新关键帧
                closeDecoder()
              } else if (msg.state === 'closed') {
                // 只有用户显式「停止投屏」才进入停止态；内部重启/切源的释放交给 onclose 重连，不误判为用户停止
                if (msg.reason === 'user-stop') post({ type: 'stopped' })
              }
            }
            return
          }
          if (!decoder || decoder.state !== 'configured') return
          const bytes = new Uint8Array(event.data)
          const key = isKeyUnit(bytes)
          if (!key && !gotKey) return // 等关键帧再喂，避免 delta 解不出来
          // 解码积压会线性抬高延迟（延迟越用越大）：队列超过 8 帧就先丢 delta，
          // 同时向宿主请求一次新 IDR，等关键帧到达再继续喂。
          if (!key && decoder.decodeQueueSize > 8) {
            skipped += 1
            const now = performance.now()
            if (skipped === 1 && now - lastRefresh > 1000) {
              lastRefresh = now
              try {
                ws.send(JSON.stringify({ type: 'refresh' }))
              } catch (error) {
                /* 已断 */
              }
            }
            return
          }
          if (key) skipped = 0
          try {
            decoder.decode(
              new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: performance.now() * 1000, data: bytes }),
            )
            gotKey = true
          } catch (error) {
            /* 单帧解码异常不致命 */
          }
        }
        ws.onclose = () => schedule()
        ws.onerror = () => {
          try {
            ws.close()
          } catch (error) {
            /* 已断 */
          }
        }
      }
      self.onmessage = (event) => {
        const msg = event.data || {}
        if (msg.type === 'connect') {
          connectUrl = String(msg.url || '')
          if (msg.presence) presence = msg.presence
          connect()
        } else if (msg.type === 'presence') {
          presence = {
            visible: msg.visible !== false,
            focused: msg.focused !== false,
            since: msg.since || 0,
            interactAt: msg.interactAt || 0,
          }
          sendPresence()
        } else if (msg.type === 'canvas') {
          surface = msg.canvas || null
          ctx2d = surface ? surface.getContext('2d') : null
          width = surface ? surface.width : 0
          height = surface ? surface.height : 0
        } else if (msg.type === 'close-socket') {
          if (ws) {
            try {
              ws.close(1000, msg.reason || 'released')
            } catch (error) {
              /* 已断 */
            }
          }
        } else if (msg.type === 'close') {
          alive = false
          if (retryTimer) clearTimeout(retryTimer)
          closeDecoder()
          if (ws) {
            try {
              ws.close(1000, msg.reason || 'released')
            } catch (error) {
              /* 已断 */
            }
          }
          setTimeout(() => {
            try {
              self.close()
            } catch (error) {
              /* ignore */
            }
          }, 200)
        }
      }
      let statAt = Date.now()
      let statFrames = 0
      setInterval(() => {
        const now = Date.now()
        const fps = Math.round(((frameCount - statFrames) * 1000) / Math.max(1, now - statAt))
        statFrames = frameCount
        statAt = now
        post({ type: 'stats', fps: fps, width: width, height: height })
      }, 1000)
    }

    function dot(color) {
      return h('span', {
        style: {
          display: 'inline-block',
          width: 7,
          height: 7,
          borderRadius: 999,
          background: color,
          marginRight: 6,
          flex: '0 0 auto',
        },
      })
    }

    function row(label, value, mono) {
      return h(
        'div',
        { style: { display: 'flex', gap: 8, fontSize: 11, lineHeight: '18px', color: C.sub } },
        h('span', { style: { color: C.faint, minWidth: 54 } }, label),
        h('span', { style: { color: C.text, fontFamily: mono ? C.mono : 'inherit', wordBreak: 'break-all' } }, String(value)),
      )
    }

    // 设备信息：紧凑双列格子（一列一组 label/value，窄面板也不折行）
    function cell(label, value, mono) {
      const text = String(value)
      return h(
        'div',
        { style: { display: 'flex', gap: 6, minWidth: 0, fontSize: 11, lineHeight: '18px' } },
        h('span', { style: { color: C.faint, flex: '0 0 auto' } }, label),
        h(
          'span',
          {
            title: text,
            style: {
              color: C.text,
              fontFamily: mono ? C.mono : 'inherit',
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          },
          text,
        ),
      )
    }

    function fmtClock(secs) {
      const m = Math.floor(secs / 60)
      const s = secs % 60
      return m + ':' + String(s).padStart(2, '0')
    }

    function mdot() {
      return h(
        'span',
        {
          style: {
            display: 'inline-block',
            margin: '0 4px',
            fontSize: 14,
            lineHeight: 1,
            color: 'currentColor',
            opacity: 0.8,
            verticalAlign: '-1.5px',
            fontWeight: 400,
          },
        },
        '•',
      )
    }

    function chevronIcon(size) {
      return h(
        'svg',
        { width: size || 10, height: size || 10, viewBox: '0 0 16 16', fill: 'none' },
        h('path', { d: 'M3 6l5 4 5-4', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }),
      )
    }

    function infoCell(label, content, first) {
      return h(
        'span',
        {
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            padding: '5px 10px',
            whiteSpace: 'nowrap',
            minWidth: 0,
            lineHeight: 1,
            borderLeft: first ? 'none' : '1px solid rgba(127,127,127,0.12)',
          },
        },
        h(
          'span',
          { style: { fontSize: 10, letterSpacing: '.02em', color: C.faint, opacity: 0.85, lineHeight: '12px', flex: '0 0 auto' } },
          label,
        ),
        content,
      )
    }

    function infoValue(text, mono) {
      return h(
        'span',
        {
          style: {
            color: C.text,
            fontFamily: mono === false ? 'inherit' : C.mono,
            fontSize: 11,
            letterSpacing: '.01em',
            lineHeight: '13px',
            display: 'inline-flex',
            alignItems: 'center',
          },
        },
        String(text),
      )
    }

    function batteryIcon(percent) {
      const pct = Math.max(0, Math.min(100, Number(percent) || 0))
      const w = ((9.8 * pct) / 100).toFixed(2)
      return h(
        'span',
        {
          title: '电量 ' + pct + '%',
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: C.faint, flex: '0 0 auto', lineHeight: 0 },
        },
        h(
          'svg',
          { width: 16, height: 12, viewBox: '0 0 16 12', fill: 'none', 'aria-hidden': 'true' },
          h('rect', { x: 0.75, y: 1.25, width: 12.5, height: 9.5, rx: 2.4, stroke: 'currentColor', strokeWidth: 1.1 }),
          h('path', { d: 'M14.8 4.1v3.8', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
          h('rect', { x: 2.1, y: 2.6, width: w, height: 6.8, rx: 1.2, fill: C.success }),
        ),
      )
    }

    function smallButton(label, onClick, opts) {
      const o = opts || {}
      return h(
        'button',
        {
          onClick,
          disabled: Boolean(o.disabled),
          title: o.title || '',
          style: {
            appearance: 'none',
            cursor: o.disabled ? 'not-allowed' : 'pointer',
            border: '1px solid ' + C.border,
            background: o.active ? 'var(--dsw-alias-interactive-bg-hover-accent, rgba(79,142,247,0.16))' : 'transparent',
            color: o.disabled ? C.faint : C.text,
            borderRadius: 7,
            padding: '3px 8px',
            fontSize: 11,
            opacity: o.disabled ? 0.55 : 1,
          },
        },
        label,
      )
    }

    function overlayIcon(name) {
      const common = {
        width: 10,
        height: 10,
        viewBox: '0 0 12 12',
        xmlns: 'http://www.w3.org/2000/svg',
        'aria-hidden': 'true',
        style: { display: 'block' },
      }
      if (name === 'reset') {
        return h('svg', { ...common, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M9.9 4.4A4.2 4.2 0 1 0 10 6.2' }),
          h('path', { d: 'M9.9 2v2.5H7.4' }),
        )
      }
      if (name === 'camera') {
        return h('svg', { ...common, fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('rect', { x: 1.6, y: 3.3, width: 8.8, height: 6.4, rx: 1.2 }),
          h('circle', { cx: 6, cy: 6.5, r: 1.7 }),
          h('path', { d: 'M4.3 3.3l.6-1.1h2.2l.6 1.1' }),
        )
      }
      if (name === 'record') {
        return h('svg', { ...common, fill: 'currentColor' }, h('circle', { cx: 6, cy: 6, r: 3 }))
      }
      if (name === 'stop') {
        return h('svg', { ...common, fill: 'currentColor' }, h('rect', { x: 3.2, y: 3.2, width: 5.6, height: 5.6, rx: 1 }))
      }
      if (name === 'play') {
        return h('svg', { ...common, fill: 'currentColor' }, h('path', { d: 'M4.3 2.7l5.2 3.3-5.2 3.3z' }))
      }
      return h('svg', common)
    }

    function overlayButton(icon, label, onClick, opts) {
      const o = opts || {}
      const danger = o.tone === 'danger'
      return h(
        'button',
        {
          type: 'button',
          title: o.title || label,
          onClick,
          disabled: Boolean(o.disabled),
          style: {
            appearance: 'none',
            cursor: o.disabled ? 'not-allowed' : 'pointer',
            border: '1px solid ' + (danger ? 'rgba(255,107,107,0.9)' : 'rgba(255,255,255,0.22)'),
            background: danger ? 'rgba(190,40,40,0.88)' : 'rgba(0,0,0,0.55)',
            color: '#fff',
            borderRadius: 999,
            padding: '3px 9px',
            fontSize: 12,
            lineHeight: '16px',
            opacity: o.disabled ? 0.5 : 1,
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
          },
        },
        h(
          'span',
          {
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 10,
              height: 10,
              lineHeight: 1,
              fontSize: 11,
            },
          },
          icon,
        ),
        label ? h('span', { style: { fontSize: 10 } }, label) : null,
      )
    }

    function stamp() {
      const d = new Date()
      const pad = (n) => String(n).padStart(2, '0')
      return (
        d.getFullYear() +
        pad(d.getMonth() + 1) +
        pad(d.getDate()) +
        '-' +
        pad(d.getHours()) +
        pad(d.getMinutes()) +
        pad(d.getSeconds())
      )
    }

    // 设备端 MRC 的真实合成策略：effectiveStrategyId/strategy（如 "ost-gray"）→ 'rgb' | 'gray'。
    // 多窗口时以它为唯一权威：窗口标签跟随设备，而不是各窗口各自记一个。
    const MRC_STATE_LABELS = {
      starting: '启动中',
      streaming: '投屏中',
      playing: '投屏中',
      casting: '投屏中',
      connected: '已连接',
      idle: '空闲',
      disconnected: '已断开',
      closed: '已关闭',
      failed: '启动失败',
    }
    function mrcStateText(state) {
      const key = String(state || '').toLowerCase()
      return MRC_STATE_LABELS[key] || (key ? '状态 ' + key : '连接中…')
    }

    function mrcStrategyOf(payload) {
      const status = (payload && payload.status) || {}
      const raw = String(status.effectiveStrategyId || status.strategy || (payload && payload.strategy) || '')
      if (/gray/i.test(raw)) return 'gray'
      if (/rgb/i.test(raw)) return 'rgb'
      return ''
    }

    function download(blob, filename) {
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 5000)
    }

    // 画面：scrcpy H264 流 → WebCodecs 解码 → canvas
    //   上行：canvas 指针事件 → WebSocket JSON → 服务端写 scrcpy 控制通道
    //   兜底：环境没有 WebCodecs 时退回 /remote/screenshot 轮询 + REST 点按
    //   右下角悬浮按钮：截屏（PNG 下载）/ 录屏（WebM 下载）；眼镜立体屏只画左眼
    function ScreenView({ online, serial, displayId, leftOnly, onReset, uxr = true, sessionKey = '' }) {
      const sGetJson = (url, targetSerial) => getJson(url, targetSerial, sessionKey)
      const sPostJson = (url, body, targetSerial) => postJson(url, body, targetSerial, sessionKey)
      const canvasRef = useRef(null)
      const imgRef = useRef(null)
      const dragRef = useRef(null)
      const wsRef = useRef(null)
      const decoderRef = useRef(null)
      const configRef = useRef({ codec: '', width: 0, height: 0 })
      const tsRef = useRef(0)
      const retryRef = useRef(null)
      // 断线重连：1s 起、指数退避到 10s（带抖动）；在线状态变了由 effect 自己重建，不叠加重试
      const retryDelayRef = useRef(1000)
      // 最近一次收到帧的时间：画面活着但服务端已死（半开连接）时靠它主动断链重连
      const lastFrameRef = useRef(0)
      const streamingRef = useRef(false)
      // 服务端 close(1000/stopped) 视为主动停止，不自动重连；其它断开/看门狗触发走退避重连
      const stoppedRef = useRef(false)
      const onlineRef = useRef(online)
      const displayIdRef = useRef(displayId)
      // 面板上的「点此重连」入口：断线或主动停止后由用户点一下重开
      const reopenRef = useRef(null)
      // 建连时刻：连上后迟迟没有 config 说明服务端起不来，超时主动断链重连
      const openAtRef = useRef(0)
      // 收到 end 后等服务端新 config 的兜底计时器：超时仍无画面就断链重连
      const endTimerRef = useRef(null)
      // 控制专用 WebSocket：触摸/桥指令与视频帧分连接，避免 TCP 队头阻塞
      const controlRef = useRef(null)
      // 触摸 move 合并：16ms 内只发最后一次坐标
      const movePointRef = useRef(null)
      const moveTimerRef = useRef(null)
      // 双击接管相机的判定时间
      const [mode, setMode] = useState('idle')
      const [note, setNote] = useState('')
      const [standby, setStandby] = useState(false)
      const standbyRef = useRef(false)
      const scrcpyClientIdRef = useRef(null)
      if (!scrcpyClientIdRef.current) {
        const cryptoObj = globalThis.crypto
        scrcpyClientIdRef.current =
          cryptoObj && typeof cryptoObj.randomUUID === 'function'
            ? cryptoObj.randomUUID()
            : 'scrcpy-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
      }
      const initialVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      const initialFocused = typeof document === 'undefined' || document.hasFocus()
      const docVisibleRef = useRef(initialVisible)
      const docFocusedRef = useRef(initialFocused)
      const scrcpySinceRef = useRef(Date.now())
      const scrcpyInteractAtRef = useRef(Date.now())
      const [shotKey, setShotKey] = useState(Date.now())
      const [recording, setRecording] = useState(false)
      const [recSecs, setRecSecs] = useState(0)
      const [pixelPerfect, setPixelPerfect] = useState(false)
      // 相机接管：右键拖拽旋转、滚轮前后、双击退出（TSF 原点起步，姿态只发给 SDK）
      const [camOn, setCamOn] = useState(false)
      const camRef = useRef({ attached: false, dragging: false, lastX: 0, lastY: 0, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, timer: null, at: 0 })
      const camKeysRef = useRef({})
      const spaceRef = useRef(0)
      // 远程鼠标：画面坐标（16ms 批处理）、左键状态
      const mouseRef = useRef({ px: null, py: null, timer: null, lastX: null, lastY: null, down: false })
      const wrapRef = useRef(null)
      const recRef = useRef(null)
      // 3D 左右分屏屏（眼镜 HDMI）：只画左眼那一半，截屏/录屏天然也是左半
      const leftRef = useRef(Boolean(leftOnly))
      // 服务端已经按 crop 只发左眼时，客户端就不能再裁一次，否则只剩四分之一画面
      const croppedRef = useRef(false)
      // 解码积压时丢掉 delta 帧，等下一个关键帧再恢复
      const skipRef = useRef(false)
      const droppedRef = useRef(0)
      // 解码器创建时间 + 丢帧窗口：长时间运行或短时大量丢帧后在关键帧处重建解码器，清掉累积伪影
      const decoderAtRef = useRef(0)
      // 记住最近一次从 SPS 推出来的合法 codec：解码器重建时 config 里的 'h264' 不能直接用
      const codecRef = useRef('')
      const lastOutRef = useRef(Date.now())
      // 流开头的 SPS/PPS（关键帧里带的）：解码器重建时客户端自己把参数集拼回去，
      // 不必依赖服务端每个关键帧都补（服务端那条是双保险，老进程未必已加载）
      const paramsRef = useRef(null)
      const resetOnKeyRef = useRef(false)
      const dropWinRef = useRef({ at: 0, dropped: 0 })
      // 卡死现场取证：解码器错误事件 + 最近若干帧（长度/头部/关键帧），卡住时挂到 window 供离线分析
      const errLogRef = useRef([])
      const auRingRef = useRef([])
      // 延迟 HUD：喂帧→上屏耗时（解码 + 绘制）的 p50/p95、帧率、丢帧
      const latRef = useRef({ feedQueue: [], samples: [], lastAt: 0, fps: 0, n: 0 })
      const [hud, setHud] = useState('')
      useEffect(() => {
        if (!recording) {
          setRecSecs(0)
          return undefined
        }
        const startedAt = Date.now()
        const timer = setInterval(() => setRecSecs(Math.floor((Date.now() - startedAt) / 1000)), 1000)
        return () => clearInterval(timer)
      }, [recording])
      useEffect(() => {
        leftRef.current = Boolean(leftOnly)
      }, [leftOnly])
      useEffect(() => {
        onlineRef.current = online
      }, [online])
      useEffect(() => {
        displayIdRef.current = displayId
      }, [displayId])
      const pushStreamPresence = () => {
        const ws = wsRef.current
        if (!ws || ws.readyState !== 1) return
        try {
          ws.send(
            JSON.stringify({
              type: 'presence',
              visible: docVisibleRef.current,
              focused: docFocusedRef.current,
              since: scrcpySinceRef.current,
              interactAt: scrcpyInteractAtRef.current,
            }),
          )
        } catch {
          /* 已断 */
        }
      }
      const markStreamInteract = () => {
        scrcpyInteractAtRef.current = Date.now()
        docFocusedRef.current = true
        pushStreamPresence()
      }
      useEffect(() => {
        const onVisibility = () => {
          docVisibleRef.current = document.visibilityState !== 'hidden'
          if (!docVisibleRef.current) docFocusedRef.current = false
          pushStreamPresence()
        }
        const onFocus = () => {
          docFocusedRef.current = true
          scrcpyInteractAtRef.current = Date.now()
          pushStreamPresence()
        }
        const onBlur = () => {
          docFocusedRef.current = false
          pushStreamPresence()
        }
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('focus', onFocus)
        window.addEventListener('blur', onBlur)
        return () => {
          document.removeEventListener('visibilitychange', onVisibility)
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('blur', onBlur)
        }
      }, [])
      const webCodecs = typeof VideoDecoder === 'function'
      const live = mode === 'live'

      // 无 WebCodecs：退回截图轮询
      useEffect(() => {
        if (online && webCodecs) return undefined
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') setShotKey(Date.now())
        }, SHOT_MS)
        return () => clearInterval(timer)
      }, [online, webCodecs])

      useEffect(() => {
        if (!online || !webCodecs) {
          setMode('idle')
          return undefined
        }
        let closed = false
        let watchdog = null
        let queueGuard = null
        let queueGuardStuck = 0
        // 解码器错误后画面自愈重建：等新解码器真正输出第一帧再把 UI 从 error 恢复 live
        let decoderErrorRecovering = false
        // queueGuard 自动重建解码器后的提示：等新解码器出帧时一并清掉
        let decoderNoticePending = false

        const closeDecoder = () => {
          const decoder = decoderRef.current
          decoderRef.current = null
          if (decoder) {
            try {
              decoder.close()
            } catch {
              /* 已关闭 */
            }
          }
        }

        const handleDecoderError = (error, source = null) => {
          if (closed) return
          // 旧解码器迟到/重复的 error 不能关掉当前新解码器或覆盖非 decoder 状态
          if (source && decoderRef.current !== source) return
          const rec = {
            at: Date.now(),
            name: error && error.name ? error.name : 'DecoderError',
            message: error && error.message ? error.message : String(error),
          }
          errLogRef.current.push(rec)
          if (errLogRef.current.length > 20) errLogRef.current.shift()
          // 解码器进入错误态后必须销毁并等下一个关键帧重建；
          // 否则 decoder.state 一直不是 configured，后续帧全部被 return 掉（画面永久定格）
          closeDecoder()
          resetOnKeyRef.current = true
          decoderErrorRecovering = true
          decoderNoticePending = false
          setNote('解码失败，正在重建：' + rec.message)
          setMode('error')
        }

        // 服务端只给 'h264'，WebCodecs 需要 avc1.PPCCLL：从关键帧 SPS 里推
        const codecFromAnnexB = (unit) => {
          for (let i = 0; i + 6 < unit.length; i += 1) {
            if (unit[i] !== 0 || unit[i + 1] !== 0 || unit[i + 2] !== 1) continue
            if ((unit[i + 3] & 0x1f) !== 7) continue
            const hex = (n) => n.toString(16).padStart(2, '0')
            return 'avc1.' + hex(unit[i + 4]) + hex(unit[i + 5]) + hex(unit[i + 6])
          }
          return ''
        }

        // 从一帧里抽出 SPS(7)/PPS(8) 的完整 NAL（带起始码），缓存给解码器重建用
        const extractParams = (unit) => {
          const parts = []
          for (let i = 0; i + 4 < unit.length; i += 1) {
            if (unit[i] !== 0 || unit[i + 1] !== 0) continue
            const sc = unit[i + 2] === 1 ? 3 : unit[i + 2] === 0 && unit[i + 3] === 1 ? 4 : 0
            if (!sc) continue
            const type = unit[i + sc] & 0x1f
            if (type !== 7 && type !== 8) continue
            let j = i + sc + 1
            while (j + 3 < unit.length) {
              if (unit[j] === 0 && unit[j + 1] === 0 && (unit[j + 2] === 1 || (unit[j + 2] === 0 && unit[j + 3] === 1))) break
              j += 1
            }
            parts.push(unit.slice(i, j))
            i = j - 1
          }
          if (!parts.length) return null
          const total = parts.reduce((n, p) => n + p.length, 0)
          const out = new Uint8Array(total)
          let off = 0
          for (const p of parts) { out.set(p, off); off += p.length }
          return out
        }

        const hasSps = (unit) => {
          for (let i = 0; i + 4 < unit.length; i += 1) {
            if (unit[i] === 0 && unit[i + 1] === 0 && (unit[i + 2] === 1 || (unit[i + 2] === 0 && unit[i + 3] === 1))) {
              const sc = unit[i + 2] === 1 ? 3 : 4
              if ((unit[i + sc] & 0x1f) === 7) return true
            }
          }
          return false
        }

        const ensureDecoder = (codec) => {
          const existing = decoderRef.current
          if (existing && existing.state === 'configured') return existing
          if (existing) {
            decoderRef.current = null
            try {
              existing.close()
            } catch {
              /* ignore */
            }
          }
          if (!/^avc[13]\.[0-9a-f]{6}$/i.test(codec || '')) return null
          let decoder = null
          decoder = new VideoDecoder({
            output: (frame) => {
              // 已卸载/已换新解码器（错误重建、standby、reset、重连）后的迟到输出直接丢弃
              if (closed || decoderRef.current !== decoder) {
                try {
                  frame.close()
                } catch {
                  /* ignore */
                }
                return
              }
              lastOutRef.current = Date.now()
              const lat = latRef.current
              const feedAt = lat.feedQueue.length ? lat.feedQueue.shift() : 0
              const canvas = canvasRef.current
              if (canvas) {
                const width =
                  leftRef.current && !croppedRef.current
                    ? Math.max(1, Math.floor(frame.displayWidth / 2))
                    : frame.displayWidth
                if (canvas.width !== width) canvas.width = width
                if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight
                // alpha:false：不透明画布，避免解码帧带 alpha 时与上一帧混合（长时间运行后的「拖影」）
                const ctx = canvas.getContext('2d', { alpha: false })
                if (ctx) {
                  try {
                    ctx.drawImage(frame, 0, 0, width, frame.displayHeight, 0, 0, width, frame.displayHeight)
                  } catch {
                    /* 绘制异常不能跳过 frame.close()，否则 VideoFrame 泄漏 */
                  }
                }
              }
              // 关键帧重建的新解码器已真正出帧：清除 error 重建态，恢复 live（否则 overlay 永远停在「流断开」）；
              // 只允许当前流仍处于正常播放态时恢复，避免覆盖 evicted/ended/standby 等状态
              if (decoderErrorRecovering) {
                if (!standbyRef.current && !stoppedRef.current) {
                  decoderErrorRecovering = false
                  decoderNoticePending = false
                  setMode('live')
                  setNote('')
                }
              } else if (decoderNoticePending) {
                decoderNoticePending = false
                setNote('')
              }
              const now = performance.now()
              if (feedAt) {
                const samples = lat.samples
                samples.push(now - feedAt)
                if (samples.length > 120) samples.shift()
                if (lat.lastAt) {
                  const dt = now - lat.lastAt
                  // 上限 240fps：解码器追赶时会瞬间连吐多帧，不设上限会显示成几千 fps
                  const inst = dt > 0 ? Math.min(240, 1000 / dt) : 0
                  if (inst) lat.fps = lat.fps ? lat.fps * 0.85 + inst * 0.15 : inst
                }
                lat.lastAt = now
                lat.n += 1
                if (lat.n % 15 === 0) {
                  const sorted = samples.slice().sort((a, b) => a - b)
                  const pick = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] : 0)
                  const cfg = configRef.current
                  const size = cfg && cfg.width && cfg.height ? cfg.width + '×' + cfg.height + ' · ' : ''
                  setHud(
                    size + '上屏 p50 ' + pick(0.5).toFixed(1) + 'ms · p95 ' + pick(0.95).toFixed(1) +
                    'ms · ' + lat.fps.toFixed(0) + 'fps · 丢 ' + droppedRef.current,
                  )
                }
              }
              frame.close()
            },
            error: (error) => handleDecoderError(error, decoder),
          })
          try {
            decoder.configure({
              codec: codec.toLowerCase(),
              optimizeForLatency: true,
              avc: { format: 'annexb' },
              // 优先硬件解码：眼镜屏 1920×1200 的软件解码会把队列堆起来，画面延迟随之变大
              hardwareAcceleration: 'prefer-hardware',
            })
          } catch (error) {
            decoderErrorRecovering = true
            decoderNoticePending = false
            setNote('解码器配置失败：' + (error && error.message ? error.message : String(error)))
            setMode('error')
            try {
              decoder.close()
            } catch {
              /* ignore */
            }
            return null
          }
          decoderRef.current = decoder
          decoderAtRef.current = Date.now()
          lastOutRef.current = Date.now()
          tsRef.current = 0
          return decoder
        }

        const onText = (raw) => {
          let msg = null
          try {
            msg = JSON.parse(raw)
          } catch {
            return
          }
          if (!msg) return
          if (msg.type === 'config') {
            standbyRef.current = false
            decoderErrorRecovering = false
            decoderNoticePending = false
            setStandby(false)
            croppedRef.current = Boolean(msg.cropped)
            const codec = msg.codec
            if (codec !== configRef.current.codec) closeDecoder()
            configRef.current = { codec, width: msg.width || 0, height: msg.height || 0 }
            const canvas = canvasRef.current
            // 尺寸不变就别动 canvas：赋值 width/height 会清空画面，重连时会闪一下黑。
            if (canvas && msg.width && (canvas.width !== msg.width || canvas.height !== msg.height)) {
              canvas.width = msg.width
              canvas.height = msg.height
            }
            setMode('live')
            setNote('')
            streamingRef.current = true
            lastFrameRef.current = Date.now()
            retryDelayRef.current = 1000
            if (endTimerRef.current) {
              clearTimeout(endTimerRef.current)
              endTimerRef.current = null
            }
          } else if (msg.type === 'state') {
            decoderErrorRecovering = false
            decoderNoticePending = false
            if (msg.state === 'standby') {
              standbyRef.current = true
              setStandby(true)
              streamingRef.current = false
              closeDecoder()
              setMode('standby')
              setNote('')
            } else if (msg.state === 'active') {
              standbyRef.current = false
              setStandby(false)
              closeDecoder()
              skipRef.current = true
              streamingRef.current = false
              openAtRef.current = Date.now()
              lastFrameRef.current = Date.now()
              setMode('connecting')
              setNote('')
              if (endTimerRef.current) {
                clearTimeout(endTimerRef.current)
                endTimerRef.current = null
              }
            }
          } else if (msg.type === 'error') {
            decoderErrorRecovering = false
            decoderNoticePending = false
            if (!standbyRef.current) {
              setMode('error')
              setNote(msg.message || '流启动失败')
            }
          } else if (msg.type === 'end') {
            // 服务端会话结束：连接保持不动，hub 重建会话后会在这条连接上重新推 config
            if (standbyRef.current && msg.reason !== 'evicted') return
            decoderErrorRecovering = false
            decoderNoticePending = false
            streamingRef.current = false
            if (msg.reason === 'evicted') {
              stoppedRef.current = true
              setMode('idle')
              setNote('其他窗口已接管画面，本窗口已暂停')
            } else {
              setMode('error')
              setNote('服务端会话已结束，等待恢复…')
              if (endTimerRef.current) clearTimeout(endTimerRef.current)
              endTimerRef.current = setTimeout(() => {
                endTimerRef.current = null
                if (closed || streamingRef.current || stoppedRef.current) return
                try {
                  wsRef.current && wsRef.current.close()
                } catch {
                  /* ignore */
                }
              }, 8000)
            }
          } else if (msg.type === 'control') {
            // 控制指令的回执（占用同一条流连接，不回显）
          }
        }

        // 解码积压保护：浏览器解码跟不上时（眼镜屏像素多），若继续无脑喂帧，
        // WebCodecs 队列会越积越长，画面延迟从几十毫秒滚到几百毫秒。
        // 队列超阈值时丢弃 delta 帧，直到下一个关键帧再恢复，保证「显示的是最新的帧」。
        // 阈值 15（30fps 下约 0.5s 积压）才动手：3~5 帧的瞬时抖动解码器自己就能追上，
        // 触发过早会白白丢到下一个 IDR（之前 2 帧阈值 + 10s IDR = 画面冻十几秒）。
        const MAX_DECODE_QUEUE = Number(globalThis.__ROKID_REMOTE_MAXQ) || 15
        const onBinary = (buffer) => {
          lastFrameRef.current = Date.now()
          // 等 config 到了再喂解码器：重进面板时帧可能比 config 先到，
          // 此时没有正确的尺寸/参数，先建解码器会花屏，config 一到又要重建（画面闪黑）。
          if (!configRef.current || !configRef.current.width) return
          const bytes = new Uint8Array(buffer)
          if (bytes.length < 2) return
          const isKey = bytes[0] === 1
          const unit = bytes.subarray(1)
          const spsCodec = codecFromAnnexB(unit)
          if (spsCodec) codecRef.current = spsCodec
          const seenParams = extractParams(unit)
          if (seenParams) paramsRef.current = seenParams
          // 长时间运行后硬件解码器可能累积伪影（画面拖影）：在关键帧处定期重建解码器；
          // 短时间大量丢帧（参考链断裂）也重建，避免残影越积越多。
          const nowAt = Date.now()
          const win = dropWinRef.current
          if (nowAt - win.at > 5000) {
            dropWinRef.current = { at: nowAt, dropped: droppedRef.current }
          } else if (droppedRef.current - win.dropped > 300) {
            resetOnKeyRef.current = true
          }
          if (isKey && (resetOnKeyRef.current || nowAt - decoderAtRef.current > 20 * 60 * 1000)) {
            resetOnKeyRef.current = false
            if (decoderRef.current) closeDecoder()
          }
          let decoder = decoderRef.current
          if (!decoder || decoder.state !== 'configured') {
            const codec = spsCodec || codecRef.current || configRef.current.codec
            decoder = ensureDecoder(codec)
            if (!decoder) return
            // 中途新建的解码器（例如晚加入只收到 SPS/PPS 参数集）：必须等关键帧，
            // 直接喂 delta 会报 "A key frame is required after configure()"。
            skipRef.current = !isKey
          }
          // 新建的 WebCodecs 解码器没有 SPS/PPS 就解不了 IDR：把缓存的参数集拼在关键帧前，
          // 这样解码器坏掉后不依赖服务端补参数集，刷新即可恢复
          if (isKey && !hasSps(unit) && paramsRef.current) {
            const merged = new Uint8Array(paramsRef.current.length + unit.length)
            merged.set(paramsRef.current, 0)
            merged.set(unit, paramsRef.current.length)
            unit = merged
          }
          if (!isKey) {
            if (skipRef.current) {
              droppedRef.current += 1
              return
            }
            if (decoder.decodeQueueSize > MAX_DECODE_QUEUE) {
              skipRef.current = true
              droppedRef.current += 1
              return
            }
          } else {
            skipRef.current = false
          }
          if (globalThis.__ROKID_REMOTE_DEBUG__) {
            globalThis.__rokidRemoteDecode = { dropped: droppedRef.current, queue: decoder.decodeQueueSize, skipped: skipRef.current }
          }
          tsRef.current += 33333
          {
            const q = latRef.current.feedQueue
            q.push(performance.now())
            if (q.length > 8) q.shift()
          }
          {
            const one = auRingRef.current
            one.push({
              at: Date.now(),
              key: isKey,
              len: unit.length,
              head: Array.prototype.map.call(unit.subarray(0, 48), (x) => x.toString(16).padStart(2, '0')).join(''),
            })
            if (one.length > 60) one.shift()
          }
          try {
            decoder.decode(
              new EncodedVideoChunk({
                type: isKey ? 'key' : 'delta',
                timestamp: tsRef.current,
                data: unit,
              }),
            )
          } catch (error) {
            setNote('喂帧失败：' + (error && error.message ? error.message : String(error)))
          }
        }

        // 断线重连：设备离线时直接停手（等 online 翻转由 effect 重建），在线时按退避重试，
        // 不再固定 3s 无限打服务端（多个页签会一起刷，把 adb/scrcpy 起停搞成风暴）。
        const scheduleRetry = () => {
          if (closed || stoppedRef.current || retryRef.current) return
          if (!onlineRef.current) {
            setMode('idle')
            // 设备离线时不再永久停手：3s 后再探，等状态刷新/设备回来自动接上
            retryRef.current = setTimeout(() => {
              retryRef.current = null
              scheduleRetry()
            }, 3000)
            return
          }
          const delay = Math.min(10_000, retryDelayRef.current) + Math.floor(Math.random() * 300)
          retryDelayRef.current = Math.min(10_000, retryDelayRef.current * 2)
          retryRef.current = setTimeout(() => {
            retryRef.current = null
            open()
          }, delay)
        }

        const open = () => {
          if (closed) return
          if (retryRef.current) {
            clearTimeout(retryRef.current)
            retryRef.current = null
          }
          // 重连前先关掉旧连接，否则会同时存在两条 ws：双倍解码、旧连接的 close 还会反过来杀新解码器
          const previous = wsRef.current
          wsRef.current = null
          if (previous) {
            try {
              previous.close()
            } catch {
              /* ignore */
            }
          }
          stoppedRef.current = false
          streamingRef.current = false
          decoderErrorRecovering = false
          decoderNoticePending = false
          lastFrameRef.current = Date.now()
          openAtRef.current = Date.now()
          setMode('connecting')
          const params = []
          if (serial) params.push('serial=' + encodeURIComponent(serial))
          if (sessionKey) params.push('session=' + encodeURIComponent(sessionKey))
          const currentDisplayId = displayIdRef.current
          if (currentDisplayId !== null && currentDisplayId !== undefined) {
            params.push('displayId=' + encodeURIComponent(String(currentDisplayId)))
          }
          params.push('bitRate=' + encodeURIComponent(String(streamBitRate())))
          params.push('visible=' + (docVisibleRef.current ? '1' : '0'))
          params.push('focused=' + (docFocusedRef.current ? '1' : '0'))
          params.push('since=' + encodeURIComponent(String(scrcpySinceRef.current)))
          params.push('interactAt=' + encodeURIComponent(String(scrcpyInteractAtRef.current)))
          if (scrcpyClientIdRef.current) params.push('clientId=' + encodeURIComponent(String(scrcpyClientIdRef.current)))
          const query = params.length ? '?' + params.join('&') : ''
          let ws = null
          try {
            ws = new WebSocket(streamOrigin() + STREAM_PATH + query)
          } catch (error) {
            setMode('error')
            setNote('WebSocket 建连失败：' + (error && error.message ? error.message : String(error)))
            scheduleRetry()
            return
          }
          ws.binaryType = 'arraybuffer'
          const sock = ws
          wsRef.current = ws
          ws.onopen = () => {
            if (sock !== wsRef.current) return
            lastFrameRef.current = Date.now()
            pushStreamPresence()
          }
          ws.onmessage = (event) => {
            if (sock !== wsRef.current) return
            if (typeof event.data === 'string') onText(event.data)
            else onBinary(event.data)
          }
          ws.onclose = (event) => {
            if (closed || sock !== wsRef.current) return
            streamingRef.current = false
            standbyRef.current = false
            decoderErrorRecovering = false
            decoderNoticePending = false
            setStandby(false)
            closeDecoder()
            // evicted 是「别的窗口接管」，本窗口不该抢回来；stopped 是服务端重建会话
            // （换参数/重启），应当自动连回去，否则重开一次会话面板就永远停在断路态。
            if (event && event.code === 1000 && event.reason === 'evicted') {
              stoppedRef.current = true
              setMode('idle')
              setNote('其他窗口已接管画面，本窗口已暂停')
              return
            }
            if (event && event.code === 1000 && event.reason === 'stopped') {
              setMode('error')
              setNote('服务端已停止会话，正在重连…')
              scheduleRetry()
              return
            }
            setMode('error')
            scheduleRetry()
          }
          ws.onerror = () => {
            /* onclose 里统一处理 */
          }
        }

        reopenRef.current = open
        // 验证钩子：人为触发真实 decoder error 路径，观察下一个关键帧自愈时 UI 是否恢复 live
        globalThis.__rokidForceDecoderError = () => {
          skipRef.current = true
          handleDecoderError(new Error('forced decoder error'), decoderRef.current)
        }
        open()
        // 控制小通道：与视频帧分离；断开后 1s 重连（设备在线时）
        let controlClosed = false
        const openControl = () => {
          if (closed || controlClosed) return
          let cws = null
          try {
            const cq = []
            if (serial) cq.push('serial=' + encodeURIComponent(serial))
            if (sessionKey) cq.push('session=' + encodeURIComponent(sessionKey))
            if (scrcpyClientIdRef.current) cq.push('clientId=' + encodeURIComponent(String(scrcpyClientIdRef.current)))
            const q = cq.length ? '?' + cq.join('&') : ''
            cws = new WebSocket(streamOrigin() + '/remote/control' + q)
          } catch {
            return
          }
          controlRef.current = cws
          cws.onclose = () => {
            if (controlRef.current === cws) controlRef.current = null
            if (!closed && !controlClosed && onlineRef.current) {
              setTimeout(() => {
                if (!closed && !controlClosed && !controlSocket()) openControl()
              }, 1000)
            }
          }
          cws.onerror = () => {
            /* onclose 里统一处理 */
          }
        }
        openControl()
        // 画面冻结检测：活着但超过 6s 没收到任何帧（TCP 半开、服务端会话僵死）就主动断链重连
        watchdog = setInterval(() => {
          if (closed || stoppedRef.current || standbyRef.current) return
          const sock = wsRef.current
          if (!sock) {
            scheduleRetry()
            return
          }
          if (!streamingRef.current) {
            // 连上了但 10s 还没等到 config（服务端起不来/半开连接），主动断链重连
            if (Date.now() - openAtRef.current > 10_000) {
              try {
                sock.close()
              } catch {
                /* ignore */
              }
            }
            return
          }
          if (Date.now() - lastFrameRef.current > 6000) {
            streamingRef.current = false
            try {
              wsRef.current && wsRef.current.close()
            } catch {
              /* ignore */
            }
          }
        }, 2000)
        // 解码队列卡死检测：解码器假死时队列只进不出（画布定格），持续积压 3s 就销毁重建，
        // 等下一个关键帧自动恢复，不需要用户手动刷新面板。
        queueGuard = setInterval(() => {
          const decoder = decoderRef.current
          if (closed || !decoder || decoder.state !== 'configured') {
            queueGuardStuck = 0
            return
          }
          if (decoder.state === 'configured' && Date.now() - lastOutRef.current > 8000 && Date.now() - lastFrameRef.current < 2000) {
            closeDecoder()
            skipRef.current = true
            decoderNoticePending = true
            setNote('解码器无输出，已自动重建')
            queueGuardStuck = 0
            return
          }
          if (decoder.decodeQueueSize > 6) {
            queueGuardStuck += 1
            if (queueGuardStuck >= 3) {
              queueGuardStuck = 0
              // 先把现场留下来：队列/状态/错误事件/卡住前的帧头，便于定位是坏帧还是解码器自身卡死
              globalThis.__rokidRemoteStall = {
                at: Date.now(),
                queue: decoder.decodeQueueSize,
                state: decoder.state,
                dropped: droppedRef.current,
                errors: errLogRef.current.slice(),
                frames: auRingRef.current.slice(),
              }
              closeDecoder()
              skipRef.current = true
              decoderNoticePending = true
              setNote('解码器积压，已自动重启解码')
            }
          } else {
            queueGuardStuck = 0
          }
        }, 1000)
        return () => {
          closed = true
          decoderErrorRecovering = false
          decoderNoticePending = false
          controlClosed = true
          reopenRef.current = null
          if (globalThis.__rokidForceDecoderError) delete globalThis.__rokidForceDecoderError
          // 卸载/流重建时主动释放设备端相机接管与输入通道，避免残留到下次进入（之前只能重启 app）
          if (camRef.current.attached) {
            camRef.current.attached = false
            setCamOn(false)
            try {
              sendControl('camera.detach', {}).catch(() => {})
              sendControl('input.deactivate', {}).catch(() => {})
            } catch {
              /* ignore */
            }
          }
          if (watchdog) clearInterval(watchdog)
          if (queueGuard) clearInterval(queueGuard)
          if (moveTimerRef.current) {
            clearTimeout(moveTimerRef.current)
            moveTimerRef.current = null
          }
          movePointRef.current = null
          const cws = controlRef.current
          controlRef.current = null
          if (cws) {
            try {
              cws.close()
            } catch {
              /* ignore */
            }
          }
          if (retryRef.current) clearTimeout(retryRef.current)
          if (endTimerRef.current) {
            clearTimeout(endTimerRef.current)
            endTimerRef.current = null
          }
          streamingRef.current = false
          const ws = wsRef.current
          wsRef.current = null
          if (ws) {
            try {
              ws.close()
            } catch {
              /* ignore */
            }
          }
          closeDecoder()
        }
      }, [online, serial, webCodecs, sessionKey])

      const pointOf = (event) => {
        const el = live ? canvasRef.current : imgRef.current
        if (!el) return null
        const rect = el.getBoundingClientRect()
        if (!rect.width || !rect.height) return null
        return {
          x: (event.clientX - rect.left) / rect.width,
          y: (event.clientY - rect.top) / rect.height,
          rect,
        }
      }

      // 控制通道优先走 /remote/control（小消息专用连接），旧服务端没有这条连接时回落视频 WS
      const controlSocket = () => {
        const c = controlRef.current
        return c && c.readyState === 1 ? c : null
      }
      const sendTouchNow = (target, action, point) => {
        // 画面只画了左半，触摸坐标也要折算回设备左半（否则点到的是中间那条缝）；
        // 服务端已经 crop 成单眼时，坐标就是整幅，不能再折半。
        const x = leftRef.current && !croppedRef.current ? point.x / 2 : point.x
        try {
          target.send(JSON.stringify({ type: 'touch', action, x, y: point.y }))
          return true
        } catch {
          return false
        }
      }
      const flushMove = () => {
        if (moveTimerRef.current) {
          clearTimeout(moveTimerRef.current)
          moveTimerRef.current = null
        }
        const pending = movePointRef.current
        movePointRef.current = null
        if (pending && pending.socket.readyState === 1) sendTouchNow(pending.socket, 'move', pending)
      }
      const sendTouch = (action, point) => {
        if (!live) return false
        const target = controlSocket() || wsRef.current
        if (!target || target.readyState !== 1) return false
        if (action === 'move') {
          // move 高频：16ms 合并，只发最后一次坐标（down/up 必须先冲刷，避免顺序错）
          movePointRef.current = { x: point.x, y: point.y, socket: target }
          if (!moveTimerRef.current) moveTimerRef.current = setTimeout(flushMove, 8)
          return true
        }
        flushMove()
        return sendTouchNow(target, action, point)
      }

      // ── 相机接管（右键）──────────────────────────────────────────────
      const bridgeTool = (tool, args) => sPostJson('/remote/bridge', { tool, args: args || {} }, serial)

      // 控制指令优先复用实时流的长连接：每条指令省掉一次 HTTP + WS 建连，指针类事件延迟低一个量级
      const sendControl = (tool, args) => {
        const ws = controlSocket() || wsRef.current
        if (ws && ws.readyState === 1) {
          try {
            ws.send(JSON.stringify({ type: 'control', tool, args: args || {} }))
            return Promise.resolve({ ok: true, tool })
          } catch {
            /* 落到 HTTP */
          }
        }
        return bridgeTool(tool, args)
      }

      // 远程鼠标：画面坐标（0..1）批处理，16ms 发一次 input.pointer（编辑器式绝对指向）
      const flushPointer = () => {
        const m = mouseRef.current
        if (m.timer) {
          clearTimeout(m.timer)
          m.timer = null
        }
        if (m.px === null || m.py === null) return
        const x = m.px
        const y = m.py
        m.px = null
        m.py = null
        sendControl('input.pointer', { x, y }).catch(() => {})
      }

      const queuePointer = (x, y) => {
        const m = mouseRef.current
        m.px = x
        m.py = y
        if (!m.timer) m.timer = setTimeout(flushPointer, 8)
      }

      const flushPose = () => {
        const cam = camRef.current
        if (cam.timer) {
          clearTimeout(cam.timer)
          cam.timer = null
        }
        if (!cam.attached) return
        const wait = 60 - (Date.now() - cam.at)
        if (wait > 0) {
          cam.timer = setTimeout(flushPose, wait)
          return
        }
        cam.at = Date.now()
        sendControl('camera.set_pose', { x: cam.x, y: cam.y, z: cam.z, yaw: cam.yaw, pitch: cam.pitch }).catch(() => {})
      }

      const detachCamera = async () => {
        const cam = camRef.current
        if (!cam.attached) return
        cam.attached = false
        cam.dragging = false
        setCamOn(false)
        const m = mouseRef.current
        if (m.down) {
          m.down = false
          sendControl('input.click_up', {}).catch(() => {})
        }
        m.px = null
        m.py = null
        m.lastX = null
        m.lastY = null
        sendControl('input.deactivate', {}).catch(() => {})
        try {
          await bridgeTool('camera.detach', {})
        } catch {
          /* 忽略：设备掉线时解挂也可能失败 */
        }
      }

      // R 键：控制器位姿归零（原点 + 无旋转），相机视角回默认；双击 Space 退出接管
      const resetCameraPose = () => {
        const cam = camRef.current
        if (!cam.attached) return
        cam.x = 0
        cam.y = 0
        cam.z = 0
        cam.yaw = 0
        cam.pitch = 0
        if (cam.timer) {
          clearTimeout(cam.timer)
          cam.timer = null
        }
        cam.at = Date.now()
        bridgeTool('camera.set_pose', { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }).catch(() => {})
      }

      const attachCamera = async () => {
        const cam = camRef.current
        if (!uxr || cam.attached) return cam.attached
        try {
          const state = await sGetJson('/remote/state', serial)
          const bridge = state && state.bridge
          if (!bridge || !bridge.configured) await sPostJson('/remote/bridge/connect', {}, serial)
          const out = await bridgeTool('camera.attach', {})
          if (out && out.ok) {
            cam.attached = true
            cam.x = 0
            cam.y = 0
            cam.z = 0
            cam.yaw = 0
            cam.pitch = 0
            setCamOn(true)
            setNote('')
            sendControl('input.activate', {}).catch(() => {})
            return true
          }
          setNote('相机接管失败：' + (errorText(out) || '未知错误'))
        } catch (error) {
          setNote('相机接管失败：' + (error && error.message ? error.message : String(error)))
        }
        return false
      }

      const onPointerDown = (event) => {
        event.preventDefault()
        // 捕获指针：拖出画面后仍能收到 pointermove/up，否则 click_up 永远发不出去
        const captureEl = event.currentTarget
        if (captureEl && typeof captureEl.setPointerCapture === 'function' && event.pointerId !== undefined) {
          try {
            captureEl.setPointerCapture(event.pointerId)
          } catch {
            /* ignore */
          }
        }
        if (event.button === 2) {
          if (!uxr) return
          const cam = camRef.current
          cam.dragging = true
          cam.lastX = event.clientX
          cam.lastY = event.clientY
          if (!cam.attached) attachCamera()
          return
        }
        if (!camRef.current.attached) {
          // Rokid 设备（具备 UXR 控制器能力）：单击画面进入相机接管；
          // 普通设备（手机等）：走 scrcpy 触摸注入（点击/滑动）
          if (uxr && event.button === 0) {
            attachCamera()
            return
          }
          if (event.button !== 0) return
          const p = pointOf(event)
          if (!p) return
          // 手机等普通设备：优先走 scrcpy 控制通道触摸注入；控制通道没就绪时
          // 松开后回退 HTTP tap/swipe（adb input）兜底，保证一定能控
          const viaControl = Boolean(live && sendTouch('down', p))
          dragRef.current = { start: p, at: Date.now(), last: p, viaControl }
          return
        }
        // 已接管：左键就是设备侧的鼠标左键（SDK Mouse 模块选中/触发）
        if (event.button === 0) {
          const m = mouseRef.current
          m.down = true
          const el = canvasRef.current
          if (el) {
            const rect = el.getBoundingClientRect()
            if (rect.width && rect.height) {
              // 画面归一化坐标：以当前显示的画面（立体时为左眼图）为基准，0..1 左上原点
              const x = (event.clientX - rect.left) / rect.width
              const y = (event.clientY - rect.top) / rect.height
              queuePointer(Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y)))
            }
          }
          sendControl('input.click_down', {}).catch(() => {})
          return
        }
        const p = pointOf(event)
        if (!p) return
        dragRef.current = { start: p, at: Date.now() }
        if (live) sendTouch('down', p)
      }

      const onPointerMove = (event) => {
        const cam = camRef.current
        if (cam.dragging) {
          const dx = event.clientX - cam.lastX
          const dy = event.clientY - cam.lastY
          cam.lastX = event.clientX
          cam.lastY = event.clientY
          if (cam.attached && (dx || dy)) {
            // Unity 约定：yaw 正方向向右看、pitch 正方向向下看，拖动与视线同向
            cam.yaw = ((cam.yaw + dx * CAM_ROTATE_DEG_PER_PX + 180) % 360 + 360) % 360 - 180
            cam.pitch = Math.max(-80, Math.min(80, cam.pitch + dy * CAM_ROTATE_DEG_PER_PX))
            flushPose()
          }
          return
        }
        if (cam.attached) {
          const el = canvasRef.current
          if (!el) return
          const rect = el.getBoundingClientRect()
          if (!rect.width || !rect.height) return
          // 与按下同一坐标系：当前显示画面的归一化坐标
          const x = (event.clientX - rect.left) / rect.width
          const y = (event.clientY - rect.top) / rect.height
          queuePointer(Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y)))
          return
        }
        if (!dragRef.current) return
        const p = pointOf(event)
        if (!p) return
        dragRef.current.last = p
        if (dragRef.current.viaControl && live) sendTouch('move', p)
      }

      const releasePointer = () => {
        const m = mouseRef.current
        if (m.down) {
          m.down = false
          flushPointer()
          sendControl('input.click_up', {}).catch(() => {})
        }
        if (camRef.current.dragging) camRef.current.dragging = false
        const drag = dragRef.current
        dragRef.current = null
        // 取消/丢失指针捕获：scrcpy 触摸已 down 过，补发 up 避免设备端手指一直按着
        if (drag && drag.viaControl && live) sendTouch('up', drag.last || drag.start)
      }
      const onPointerCancel = () => releasePointer()
      // 浏览器强制收走 pointer capture 时也要释放，否则设备端 click_up 发不出去
      const onLostPointerCapture = () => releasePointer()

      const onPointerUp = (event) => {
        if (event.button === 2) {
          camRef.current.dragging = false
          return
        }
        const m = mouseRef.current
        if (event.button === 0 && m.down) {
          m.down = false
          flushPointer()
          sendControl('input.click_up', {}).catch(() => {})
          return
        }
        const drag = dragRef.current
        dragRef.current = null
        if (!drag) return
        const p = pointOf(event) || drag.last || drag.start
        if (drag.viaControl && live && sendTouch('up', p)) return
        // scrcpy 控制通道不可用/未就绪：回退 adb input tap / swipe
        const dx = (p.x - drag.start.x) * p.rect.width
        const dy = (p.y - drag.start.y) * p.rect.height
        if (Math.hypot(dx, dy) <= TAP_SLOP) {
          sPostJson('/remote/tap', { x: p.x, y: p.y }, serial)
        } else {
          sPostJson(
            '/remote/swipe',
            {
              from: drag.start,
              to: p,
              durationMs: Math.max(80, Math.min(1200, Date.now() - drag.at)),
            },
            serial,
          )
        }
      }

      const stopRecording = useCallback(() => {
        const current = recRef.current
        recRef.current = null
        if (current && current.recorder && current.recorder.state !== 'inactive') {
          try {
            current.recorder.stop()
          } catch {
            /* 已停止 */
          }
        }
        if (current && current.timer) clearInterval(current.timer)
      }, [])

      const takeShot = useCallback(async () => {
        const canvas = canvasRef.current
        if (live && canvas && canvas.width) {
          canvas.toBlob((blob) => {
            if (blob) download(blob, 'rokid-remote-shot-' + stamp() + '.png')
          }, 'image/png')
          return
        }
        try {
          const res = await fetch(withSerialUrl('/remote/screenshot?t=' + Date.now(), serial), {
            credentials: 'same-origin',
            headers: sessionHeaders(sessionKey),
          })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          download(await res.blob(), 'rokid-remote-shot-' + stamp() + '.png')
        } catch (error) {
          setNote('截屏失败：' + (error && error.message ? error.message : String(error)))
        }
      }, [live, sessionKey, serial])

      const startRecording = useCallback(() => {
        const canvas = canvasRef.current
        if (!canvas || typeof canvas.captureStream !== 'function' || typeof MediaRecorder !== 'function') {
          setNote('当前环境不支持画面录制（需要 Canvas captureStream + MediaRecorder）')
          return
        }
        const stream = canvas.captureStream(30)
        const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
        const mime = candidates.find((item) => MediaRecorder.isTypeSupported(item))
        if (!mime) {
          setNote('当前环境没有可用的 WebM 录制编码')
          return
        }
        const chunks = []
        const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000 })
        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size) chunks.push(event.data)
        }
        recorder.onstop = () => {
          const blob = new Blob(chunks, { type: 'video/webm' })
          if (blob.size) download(blob, 'rokid-remote-rec-' + stamp() + '.webm')
          setRecording(false)
        }
        recRef.current = { recorder }
        recorder.start(500)
        setRecording(true)
        setNote('')
      }, [])

      // 右键菜单 / 滚轮需要非被动监听，交给原生事件
      useEffect(() => {
        const el = canvasRef.current
        if (!el) return undefined
        const onContext = (event) => event.preventDefault()
        const onWheel = (event) => {
          if (!uxr) return
          const cam = camRef.current
          if (!cam.attached) return
          event.preventDefault()
          // 滚轮交给设备：抓取时调射线距离、UGUI 区域滚动
          sendControl('input.scroll', { dy: event.deltaY > 0 ? -1 : 1 }).catch(() => {})
        }
        el.addEventListener('contextmenu', onContext)
        el.addEventListener('wheel', onWheel, { passive: false })
        return () => {
          el.removeEventListener('contextmenu', onContext)
          el.removeEventListener('wheel', onWheel)
        }
      }, [webCodecs, online, uxr])

      // WASD 移动 + QE 升降：接管期间按编辑器运行窗口的习惯，按住即持续移动
      useEffect(() => {
        if (!camOn) return undefined
        const onKey = (event) => {
          const target = event.target
          const tag = target && target.tagName
          if (tag === 'INPUT' || tag === 'TEXTAREA' || (target && target.isContentEditable)) return
          const key = String(event.key || '').toLowerCase()
          const isSpace = key === ' ' || key === 'spacebar'
          const isReset = key === 'r'
          const known = key === 'shift' || isSpace || isReset || 'wasdqe'.includes(key)
          if (!known) return
          event.preventDefault()
          if (isReset) {
            if (event.type === 'keydown') resetCameraPose()
            return
          }
          if (isSpace) {
            if (event.type !== 'keydown') return
            const now = Date.now()
            if (now - (spaceRef.current || 0) < 350) {
              spaceRef.current = 0
              detachCamera()
            } else {
              spaceRef.current = now
            }
            return
          }
          if (event.type === 'keydown') camKeysRef.current[key] = true
          else delete camKeysRef.current[key]
        }
        const down = (event) => onKey(event)
        const up = (event) => onKey(event)
        window.addEventListener('keydown', down)
        window.addEventListener('keyup', up)
        return () => {
          window.removeEventListener('keydown', down)
          window.removeEventListener('keyup', up)
          camKeysRef.current = {}
        }
      }, [camOn])

      useEffect(() => {
        if (!camOn) return undefined
        const timer = setInterval(() => {
          const cam = camRef.current
          const keys = camKeysRef.current
          const forward = (keys.w ? 1 : 0) - (keys.s ? 1 : 0)
          const side = (keys.d ? 1 : 0) - (keys.a ? 1 : 0)
          const up = (keys.e ? 1 : 0) - (keys.q ? 1 : 0)
          if (!forward && !side && !up) return
          const speed = (keys.shift ? 4.5 : 1.5) / 60
          const rad = (cam.yaw * Math.PI) / 180
          const sin = Math.sin(rad)
          const cos = Math.cos(rad)
          // Unity：相机前向 = (sinYaw, 0, cosYaw)，右向 = (cosYaw, 0, -sinYaw)
          cam.x += (sin * forward + cos * side) * speed
          cam.z += (cos * forward - sin * side) * speed
          cam.y += up * speed
          cam.x = Math.max(-20, Math.min(20, cam.x))
          cam.y = Math.max(-20, Math.min(20, cam.y))
          cam.z = Math.max(-20, Math.min(20, cam.z))
          flushPose()
        }, 16)
        return () => clearInterval(timer)
      }, [camOn])

      useEffect(
        () => () => {
          const current = recRef.current
          recRef.current = null
          if (current && current.recorder && current.recorder.state !== 'inactive') {
            try {
              current.recorder.stop()
            } catch {
              /* ignore */
            }
          }
          if (current && current.timer) clearInterval(current.timer)
        },
        [],
      )

      const surfaceStyle = {
        display: 'block',
        // 默认「完整显示」：按侧栏可用区域等比缩放（横向和纵向都受约束），
        // 长屏手机（1264×2780 这种 20:9）不会因为只按宽度铺满而被侧栏截掉一截。
        width: 'auto',
        height: 'auto',
        maxWidth: '100%',
        maxHeight: '100%',
        cursor: camRef.current.attached ? 'none' : 'crosshair',
        touchAction: 'none',
        userSelect: 'none',
        background: '#000',
        ...(pixelPerfect
          ? {
              width: Math.round((canvasRef.current && canvasRef.current.width ? canvasRef.current.width : 1920) / (globalThis.devicePixelRatio || 1)) + 'px',
              height: Math.round((canvasRef.current && canvasRef.current.height ? canvasRef.current.height : 1200) / (globalThis.devicePixelRatio || 1)) + 'px',
              maxWidth: 'none',
              maxHeight: 'none',
              flex: '0 0 auto',
            }
          : {}),
      }

      return h(
        'div',
        {
          ref: wrapRef,
          onContextMenu: (event) => event.preventDefault(),
          onPointerDownCapture: () => markStreamInteract(),
          onFocusCapture: () => markStreamInteract(),
          style: {
            position: 'relative',
            border: '1px solid ' + C.border,
            borderRadius: C.radius,
            background: '#000',
            overflow: pixelPerfect ? 'auto' : 'hidden',
            minHeight: 160,
            flex: '1 1 auto',
            display: 'flex',
            alignItems: pixelPerfect ? 'flex-start' : 'center',
            justifyContent: pixelPerfect ? 'flex-start' : 'center',
          },
        },
        !online
            ? h('div', { style: { color: C.faint, fontSize: 11, padding: 20 } }, '设备未连接')
          : webCodecs
            ? h('canvas', {
                ref: canvasRef,
                onPointerDown,
                onPointerMove,
                onPointerUp,
                onPointerCancel,
                onLostPointerCapture,
                style: surfaceStyle,
              })
            : h('img', {
                ref: imgRef,
                src: '/remote/screenshot?t=' + shotKey,
                alt: 'device screen',
                draggable: false,
                onPointerDown,
                onPointerMove,
                onPointerUp,
                onPointerCancel,
                onLostPointerCapture,
                style: surfaceStyle,
              }),
        hud && online
          ? h('div', {
              style: {
                position: 'absolute',
                left: 8,
                bottom: 8,
                padding: '2px 7px',
                borderRadius: 6,
                background: 'rgba(0,0,0,0.55)',
                color: C.sub,
                fontSize: 10,
                fontFamily: C.mono,
                pointerEvents: 'none',
              },
            }, hud)
          : null,
        online && webCodecs && standby
          ? h(
              'div',
              {
                onClick: () => markStreamInteract(),
                style: {
                  position: 'absolute',
                  inset: 0,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 20,
                  background: 'rgba(0,0,0,0.72)',
                  color: C.sub,
                  fontSize: 12,
                  textAlign: 'center',
                  cursor: 'pointer',
                  zIndex: 5,
                },
              },
              '其他窗口/应用正在显示 scrcpy 画面，切到本窗口后自动接管',
            )
          : null,
        online && webCodecs && !live && !standby
          ? h(
              'div',
              {
                onClick: () => {
                  if (mode !== 'connecting' && reopenRef.current) reopenRef.current()
                },
                style: {
                  position: 'absolute',
                  left: 8,
                  top: 8,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'rgba(0,0,0,0.55)',
                  color: C.warn,
                  fontSize: 10,
                  fontFamily: C.mono,
                  cursor: mode === 'connecting' ? 'default' : 'pointer',
                },
              },
              mode === 'connecting' ? '正在建立 scrcpy 流…' : '流断开，点此重连',
            )
          : null,
        uxr && camOn
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  right: 8,
                  top: 8,
                  padding: '2px 7px',
                  borderRadius: 999,
                  background: 'rgba(0,0,0,0.55)',
                  color: C.success,
                  fontSize: 10,
                  fontFamily: C.mono,
                },
              },
              '相机已接管 · 右键旋转 / WASD 移动 / QE 升降 / R 归位 / 双击 Space 退出',
            )
          : null,
        uxr && note
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  left: 8,
                  right: 8,
                  bottom: 40,
                  color: C.error,
                  fontSize: 10,
                  fontFamily: C.mono,
                  wordBreak: 'break-all',
                },
              },
              note,
            )
          : null,
        h(
          'div',
          {
            style: {
              position: 'absolute',
              right: 8,
              bottom: 8,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            },
          },
          onReset
            ? overlayButton(overlayIcon('reset'), '重置', onReset, { title: '重置画面：重连并清空解码状态' })
            : null,
          overlayButton(pixelPerfect ? '↔' : '1:1', pixelPerfect ? '适配' : '1:1', () => setPixelPerfect((value) => !value), {
            title: pixelPerfect ? '恢复适配窗口' : '按原始像素显示；窗口较窄时可横向滚动，避免缩放涂抹',
          }),
          overlayButton(overlayIcon('camera'), '截屏', takeShot, { title: '截屏并下载 PNG' }),
          overlayButton(recording ? overlayIcon('stop') : overlayIcon('record'), recording ? '录制中 ' + fmtClock(recSecs) : '录屏', recording ? stopRecording : startRecording, {
            disabled: !live && !recording,
            tone: recording ? 'danger' : undefined,
            title: recording ? '正在录制，点击停止并保存' : live ? '录制画面为 WebM' : '需要实时流才能录制',
          }),
        ),
      )
    }

    // 右侧栏 Rokid Remote 页签可见态：会话头入口按钮据此显示选中背景。
    // 键是 DSH sessionId；同一会话可能有多个面板实例（分屏），用 Set 计数。
    const rokidVisiblePanels = new Map()
    const rokidVisibleListeners = new Set()
    function rokidVisibleNotify() {
      for (const listener of Array.from(rokidVisibleListeners)) {
        try {
          listener()
        } catch (_error) {
          /* 忽略单个订阅者异常 */
        }
      }
    }
    function isRokidTabVisible(sessionId) {
      const set = rokidVisiblePanels.get(sessionId || '')
      return !!(set && set.size > 0)
    }
    function setRokidPanelVisible(sessionId, owner, visible) {
      const key = sessionId || ''
      const before = isRokidTabVisible(key)
      let set = rokidVisiblePanels.get(key)
      if (visible) {
        if (!set) {
          set = new Set()
          rokidVisiblePanels.set(key, set)
        }
        set.add(owner)
      } else if (set) {
        set.delete(owner)
        if (set.size === 0) rokidVisiblePanels.delete(key)
      }
      if (before !== isRokidTabVisible(key)) rokidVisibleNotify()
    }
    function subscribeRokidTabVisible(listener) {
      rokidVisibleListeners.add(listener)
      return () => {
        rokidVisibleListeners.delete(listener)
      }
    }

    function RokidRemotePanel(props) {
      const panelKey = readPanelKey(props)
      const sessionKeyRef = useRef(null)
      if (sessionKeyRef.current === null) sessionKeyRef.current = readSessionKey(panelKey)
      const sessionKey = sessionKeyRef.current || ''
      // 仅右侧栏页签传入 visible/tabSessionId；全局面板（main）不参与可见态上报
      const tabVisibilityOwnerRef = useRef(null)
      if (tabVisibilityOwnerRef.current === null) tabVisibilityOwnerRef.current = {}
      const tabSessionId = props && props.tabSessionId !== undefined ? String(props.tabSessionId || '') : null
      const tabVisible = props && typeof props.visible === 'boolean' ? props.visible : null
      useEffect(() => {
        if (tabSessionId === null || tabVisible === null) return undefined
        setRokidPanelVisible(tabSessionId, tabVisibilityOwnerRef.current, tabVisible)
        return () => setRokidPanelVisible(tabSessionId, tabVisibilityOwnerRef.current, false)
      }, [tabSessionId, tabVisible])
      const apiGetJson = useCallback((url, serial) => getJson(url, serial, sessionKey), [sessionKey])
      const apiPostJson = useCallback((url, body, serial) => postJson(url, body, serial, sessionKey), [sessionKey])
      const sourceStorageKey = sessionKey ? 'rokid-remote:source:' + sessionKey : 'rokid-remote:source'
      const mrcLocalStorageKey = sessionKey ? 'rokid-remote:mrc-local:' + sessionKey : 'rokid-remote:mrc-local'
      const initialSerialRef = useRef(readPageSerial(panelKey))
      const serialRef = useRef(initialSerialRef.current)
      const [, setDeviceSerial] = useState(initialSerialRef.current)
      const applyPageSerial = useCallback((serial) => {
        const next = String(serial || '').trim()
        serialRef.current = next
        setDeviceSerial(next)
        savePageSerial(next, panelKey)
      }, [panelKey])
      const [state, setState] = useState(null)
      const [stateError, setStateError] = useState('')
      const [connectError, setConnectError] = useState('')
      const [screenNonce, setScreenNonce] = useState(0)
      const [source, setSource] = useState(() => {
        try {
          return localStorage.getItem(sourceStorageKey) || localStorage.getItem('rokid-remote:source') || 'scrcpy'
        } catch {
          return 'scrcpy'
        }
      })
      const [mrc, setMrc] = useState(null)
      const [mrcError, setMrcError] = useState('')
      const [mrcRepairAvailable, setMrcRepairAvailable] = useState(false)
      const [mrcRepairBusy, setMrcRepairBusy] = useState(false)
      const [mrcNonce, setMrcNonce] = useState(0)
      const [mrcStopped, setMrcStopped] = useState(false)
      // 启动中 / 关闭中：过渡态，按钮禁用，避免半截状态被再点一次
      const [mrcBusy, setMrcBusy] = useState(null)
      const mrcBusyRef = useRef(null)
      const [mrcStartSeq, setMrcStartSeq] = useState(0)
      const mrcStopTimersRef = useRef([])
      const [busy, setBusy] = useState(false)
      const [log, setLog] = useState('')
      const [host, setHost] = useState('')
      const [port, setPort] = useState('')
      const [menuOpen, setMenuOpen] = useState(false)
      const [hoverSerial, setHoverSerial] = useState(null)
      const menuRootRef = useRef(null)
      const [displayMenuOpen, setDisplayMenuOpen] = useState(false)
      const connectedSinceRef = useRef(0)
      const [hoverSource, setHoverSource] = useState(null)
      const displayRootRef = useRef(null)
      const [connectOpen, setConnectOpen] = useState(false)
      const [connectValue, setConnectValue] = useState('')
      const [connectErr, setConnectErr] = useState('')
      const [snCopied, setSnCopied] = useState('')
      const snCopyTimerRef = useRef(0)
      const [refreshing, setRefreshing] = useState(false)
      const refreshingRef = useRef(false)
      const [refreshHover, setRefreshHover] = useState(false)
      const [refreshDown, setRefreshDown] = useState(false)
      const [refreshHint, setRefreshHint] = useState('')
      const refreshHintTimerRef = useRef(0)

      useEffect(() => {
        if (!menuOpen && !displayMenuOpen && !connectOpen) return undefined
        const onPointerDown = (event) => {
          if (menuRootRef.current && menuRootRef.current.contains(event.target)) return
          if (displayRootRef.current && displayRootRef.current.contains(event.target)) return
          setMenuOpen(false)
          setDisplayMenuOpen(false)
          setConnectOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            setMenuOpen(false)
            setDisplayMenuOpen(false)
            setConnectOpen(false)
          }
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [menuOpen, displayMenuOpen, connectOpen])
      const aliveRef = useRef(true)
      const seededRef = useRef(false)

      useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
        }
      }, [])

      const refreshState = useCallback(async () => {
        let payload
        try {
          payload = await apiGetJson('/remote/state', serialRef.current || undefined)
        } catch (error) {
          // 宿主重启/后端断开时不能让异常冒成 unhandledRejection，面板要显示真实状态
          if (aliveRef.current) {
            setStateError('读取设备状态失败：' + errorText(error))
            setOnline(false)
          }
          return
        }
        if (!aliveRef.current) return
        if (payload && payload.ok) {
          // 页面首次打开时把自己固定到服务端默认设备；之后切设备只改本页 sessionStorage
          if (!serialRef.current && payload.device && payload.device.serial) applyPageSerial(payload.device.serial)
          setState(payload)
          setStateError('')
        } else {
          setStateError(errorText(payload))
        }
      }, [applyPageSerial])

      useEffect(() => {
        refreshState()
        const timer = setInterval(refreshState, POLL_MS)
        return () => clearInterval(timer)
      }, [refreshState])

      const doAction = useCallback(async (label, fn) => {
        if (busy) return
        setBusy(true)
        try {
          const payload = await fn()
          setLog(label + (payload.ok ? ' ✓' : ' ✗ ' + errorText(payload)))
          if (!payload.ok) console.warn('[rokid-remote]', label, payload)
        } catch (error) {
          setLog(label + ' ✗ ' + (error instanceof Error ? error.message : String(error)))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }, [busy])

      const device = (state && state.device) || {}
      const online = Boolean(device.connected)
      const info = device.info || {}
      const hasDeviceInfo = Boolean(info.sn || (device.battery && device.battery.percent !== undefined) || info.android)
      const displays = Array.isArray(device.displays) ? device.displays : []
      // 设备能力表：仅 Rokid 设备（如 Station3）具备 MRC + UXR 控制器；普通设备只走 scrcpy + scrcpy 控制
      // 服务端未返回 capabilities（旧宿主）时用本地 Rokid 设备表兜底：Station3/RG-station3 仍启用 MRC/UXR，手机走 scrcpy 控制
      const capabilities = device.capabilities || fallbackCapabilities(device)
      const mrcSupported = capabilities.mrc !== false
      const uxrSupported = capabilities.uxr !== false
      const currentDisplay = displays.find((item) => item.id === device.displayId) || null
      // 只有「左右并排的眼镜屏」（3840×1200 这个几何特征）才裁左眼。
      // 不能按 EXTERNAL 猜：普通手机外接显示器 / 无线投屏也是 EXTERNAL，画面却是普通单画面，
      // 按 EXTERNAL 裁会把手机画面砍掉一半。单屏设备（普通手机）因此永远直通显示。
      const stereo = Boolean(
        currentDisplay && currentDisplay.width === 3840 && currentDisplay.height === 1200,
      )
      const inputStyle = {
        flex: '1 1 auto',
        minWidth: 0,
        boxSizing: 'border-box',
        background: 'transparent',
        color: C.text,
        border: '1px solid ' + C.border,
        borderRadius: 6,
        padding: '3px 7px',
        fontSize: 11,
      }

      // 默认值：当前设备地址直接填进连接框，不另外单列一行（避免 IP 重复）
      useEffect(() => {
        if (seededRef.current) return
        if (!device.ip && !device.port) return
        seededRef.current = true
        if (device.ip) setHost((prev) => prev || device.ip)
        if (device.port) setPort((prev) => prev || String(device.port))
      }, [device.ip, device.port])

      const changeDisplay = useCallback(
        (nextId) =>
          doAction('切换 Display', () => apiPostJson('/remote/display', { displayId: Number(nextId) }, serialRef.current)),
        [doAction],
      )

      const rememberSource = useCallback(
        (next) => rememberDeviceSource(sessionKey, device.serial || serialRef.current, next, sourceStorageKey),
        [device.serial, sessionKey, sourceStorageKey],
      )

      const changeSource = useCallback(
        async (next) => {
          setSource(next)
          setMrcError('')
          if (!next.startsWith('mrc:')) setMrc(null)
          rememberSource(next)
          if (next.startsWith('scrcpy:')) {
            const id = Number(next.slice('scrcpy:'.length))
            if (Number.isInteger(id) && id >= 0) {
              await changeDisplay(String(id))
              refreshState()
            }
          }
          // 显式切 MRC 颜色且设备已在推流：让设备重启到目标策略。设备端真实状态是唯一权威，
          // 其他窗口轮询到 effectiveStrategyId 变化后会自行同步；10s 内没生效就回退到设备真实值。
          if (next.startsWith('mrc:') && mrcLiveRef.current) {
            const nextStrategy = next.slice('mrc:'.length)
            const current = mrcStrategyOf(mrc)
            if (nextStrategy && current && current !== nextStrategy) {
              mrcSyncRef.current = { strategy: nextStrategy, at: Date.now() }
              apiPostJson('/remote/mrc/start', { strategy: nextStrategy }, serialRef.current)
                .then((via) => {
                  if (via && via.ok) setMrc(via)
                })
                .catch(() => {})
            }
          }
        },
        [changeDisplay, mrc, device.serial, rememberSource, refreshState],
      )

      // 「显示」来源：按设备（serial）记忆 + MRC 默认。
      // 旧版在这里首屏 mrcSupported=false 就把已存的 mrc:* 重置成 scrcpy（还回写 localStorage），
      // 造成「显示」选项看起来没缓存。现在等设备状态到位、且在线才评估；离线（capabilities 退化）不下结论。
      useEffect(() => {
        if (!state || !device.serial || !device.connected) return
        const next = resolveDeviceSource(sessionKey, device.serial, mrcSupported, sourceStorageKey)
        if (next !== source) setSource(next)
      }, [state, device.serial, device.connected, mrcSupported, source, sessionKey, sourceStorageKey])

      const viewerUrl = device.ip ? 'http://' + device.ip + ':18080/video' : ''
      const mrcStrategy = source.startsWith('mrc:') ? source.slice('mrc:'.length) : ''
      const mrcStatus = (mrc && mrc.status) || {}
      const mrcStateNow = String(mrcStatus.state || '').toLowerCase()
      // 「已连接」= 真正的投屏画面就绪；starting 只是设备在起流，按钮应保持不可交互。
      const mrcReady = ['connected', 'streaming', 'playing', 'casting'].includes(mrcStateNow)
      const mrcStartingNow = mrcStateNow === 'starting'
      const mrcLive =
        ['streaming', 'connected', 'playing', 'casting'].includes(String(mrcStatus.state || '')) ||
        Number(mrcStatus.width) > 0
      const mrcDims =
        Number(mrcStatus.width) > 0 && Number(mrcStatus.height) > 0
          ? Number(mrcStatus.width) + '×' + Number(mrcStatus.height)
          : ''
      // 设备端 MRC 的真实合成策略（effectiveStrategyId 优先），面板标签跟随它，而不是各窗口各写各的。
      const deviceStrategy = mrcStrategyOf(mrc)
      const mrcLiveRef = useRef(false)
      const mrcSyncRef = useRef(null)
      // 同一窗口 5s 内不重复自动起流（多窗口并发时由宿主 start 路由兜底去重）
      const mrcStartAtRef = useRef(0)
      useEffect(() => {
        mrcLiveRef.current = mrcLive
      }, [mrcLive])

      const mrcFrameRef = useRef(null)
      const mrcCanvasRef = useRef(null)
      // Worker 模式：canvas 实际由 OffscreenCanvas 持有；用 state 记录 DOM 节点以便 transfer。
      const [mrcCanvasEl, setMrcCanvasEl] = useState(null)
      const setMrcCanvasNode = useCallback((el) => {
        mrcCanvasRef.current = el
        setMrcCanvasEl(el)
      }, [])
      const mrcWorkerRef = useRef(null)
      // 画面来源角标：HUB = 宿主扇出（本插件分发）；IFRAME = 设备 mrc-server 直连回退
      const mrcBadgeRef = useRef(null)
      const mrcWsRef = useRef(null)
      const mrcClientIdRef = useRef(null)
      if (!mrcClientIdRef.current) {
        const cryptoObj = globalThis.crypto
        mrcClientIdRef.current =
          cryptoObj && typeof cryptoObj.randomUUID === 'function'
            ? cryptoObj.randomUUID()
            : 'mrc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
      }
      const mrcRecRef = useRef(null)
      const [mrcRecording, setMrcRecording] = useState(false)
      // 本地 MRC 流：宿主扮演唯一 viewer，WS 扇出 Annex-B 帧到每个面板。
      // 连续失败两次自动回退内嵌播放页（iframe）；localStorage 置 '0' 可强制回退。
      const [mrcFallback, setMrcFallback] = useState(false)
      const [mrcLocal] = useState(() => {
        try {
          const scoped = localStorage.getItem(mrcLocalStorageKey)
          if (scoped !== null) return scoped !== '0'
          return localStorage.getItem('rokid-remote:mrc-local') !== '0'
        } catch {
          return true
        }
      })

      // MRC 激活仲裁：所有可见页面保持 WS 并上报 presence（visible/focused/since/interactAt）；
      // 宿主 MrcHub 选唯一 active 并发帧。失焦不主动断开，只有更高优先级页面请求流才让出；
      // 隐藏页面立即释放（reason=hidden）；都没有焦点时按挂载先后（since）选 active。
      const initialVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      const initialFocused = typeof document === 'undefined' || document.hasFocus()
      const [docVisible, setDocVisible] = useState(initialVisible)
      const [docFocused, setDocFocused] = useState(initialFocused)
      const docVisibleRef = useRef(initialVisible)
      const docFocusedRef = useRef(initialFocused)
      const mrcSinceRef = useRef(Date.now())
      // 初始交互时间取挂载时间：新打开且聚焦的页面可立即抢占旧 owner（租约优先级按 interactAt）
      const mrcInteractAtRef = useRef(Date.now())
      const [mrcStandby, setMrcStandby] = useState(false)

      function pushPresence() {
        const workerState = mrcWorkerRef.current
        if (workerState) {
          try {
            workerState.worker.postMessage({
              type: 'presence',
              visible: docVisibleRef.current,
              focused: docFocusedRef.current,
              since: mrcSinceRef.current,
              interactAt: mrcInteractAtRef.current,
            })
          } catch {
            /* 已断 */
          }
          return
        }
        const ws = mrcWsRef.current
        if (!ws || ws.readyState !== 1) return
        try {
          ws.send(
            JSON.stringify({
              type: 'presence',
              visible: docVisibleRef.current,
              focused: docFocusedRef.current,
              since: mrcSinceRef.current,
              interactAt: mrcInteractAtRef.current,
            }),
          )
        } catch {
          /* 已断 */
        }
      }
      function markInteract() {
        mrcInteractAtRef.current = Date.now()
        pushPresence()
      }
      useEffect(() => {
        const onVisibility = () => {
          const next = document.visibilityState !== 'hidden'
          docVisibleRef.current = next
          setDocVisible(next)
          // 先上报 presence.visible=false（close 后 readyState=CLOSING 发不出去），Hub 可据此兜底立即释放
          pushPresence()
          if (!next) {
            // 隐藏立即释放设备侧 viewer（不等 cleanup 重渲染/快速切回时丢失 hidden 语义）
            const workerState = mrcWorkerRef.current
            if (workerState) {
              try {
                workerState.worker.postMessage({ type: 'close-socket', reason: 'hidden' })
              } catch {
                /* 已断 */
              }
            } else {
              const ws = mrcWsRef.current
              if (ws && ws.readyState <= 1) {
                try {
                  ws.close(1000, 'hidden')
                } catch {
                  /* 已断 */
                }
              }
            }
          }
        }
        const onFocus = () => {
          docFocusedRef.current = true
          mrcInteractAtRef.current = Date.now()
          setDocFocused(true)
          pushPresence()
        }
        const onBlur = () => {
          docFocusedRef.current = false
          setDocFocused(false)
          pushPresence()
        }
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('focus', onFocus)
        window.addEventListener('blur', onBlur)
        return () => {
          document.removeEventListener('visibilitychange', onVisibility)
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('blur', onBlur)
        }
      }, [])

      useEffect(() => {
        if (!mrcSupported || !mrcLocal || mrcFallback || mrcStopped || !source.startsWith('mrc:') || !device.serial || !docVisible) return undefined
        if (typeof WebSocket !== 'function' || typeof VideoDecoder !== 'function') {
          setMrcFallback(true)
          return undefined
        }
        let alive = true
        // 与 scrcpy 流/控制通道一致走 streamOrigin()：桌面壳 dsh-app:// 下 location.host 是 app，
        // 直接拼 location 会得到非法 URL → WS 连不上 → 回退 iframe → 播放页与设备互抢 viewer 死循环。
        const streamUrl = () => {
          const query = new URLSearchParams()
          query.set('serial', device.serial)
          query.set('visible', docVisibleRef.current ? '1' : '0')
          query.set('focused', docFocusedRef.current ? '1' : '0')
          query.set('since', String(mrcSinceRef.current))
          query.set('interactAt', String(mrcInteractAtRef.current))
          query.set('clientId', String(mrcClientIdRef.current || ''))
          if (sessionKey) query.set('session', sessionKey)
          return streamOrigin() + '/remote/mrc/stream?' + query.toString()
        }
        const presenceNow = () => ({
          visible: docVisibleRef.current,
          focused: docFocusedRef.current,
          since: mrcSinceRef.current,
          interactAt: mrcInteractAtRef.current,
        })

        // —— Worker 分支（优先）：WS 收帧 → VideoDecoder → OffscreenCanvas 绘制整体在 Worker 内，
        // 主线程只收每秒一条 stats（改角标文字），不再逐帧 drawImage / 逐帧改状态。
        if (mrcWorkerSupported()) {
          let blobUrl = ''
          let worker = null
          try {
            blobUrl = URL.createObjectURL(new Blob(['(' + mrcWorkerMain.toString() + ')()'], { type: 'text/javascript' }))
            worker = new Worker(blobUrl)
          } catch {
            worker = null
          }
          if (worker) {
            const workerState = { worker: worker, canvas: null }
            mrcWorkerRef.current = workerState
            worker.onmessage = (event) => {
              if (!alive) return
              const msg = event.data || {}
              if (msg.type === 'stats') {
                const el = mrcBadgeRef.current
                if (el) el.textContent = mrcBadgeText(mrcStrategy, msg.width, msg.height, msg.fps)
              } else if (msg.type === 'standby') {
                setMrcStandby(Boolean(msg.value))
              } else if (msg.type === 'stopped') {
                setMrcStopped(true)
              } else if (msg.type === 'error') {
                setMrcError(String(msg.message || 'MRC 流不可用'))
              }
            }
            worker.onerror = () => {
              if (alive) setMrcError('本地 MRC 流暂时不可用，正在重试…')
            }
            worker.postMessage({ type: 'connect', url: streamUrl(), presence: presenceNow() })
            return () => {
              alive = false
              mrcWorkerRef.current = null
              try {
                worker.postMessage({ type: 'close', reason: !docVisibleRef.current ? 'hidden' : 'released' })
              } catch {
                /* 已关闭 */
              }
              try {
                URL.revokeObjectURL(blobUrl)
              } catch {
                /* ignore */
              }
              // 给 Worker 一点时间把 WS close 帧（hidden/released 语义）发出去，再强制结束
              setTimeout(() => {
                try {
                  worker.terminate()
                } catch {
                  /* 已结束 */
                }
              }, 400)
            }
          }
          // 创建 Worker 失败 → 落到下面的主线程解码路径
        }

        let ws = null
        let decoder = null
        let configured = ''
        let gotKey = false
        let fails = 0
        let retryTimer = null
        let frameCount = 0
        const badgeStartedAt = Date.now()
        const updateBadge = () => {
          const el = mrcBadgeRef.current
          const canvas = mrcCanvasRef.current
          if (!el || !canvas) return
          const fps = Math.round((frameCount * 1000) / Math.max(1, Date.now() - badgeStartedAt))
          const label = mrcStrategy === 'gray' ? 'Gray' : mrcStrategy === 'rgb' ? 'Rgb' : ''
          el.textContent = 'HUB' + (label ? ' · ' + label : '') + ' · ' + canvas.width + '×' + canvas.height + ' · ' + fps + 'fps'
        }
        setMrcStandby(false)
        const closeDecoder = () => {
          if (decoder) {
            try {
              decoder.close()
            } catch {
              /* 已关闭 */
            }
            decoder = null
          }
          configured = ''
          gotKey = false
        }
        const drawFrame = (frame) => {
          const canvas = mrcCanvasRef.current
          if (!canvas) {
            frame.close()
            return
          }
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth
            canvas.height = frame.displayHeight
          }
          const ctx2d = canvas.getContext('2d')
          if (ctx2d) {
            try {
              ctx2d.drawImage(frame, 0, 0)
            } catch {
              /* 帧损坏：跳过 */
            }
          }
          frame.close()
          frameCount += 1
          if (frameCount % 15 === 0) updateBadge()
        }
        // Annex-B 单元里第一个 NAL 是 SPS(7)/IDR(5) 就按关键帧处理
        const isKeyUnit = (bytes) => {
          for (let i = 0; i + 4 < bytes.length; i += 1) {
            if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
              const type = bytes[i + 4] & 0x1f
              return type === 5 || type === 7
            }
          }
          return false
        }
        let skipped = 0
        let lastRefresh = 0
        const visibleNow = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
        const schedule = () => {
          if (!alive) return
          // 隐藏期间不重连（隐藏即断开释放）；可见但失焦仍保持连接（standby/active 由 Hub 仲裁）。
          if (!visibleNow()) return
          fails += 1
          // 不再自动回退内嵌播放页：viewer.html 会以 page-load 反复抢 viewer，与宿主 WS 上游互相
          // takeover，表现为画面来回跳/一直重连。WS 失败就继续快速重试，出图后清掉错误提示。
          if (fails >= 5) setMrcError('本地 MRC 流暂时不可用，正在重试…')
          // 统一 300ms：首次 0ms，之后固定 300ms 重试（不再指数退避）
          retryTimer = setTimeout(connect, fails <= 1 ? 0 : 300)
        }
        const connect = () => {
          if (!alive) return
          if (!visibleNow()) return
          try {
            ws = new WebSocket(streamUrl())
            ws.binaryType = 'arraybuffer'
          } catch {
            schedule()
            return
          }
          mrcWsRef.current = ws
          ws.onopen = () => {
            fails = 0
            pushPresence()
          }
          ws.onmessage = (event) => {
            if (!alive) return
            if (typeof event.data === 'string') {
              let msg = null
              try {
                msg = JSON.parse(event.data)
              } catch {
                msg = null
              }
              if (msg && msg.type === 'config' && msg.codec) {
                // 每个 config 都重建解码器：active 切换/上游代际重建后旧解码链的参考帧状态不可复用
                closeDecoder()
                decoder = new VideoDecoder({
                  output: drawFrame,
                  error: () => {
                    closeDecoder()
                    try {
                      ws.close()
                    } catch {
                      /* 已断 */
                    }
                  },
                })
                decoder.configure({ codec: msg.codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
                configured = msg.codec
              } else if (msg && msg.type === 'error') {
                setMrcError(String(msg.message || 'MRC 流不可用'))
              } else if (msg && msg.type === 'state') {
                if (msg.state === 'standby') {
                  setMrcStandby(true)
                } else if (msg.state === 'active') {
                  setMrcStandby(false)
                  // 从 standby/重连恢复 active：丢弃旧解码状态，等 Hub 补发 config + 新关键帧
                  closeDecoder()
                  gotKey = false
                } else if (msg.state === 'closed') {
                  // 只有用户显式「停止投屏」才进入停止态；内部重启/切源的释放交给 onclose 重连，不误判为用户停止
                  if (msg.reason === 'user-stop') setMrcStopped(true)
                }
              }
              return
            }
            if (!decoder || decoder.state !== 'configured') return
            const bytes = new Uint8Array(event.data)
            const key = isKeyUnit(bytes)
            if (!key && !gotKey) return // 等关键帧再喂，避免 delta 解不出来
            // 解码积压会线性抬高延迟（延迟越用越大）：队列超过 8 帧就先丢 delta，
            // 同时向宿主请求一次新 IDR，等关键帧到达再继续喂。
            if (!key && decoder.decodeQueueSize > 8) {
              skipped += 1
              const now = performance.now()
              if (skipped === 1 && now - lastRefresh > 1000) {
                lastRefresh = now
                try {
                  ws.send(JSON.stringify({ type: 'refresh' }))
                } catch {
                  /* 已断 */
                }
              }
              return
            }
            if (key) skipped = 0
            try {
              decoder.decode(
                new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: performance.now() * 1000, data: bytes }),
              )
              gotKey = true
            } catch {
              /* 单帧解码异常不致命 */
            }
          }
          ws.onclose = () => {
            if (ws === mrcWsRef.current) mrcWsRef.current = null
            schedule()
          }
          ws.onerror = () => {
            try {
              ws.close()
            } catch {
              /* 已断 */
            }
          }
        }
        connect()
        return () => {
          alive = false
          if (retryTimer) clearTimeout(retryTimer)
          closeDecoder()
          if (ws) {
            try {
              // 窗口隐藏 → 通知宿主立即释放上游（'hidden'）；其它（切源/切设备/卸载）→ 宽限期内复用。
              // 以 docVisibleRef 为准（快速 hidden→visible 时 document.visibilityState 可能已切回）。
              const hidden = !docVisibleRef.current
              ws.close(1000, hidden ? 'hidden' : 'released')
            } catch {
              /* 已断 */
            }
          }
          mrcWsRef.current = null
        }
      }, [mrcSupported, mrcLocal, mrcFallback, mrcStopped, source, device.serial, mrcNonce, docVisible, sessionKey])

      // Worker 模式：canvas 元素挂载（或重挂载）后 transferControlToOffscreen 交给 Worker。
      useEffect(() => {
        const workerState = mrcWorkerRef.current
        if (!workerState || !mrcCanvasEl) return
        if (workerState.canvas === mrcCanvasEl) return
        try {
          const offscreen = mrcCanvasEl.transferControlToOffscreen()
          workerState.worker.postMessage({ type: 'canvas', canvas: offscreen }, [offscreen])
          workerState.canvas = mrcCanvasEl
        } catch {
          /* 已转移或环境不支持：Worker 拿不到画布，保持现有显示 */
        }
      }, [mrcCanvasEl])

      // 截屏/录屏共用的画面源：本地 canvas 或回退 iframe 里的 <video>
      const mrcMedia = useCallback(() => {
        if (mrcLocal && !mrcFallback) {
          const canvas = mrcCanvasRef.current
          return canvas && canvas.width > 0 ? { el: canvas, width: canvas.width, height: canvas.height } : null
        }
        try {
          const doc = mrcFrameRef.current && mrcFrameRef.current.contentDocument
          const video = doc && doc.getElementById('remoteVideo')
          return video && video.videoWidth > 0 ? { el: video, width: video.videoWidth, height: video.videoHeight } : null
        } catch {
          return null
        }
      }, [mrcLocal, mrcFallback])

      const mrcShot = useCallback(() => {
        const media = mrcMedia()
        if (!media) {
          setMrcError('画面还没准备好，稍等一秒再截')
          return
        }
        const canvas = document.createElement('canvas')
        canvas.width = media.width
        canvas.height = media.height
        canvas.getContext('2d').drawImage(media.el, 0, 0, canvas.width, canvas.height)
        canvas.toBlob((blob) => {
          if (blob) download(blob, 'rokid-remote-mrc-shot-' + stamp() + '.png')
        }, 'image/png')
      }, [mrcMedia])

      const mrcStopRecording = useCallback(() => {
        const current = mrcRecRef.current
        mrcRecRef.current = null
        if (current) {
          if (current.timer) clearInterval(current.timer)
          if (current.recorder && current.recorder.state !== 'inactive') {
            try {
              current.recorder.stop()
            } catch {
              /* 已停止 */
            }
          }
        }
        setMrcRecording(false)
      }, [])

      const mrcStartRecording = useCallback(() => {
        const media = mrcMedia()
        if (!media) {
          setMrcError('画面还没准备好，稍等一秒再录')
          return
        }
        if (typeof MediaRecorder !== 'function' || typeof HTMLCanvasElement.prototype.captureStream !== 'function') {
          setMrcError('当前环境不支持画面录制（需要 Canvas captureStream + MediaRecorder）')
          return
        }
        const canvas = document.createElement('canvas')
        canvas.width = media.width
        canvas.height = media.height
        const ctx2d = canvas.getContext('2d')
        const draw = () => {
          try {
            ctx2d.drawImage(media.el, 0, 0, canvas.width, canvas.height)
          } catch {
            /* 帧未就绪 */
          }
        }
        draw()
        const timer = setInterval(draw, 33)
        const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((item) =>
          MediaRecorder.isTypeSupported(item),
        )
        if (!mime) {
          clearInterval(timer)
          setMrcError('当前环境没有可用的 WebM 录制编码')
          return
        }
        const chunks = []
        const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: mime, videoBitsPerSecond: 8_000_000 })
        recorder.ondataavailable = (event) => {
          if (event.data && event.data.size) chunks.push(event.data)
        }
        recorder.onstop = () => {
          const blob = new Blob(chunks, { type: 'video/webm' })
          if (blob.size) download(blob, 'rokid-remote-mrc-rec-' + stamp() + '.webm')
        }
        mrcRecRef.current = { recorder, timer }
        recorder.start(500)
        setMrcError('')
        setMrcRecording(true)
      }, [mrcMedia])

      useEffect(() => () => mrcStopRecording(), [mrcStopRecording])

      // 非 MRC 来源时也定期取一次 MRC 状态，让「显示」下拉里的分辨率先有值。
      useEffect(() => {
        if (!mrcSupported || !device.ip || mrc) return undefined
        let alive = true
        const tick = async () => {
          try {
            const payload = await apiGetJson('/remote/mrc', serialRef.current)
            if (alive && payload && payload.ok) setMrc(payload)
          } catch {
            /* 设备没装 MRC server：选项保持无分辨率 */
          }
        }
        tick()
        const timer = setInterval(tick, 10000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [mrcSupported, device.ip, mrc])

      const mrcManualStartRef = useRef(false)
      const mrcStopCasting = useCallback(() => {
        mrcManualStartRef.current = false
        mrcBusyRef.current = 'stopping'
        setMrcBusy('stopping')
        setMrcError('')
        // 关闭中保持画面/状态原样（按钮显示禁用的「关闭中…」）；等设备真的回到「空闲」才切到「已停止」。
        apiPostJson('/remote/mrc/stop', { latch: true }, serialRef.current)
          .catch((error) => {
            setMrcError(error instanceof Error ? error.message : String(error))
          })
        // 设备没回空闲时的兜底：8s 后强制收尾，避免按钮一直卡在关闭中
        setTimeout(() => {
          if (mrcBusyRef.current !== 'stopping') return
          mrcBusyRef.current = null
          setMrcStopped(true)
          setMrcBusy(null)
        }, 8000)
      }, [])

      const repairMrcNetwork = useCallback(() => {
        if (mrcRepairBusy) return
        setMrcRepairBusy(true)
        apiPostJson('/remote/repair/local-network', {})
          .then((payload) => {
            if (payload && payload.ok) {
              setLog(payload.restarting ? '正在重启宿主以恢复本地网络权限…' : '当前无需修复')
              if (!payload.restarting) setMrcRepairBusy(false)
            } else {
              setMrcRepairBusy(false)
              setMrcError('修复失败：' + errorText(payload))
            }
          })
          .catch((error) => {
            setMrcRepairBusy(false)
            setMrcError('修复失败：' + (error instanceof Error ? error.message : String(error)))
          })
      }, [mrcRepairBusy])

      const mrcStartCasting = useCallback(() => {
        // 显式起流：直接带 manual 打 /start，绕开轮询 tick（避免 tick 里过期的 userStopped 把刚点亮的窗口又打回停止态）
        mrcManualStartRef.current = true
        mrcBusyRef.current = 'starting'
        setMrcBusy('starting')
        setMrcStopped(false)
        setMrcStartSeq((value) => value + 1)
        apiPostJson('/remote/mrc/start', { strategy: mrcStrategy, manual: true }, serialRef.current)
          .then((via) => {
            if (!via || !via.ok) {
              const reason =
                typeof (via && via.error) === 'string'
                  ? via.error
                  : (via && via.error && via.error.message) || 'MRC 启动失败'
              throw new Error(reason)
            }
            setMrc(via)
            setMrcError('')
          })
          .catch((error) => {
            setMrcError(error instanceof Error ? error.message : String(error))
            setMrcStopped(true)
          })
          .finally(() => {
            mrcManualStartRef.current = false
            mrcBusyRef.current = null
            setMrcBusy(null)
          })
      }, [mrcStrategy])

      useEffect(() => {
        if (!mrcSupported || !source.startsWith('mrc:') || !device.serial || !docVisible) return undefined
        let alive = true
        let started = false
        let startedAt = 0
        let retries = 0
        for (const timerId of mrcStopTimersRef.current) clearTimeout(timerId)
        mrcStopTimersRef.current = []
        const tick = async () => {
          try {
            const payload = await apiGetJson('/remote/mrc', serialRef.current)
            if (!alive) return
            setMrc(payload)
            setMrcRepairAvailable(Boolean(payload && payload.repairAvailable))
            if (payload && payload.code === 'local-network-permission') {
              // 权限失效时不做自动起流广播，保留可操作错误提示
              setMrcError(String(payload.error || '当前宿主进程缺少 macOS 本地网络权限'))
              return
            }
            if (payload && payload.userStopped && !mrcManualStartRef.current) {
              // 其它窗口点了停止：同步闩锁状态，本窗口也不再自动起流（本窗口刚点「开始投屏」时跳过）
              setMrcStopped(true)
            }
            const status = (payload && payload.status) || {}
            if (mrcBusyRef.current === 'stopping') {
              const closingState = String(status.state || '').toLowerCase()
              if (!closingState || closingState === 'idle' || closingState === 'disconnected') {
                mrcBusyRef.current = null
                setMrcStopped(true)
                setMrcBusy(null)
              }
            }
            const live =
              ['streaming', 'connected', 'playing', 'casting', 'starting'].includes(String(status.state || '')) ||
              Number(status.width) > 0
            if (live) setMrcError('')
            // 设备端真实策略与当前窗口不一致：设备是权威，窗口跟随（除非本窗口刚发起切换、还在生效中）。
            const truth = mrcStrategyOf(payload)
            const pending = mrcSyncRef.current
            if (truth && truth === mrcStrategy) {
              mrcSyncRef.current = null
            } else if (live && truth && mrcStrategy && truth !== mrcStrategy) {
              const switching = pending && pending.strategy === mrcStrategy && Date.now() - pending.at < 10000
              if (!switching) {
                mrcSyncRef.current = null
                const nextSource = 'mrc:' + truth
                // 必须同步持久化：否则默认来源 effect 会按旧存储把 source 改回旧策略，
                // 与 tick 的「设备真相同步」互相打架形成渲染/WS 重连死循环（画面闪烁）。
                rememberDeviceSource(sessionKey, device.serial || serialRef.current, nextSource, sourceStorageKey)
                if (nextSource !== source) setSource(nextSource)
                setMrcError('设备端 MRC 已切到 ' + (truth === 'gray' ? 'Gray' : 'Rgb') + '，已同步')
              }
            }
            if (!mrcStopped && !started && !live && !mrcStandby) {
              started = true
              if (Date.now() - mrcStartAtRef.current < 5000) return
              mrcStartAtRef.current = Date.now()
              // 轮询 tick 只做自动起流（manual:false）：绝不解锁用户「停止投屏」的闩锁，
              // 只有显式点「开始投屏」（mrcStartCasting，manual:true）才能恢复。
              const via = await apiPostJson('/remote/mrc/start', { strategy: mrcStrategy, manual: false }, serialRef.current)
              if (!alive) return
              if (via && via.ok) {
                setMrc(via)
                setMrcError('')
                startedAt = Date.now()
              } else if (via && via.stopped) {
                setMrcStopped(true)
                setMrcError('')
              } else {
                const reason =
                  typeof (via && via.error) === 'string'
                    ? via.error
                    : (via && via.error && via.error.message) || 'MRC 启动失败'
                setMrcError(reason)
                if (via && via.code === 'local-network-permission') return
              }
            }
            if (started && startedAt && !live && Date.now() - startedAt > 8000) {
              if (retries < 1) {
                retries += 1
                started = false
                startedAt = 0
                setMrcError('MRC 启动较慢，正在自动重试…')
              } else {
                setMrcError(
                  'MRC 启动超时：当前包可能不支持该策略（Gray 需要相机权限兜底），请切 Rgb 或重启设备端 App',
                )
                setMrcStopped(true)
              }
            }
          } catch (error) {
            if (alive) setMrcError(String((error && error.message) || error))
          }
        }
        tick()
        const timer = setInterval(tick, 2000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [mrcSupported, source, device.serial, mrcStrategy, mrcStartSeq, mrcStopped, docVisible, mrcStandby, sessionKey, sourceStorageKey])

      // 离开 MRC 来源不再广播 /remote/mrc/stop：MRC 与 scrcpy 不互斥，同一设备 IP 的另一个
      // 标签页可能正开着 MRC，广播 stop 会把别人的流也停掉。切源只关本面板的 WS（'released'），
      // 由 MrcHub 在宽限期结束且无订阅者时自行释放上游，设备端随之停流。

      useEffect(() => {
        const onHide = () => {
          // 本地扇出模式下 MRC 由宿主共享：页面隐藏不能广播停流，否则会杀掉其他窗口的画面；
          // 上游在最后一个窗口离开 90s 后自行释放。
          if (mrcSupported && source.startsWith('mrc:') && !(mrcLocal && !mrcFallback)) apiPostJson('/remote/mrc/stop', {}, serialRef.current).catch(() => {})
        }
        window.addEventListener('pagehide', onHide)
        return () => window.removeEventListener('pagehide', onHide)
      }, [mrcSupported, source, mrcLocal, mrcFallback])

      const currentSerial = device.serial || ''
      const flashRefreshHint = (text) => {
        setRefreshHint(text)
        if (refreshHintTimerRef.current) clearTimeout(refreshHintTimerRef.current)
        refreshHintTimerRef.current = setTimeout(() => {
          refreshHintTimerRef.current = 0
          setRefreshHint('')
        }, 5000)
      }
      const refreshDevice = async () => {
        if (refreshingRef.current) return
        refreshingRef.current = true
        setRefreshing(true)
        setConnectErr('')
        try {
          const payload = await apiPostJson('/remote/refresh', currentSerial ? { serial: currentSerial } : {})
          const connected = Array.isArray(payload && payload.connected) ? payload.connected : []
          const reset = Array.isArray(payload && payload.reset) ? payload.reset : []
          const bad = connected.find((item) => item && item.ok === false)
          const skipped = connected.some((item) => item && item.skipped === true)
          if (!payload || payload.ok !== true) {
            flashRefreshHint('刷新失败：' + errorText(payload))
          } else if (bad) {
            flashRefreshHint('刷新失败：' + (bad.message || bad.serial || 'adb 连接失败'))
          } else if (reset.length && skipped) {
            flashRefreshHint('adb 在线，已刷新投屏：正在等新关键帧…')
          } else if (reset.length) {
            flashRefreshHint('已重新连接 adb 设备，正在刷新投屏')
          } else if (connected.some((item) => item && item.ok === true)) {
            flashRefreshHint('已重新连接 adb 设备，正在重连投屏')
          } else {
            flashRefreshHint('已刷新设备状态（当前没有投屏流）')
          }
          await refreshState()
        } catch (error) {
          flashRefreshHint('刷新失败：' + errorText(error))
        } finally {
          refreshingRef.current = false
          setRefreshing(false)
        }
      }
      if (online) {
        if (!connectedSinceRef.current || connectedSinceRef.current.serial !== currentSerial) {
          connectedSinceRef.current = { serial: currentSerial, at: Date.now() }
        }
      } else if (connectedSinceRef.current) {
        connectedSinceRef.current = 0
      }
      const adbDevices = Array.isArray(device.devices) ? device.devices.slice() : []
      const switchDevices = adbDevices.map((item) => ({
        serial: item.serial,
        state: item.state,
        chip: item.state === 'device' ? (item.serial.includes(':') ? 'Wi-Fi' : 'USB') : '离线',
        label: item.model || (item.serial === currentSerial ? device.model || info.model || '设备' : '设备'),
      }))
      if (currentSerial && !switchDevices.some((item) => item.serial === currentSerial)) {
        switchDevices.unshift({
          serial: currentSerial,
          state: device.connected ? 'device' : 'offline',
          chip: currentSerial.includes(':') ? 'Wi-Fi' : 'USB',
          label: device.model || info.model || '设备',
        })
      }
      const selectDevice = (item) => {
        setMenuOpen(false)
        if (!item || item.state !== 'device') {
          setConnectErr('设备离线：' + (item && item.serial ? item.serial : '未知设备'))
          return
        }
        if (item.serial === currentSerial) return
        doAction('切换设备', async () => {
          // 配置跟随会话：带 x-rokid-session 时 remember 写会话配置（不写全局/其它会话）；无会话才落全局
          const payload = await apiPostJson('/remote/connect', { serial: item.serial, remember: true })
          if (payload && payload.ok) {
            applyPageSerial(payload.serial || item.serial)
            setConnectErr('')
            refreshState()
          } else {
            setConnectErr('切换设备失败：' + errorText(payload))
          }
          return payload
        })
      }
      const submitConnect = async () => {
        const raw = connectValue.trim()
        const matched = raw.match(/^(.+):(\d{1,5})$/)
        const targetHost = matched ? matched[1].trim() : raw
        const targetPort = matched ? Number(matched[2]) : 5555
        if (!targetHost || !Number.isFinite(targetPort) || targetPort < 1 || targetPort > 65535) {
          setConnectErr('请输入 ip:port 或 ip（端口默认 5555）')
          return
        }
        await doAction('连接设备', async () => {
          const payload = await apiPostJson('/remote/connect', { host: targetHost, port: targetPort })
          if (payload && payload.ok) {
            if (payload.serial) applyPageSerial(payload.serial)
            setConnectErr('')
            setConnectOpen(false)
            refreshState()
          } else {
            setConnectErr('连接失败：' + errorText(payload))
          }
          return payload
        })
      }

      const flashSnCopied = (ok) => {
        setSnCopied(ok ? 'ok' : 'fail')
        if (snCopyTimerRef.current) clearTimeout(snCopyTimerRef.current)
        snCopyTimerRef.current = setTimeout(() => setSnCopied(''), 1600)
      }
      const copySn = () => {
        const text = String(info.sn || '').trim()
        if (!text) return
        // 1) 同步旧兜底（普通浏览器有效）
        let syncOk = false
        try {
          const ta = document.createElement('textarea')
          ta.value = text
          ta.setAttribute('readonly', '')
          ta.style.position = 'fixed'
          ta.style.top = '-1000px'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.focus()
          ta.select()
          ta.setSelectionRange(0, text.length)
          syncOk = document.execCommand('copy')
          document.body.removeChild(ta)
        } catch {
          syncOk = false
        }
        // 2) 宿主进程 pbcopy/clip 写系统剪贴板（DSH/OpenCode 嵌入式 webview 内最可靠）
        let hostPromise = Promise.resolve(null)
        try {
          hostPromise = apiPostJson('/remote/clipboard', { text }, serialRef.current).catch(() => null)
        } catch {
          hostPromise = Promise.resolve(null)
        }
        // 3) 浏览器 Clipboard API（同步发起保留用户手势；失败静默）
        let clipPromise = Promise.resolve(false)
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            clipPromise = navigator.clipboard.writeText(text).then(
              () => true,
              () => false,
            )
          }
        } catch {
          clipPromise = Promise.resolve(false)
        }
        Promise.all([hostPromise, clipPromise]).then(([hostResult, clipOk]) => {
          if ((hostResult && hostResult.ok) || clipOk || syncOk) {
            flashSnCopied(true)
            setLog('已复制 SN')
            return
          }
          flashSnCopied(false)
          setLog('复制 SN 失败：' + (hostResult && hostResult.error && hostResult.error.message ? hostResult.error.message : '当前环境不允许写入剪贴板'))
        })
      }

      const sourceDisplays = displays.length
        ? displays
        : [{ id: device.displayId === null || device.displayId === undefined ? 0 : device.displayId }]
      // scrcpy 时选中值以服务端 device.displayId 为准（服务端按 config.displays[serial] 缓存了选择）；
      // 之前 source 是裸 'scrcpy' 时显示的是 displays[0]，看起来像「显示」选择没被缓存。
      const scrcpySelectedId =
        device.displayId !== null && device.displayId !== undefined
          ? device.displayId
          : source.startsWith('scrcpy:')
            ? source.slice('scrcpy:'.length)
            : sourceDisplays[0].id
      const sourceSelectValue =
        source.startsWith('mrc:') && mrcSupported ? source : 'scrcpy:' + scrcpySelectedId
      const selectedDisplay = sourceSelectValue.startsWith('scrcpy:')
        ? sourceDisplays.find((item) => 'scrcpy:' + item.id === sourceSelectValue) || null
        : null
      const displayNote = source.startsWith('mrc:')
        ? mrcDims || ''
        : selectedDisplay && selectedDisplay.width
          ? selectedDisplay.width + '×' + selectedDisplay.height
          : ''
      const displayOptions = (mrcSupported
        ? [
            { value: 'mrc:rgb', tag: 'MRC', label: 'Rgb' + (mrcDims ? ' • ' + mrcDims : '') },
            { value: 'mrc:gray', tag: 'MRC', label: 'Gray' + (mrcDims ? ' • ' + mrcDims : '') },
          ]
        : []
      ).concat(
        sourceDisplays.map((display) => ({
          value: 'scrcpy:' + display.id,
          tag: 'SCRCPY',
          label:
            'Display ' +
            display.id +
            (display.width ? ' • ' + display.width + '×' + display.height : '') +
            (display.type === 'VIRTUAL'
              ? '（虚拟）'
              : display.width === 3840 && display.height === 1200
                ? '（眼镜）'
                : ''),
        })),
      )
      const currentDisplayOption =
        displayOptions.find((option) => option.value === sourceSelectValue) || displayOptions[0]

      return h(
        'div',
        {
          onPointerDownCapture: markInteract,
          onFocusCapture: markInteract,
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 0,
            padding: '0 10px 10px',
            height: '100%',
            overflow: 'auto',
            position: 'relative',
            color: C.text,
            fontSize: 12,
          },
        },
        h(
          'div',
          {
            ref: menuRootRef,
            style: { position: 'relative', display: 'flex', alignItems: 'center', gap: 8, padding: '9px 2px 0', minHeight: 26 },
          },
          h('span', { style: { width: 7, height: 7, borderRadius: '50%', background: online ? C.success : C.error, flex: '0 0 auto' } }),
          h(
            'button',
            {
              onClick: () => { setMenuOpen((value) => !value); setConnectOpen(false); setConnectErr('') },
              title: '切换设备：选择已连接设备，或通过 IP 连接新设备',
              'aria-haspopup': 'listbox',
              'aria-expanded': menuOpen ? 'true' : 'false',
              style: {
                display: 'flex',
                alignItems: 'center',
                height: 24,
                minWidth: 0,
                maxWidth: '60%',
                padding: '0 20px 0 2px',
                border: 0,
                borderRadius: 6,
                background: 'transparent',
                color: C.text,
                fontSize: 13,
                fontWeight: 600,
                letterSpacing: '.2px',
                cursor: 'pointer',
                position: 'relative',
                overflow: 'hidden',
              },
            },
            h(
              'span',
              { style: { display: 'flex', alignItems: 'center', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              currentSerial ? [device.model || info.model || info.name || '设备', mdot(), currentSerial] : ['未连接'],
            ),
            h('span', { style: { position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)', color: C.faint, pointerEvents: 'none', display: 'inline-flex' } }, chevronIcon(10)),
          ),
          h(
            'button',
            {
              onClick: () => { refreshDevice() },
              onMouseEnter: () => setRefreshHover(true),
              onMouseLeave: () => { setRefreshHover(false); setRefreshDown(false) },
              onMouseDown: () => setRefreshDown(true),
              onMouseUp: () => setRefreshDown(false),
              onBlur: () => setRefreshDown(false),
              title: '刷新：检查 adb 连接（在线跳过连接）并重新拉取投屏流',
              style: {
                marginLeft: 'auto',
                height: 24,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '0 8px',
                border: '1px solid ' + (refreshHover || refreshDown ? C.border : 'transparent'),
                borderRadius: 6,
                background: refreshDown ? 'rgba(127,127,127,0.22)' : refreshHover ? 'rgba(127,127,127,0.12)' : 'transparent',
                color: refreshHover || refreshDown ? C.text : C.sub,
                fontSize: 11,
                cursor: 'pointer',
                flex: '0 0 auto',
                transform: refreshDown ? 'scale(0.94)' : 'none',
                transition: 'background .15s ease, color .15s ease, border-color .15s ease, transform .08s ease',
              },
            },
            h(
              'svg',
              {
                width: 12,
                height: 12,
                viewBox: '0 0 16 16',
                fill: 'none',
                style: { display: 'block' },
              },
              h('path', { d: 'M13 8a5 5 0 1 1-1.5-3.54M13 2.5V5h-2.5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
            ),
            '刷新',
          ),
          menuOpen
            ? h(
                'div',
                {
                  style: {
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    left: 0,
                    zIndex: 30,
                    minWidth: 260,
                    maxWidth: 380,
                    padding: 4,
                    background: 'var(--dsw-specific-menu, ' + C.surface + ')',
                    backdropFilter: 'var(--dsw-menu-backdrop-filter, blur(16px))',
                    WebkitBackdropFilter: 'var(--dsw-menu-backdrop-filter, blur(16px))',
                    border: '1px solid ' + C.border,
                    borderRadius: 10,
                    boxShadow: '0 12px 32px rgba(0,0,0,.35)',
                    overflow: 'hidden',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', maxHeight: 220, overflow: 'auto' } },
                  switchDevices.length
                    ? switchDevices.map((item) =>
                        h(
                          'button',
                          {
                            key: item.serial,
                            onClick: () => selectDevice(item),
                            onMouseEnter: () => setHoverSerial(item.serial),
                            onMouseLeave: () => setHoverSerial(null),
                            title: item.serial,
                            'aria-selected': item.serial === currentSerial ? 'true' : 'false',
                            style: {
                              display: 'flex',
                              alignItems: 'center',
                              gap: 8,
                              width: '100%',
                              padding: '6px 8px',
                              background: hoverSerial === item.serial ? 'rgba(127,127,127,0.12)' : 'transparent',
                              color: C.text,
                              border: 0,
                              borderRadius: 6,
                              fontSize: 12,
                              textAlign: 'left',
                              cursor: item.state === 'device' ? 'pointer' : 'not-allowed',
                              opacity: item.state === 'device' ? 1 : 0.55,
                            },
                          },
                          h(
                            'span',
                            { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                            [item.label, mdot(), item.serial],
                          ),
                          h('span', { style: { flex: '0 0 auto', color: C.faint, fontSize: 10 } }, item.serial === currentSerial ? '✓' : ''),
                        ),
                      )
                    : h('div', { style: { padding: '8px 10px', color: C.faint, fontSize: 11 } }, '没有可用的 adb 设备'),
                ),
                h(
                  'button',
                  {
                    onClick: () => {
                      setMenuOpen(false)
                      setConnectOpen(true)
                      setConnectErr('')
                      setConnectValue(host || device.ip || '')
                    },
                    style: {
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      width: '100%',
                      padding: '6px 8px',
                      border: 0,
                      borderRadius: 6,
                      background: 'transparent',
                      color: C.sub,
                      fontSize: 12,
                      textAlign: 'left',
                      cursor: 'pointer',
                    },
                  },
                  '＋ 通过 IP 连接…',
                ),
              )
            : null,
          connectOpen
            ? h(
                'div',
                {
                  role: 'dialog',
                  style: {
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    left: 0,
                    zIndex: 70,
                    width: 320,
                    maxWidth: 'calc(100vw - 40px)',
                    background: 'var(--dsw-specific-menu, ' + C.surface + ')',
                    backdropFilter: 'var(--dsw-menu-backdrop-filter, blur(16px))',
                    WebkitBackdropFilter: 'var(--dsw-menu-backdrop-filter, blur(16px))',
                    border: '1px solid ' + C.border,
                    borderRadius: 10,
                    boxShadow: '0 6px 24px rgba(0,0,0,.32)',
                    padding: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  },
                },
                h('div', { style: { fontSize: 13, fontWeight: 600 } }, '连接 ADB 设备'),
                h('div', { style: { fontSize: 11, color: C.sub, marginBottom: 4 } }, '输入设备的 IP 地址，走 adb connect 接入'),
                h('div', { style: { fontSize: 11, color: C.sub } }, '设备地址'),
                h('input', {
                  value: connectValue,
                  placeholder: '192.168.3.102:5555',
                  spellCheck: false,
                  autoComplete: 'off',
                  autoFocus: true,
                  onChange: (event) => setConnectValue(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') submitConnect()
                    if (event.key === 'Escape') { setConnectOpen(false); setConnectErr('') }
                  },
                  style: {
                    width: '100%',
                    height: 30,
                    boxSizing: 'border-box',
                    padding: '0 8px',
                    border: '1px solid ' + C.border,
                    borderRadius: 7,
                    background: 'transparent',
                    color: C.text,
                    fontSize: 12.5,
                    fontFamily: C.mono,
                    outline: 'none',
                  },
                }),
                h(
                  'div',
                  { style: { fontSize: 10.5, color: C.sub, lineHeight: '15px' } },
                  '手机与电脑需在同一局域网；USB 连过可先 adb tcpip 5555，或手机打开「无线调试」。省略端口时默认 5555。',
                ),
                connectErr
                  ? h(
                      'div',
                      {
                        style: {
                          padding: '5px 8px',
                          borderRadius: 6,
                          border: '1px solid ' + C.border,
                          background: 'transparent',
                          color: C.error,
                          fontSize: 10.5,
                          lineHeight: '15px',
                          fontFamily: C.mono,
                          wordBreak: 'break-all',
                        },
                      },
                      connectErr,
                    )
                  : null,
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
                  h(
                    'button',
                    {
                      onClick: () => { if (busy) return; setConnectOpen(false); setConnectErr('') },
                      style: {
                        padding: '4px 12px',
                        borderRadius: 7,
                        border: '1px solid ' + C.border,
                        background: 'transparent',
                        color: C.text,
                        fontSize: 11.5,
                        lineHeight: '17px',
                        cursor: 'pointer',
                      },
                    },
                    '取消',
                  ),
                  h(
                    'button',
                    {
                      onClick: submitConnect,
                      disabled: busy || !connectValue.trim(),
                      style: {
                        padding: '4px 12px',
                        borderRadius: 7,
                        border: '1px solid ' + C.accent,
                        background: C.accent,
                        color: 'light-dark(#f9fafb, #0f1115)',
                        fontSize: 11.5,
                        lineHeight: '17px',
                        fontWeight: 500,
                        cursor: busy || !connectValue.trim() ? 'not-allowed' : 'pointer',
                        opacity: busy || !connectValue.trim() ? 0.6 : 1,
                      },
                    },
                    busy ? '连接中…' : '连接',
                  ),
                ),
              )
            : null,
        ),
        refreshHint
          ? h(
              'div',
              { style: { fontSize: 10, lineHeight: '15px', color: C.sub, padding: '2px 2px 0' } },
              refreshHint,
            )
          : null,
        hasDeviceInfo
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'stretch',
                  flexWrap: 'wrap',
                  gap: 0,
                  margin: '4px 0 2px',
                  padding: 0,
                  minHeight: 24,
                  fontSize: 11,
                  color: C.faint,
                  background: 'rgba(127,127,127,.06)',
                  border: '1px solid rgba(127,127,127,.10)',
                  borderRadius: 6,
                  overflow: 'hidden',
                },
              },
              infoCell(
                'SN',
                info.sn
                  ? h(
                      'button',
                      {
                        type: 'button',
                        onClick: copySn,
                        title: snCopied === 'ok' ? '已复制' : snCopied === 'fail' ? '复制失败' : '复制 SN',
                        'aria-label': snCopied === 'ok' ? '已复制' : snCopied === 'fail' ? '复制失败' : '复制 SN',
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          margin: '-3px -5px',
                          padding: '3px 5px',
                          border: 0,
                          borderRadius: 4,
                          background: 'transparent',
                          color: snCopied === 'ok' ? C.success : snCopied === 'fail' ? C.error : C.faint,
                          cursor: 'pointer',
                          lineHeight: 0,
                        },
                      },
                      infoValue(info.sn, true),
                      h(
                        'svg',
                        { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true', style: { flex: '0 0 auto', color: snCopied === 'ok' ? C.success : snCopied === 'fail' ? C.error : C.faint } },
                        h('rect', { x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.6, stroke: 'currentColor', strokeWidth: 1.4 }),
                        h('path', { d: 'M10.5 5.5V4.1A1.6 1.6 0 0 0 8.9 2.5H4.1A1.6 1.6 0 0 0 2.5 4.1v4.8A1.6 1.6 0 0 0 4.1 10.5h1.4', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' }),
                      ),
                    )
                  : infoValue('—', true),
                true,
              ),
              device.battery && device.battery.percent !== undefined
                ? infoCell(
                    '电量',
                    h(
                      'span',
                      { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
                      batteryIcon(device.battery.percent),
                      infoValue(device.battery.percent + '%', true),
                    ),
                  )
                : null,
              info.android ? infoCell('系统', infoValue('Android ' + info.android, true)) : null,
            )
          : null,
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '6px 0',
              borderBottom: '1px solid ' + C.border,
              fontSize: 11,
            },
          },
          h(
            'button',
            {
              type: 'button',
              onClick: () => {
                setDisplayMenuOpen((value) => !value)
                setMenuOpen(false)
              },
              title: '选择画面来源',
              style: {
                padding: '3px 2px',
                margin: '-3px -2px',
                background: 'transparent',
                color: C.faint,
                border: 0,
                fontSize: 11,
                cursor: 'pointer',
                flex: '0 0 auto',
              },
            },
            '显示',
          ),
          h(
            'div',
            { ref: displayRootRef, style: { position: 'relative', flex: '0 1 auto', minWidth: 0, maxWidth: '100%' } },
            h(
              'button',
              {
                type: 'button',
                onClick: () => {
                  setDisplayMenuOpen((value) => !value)
                  setMenuOpen(false)
                },
                title: '选择画面来源',
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '3px 8px',
                  background: C.surface,
                  color: C.text,
                  border: '1px solid ' + C.border,
                  borderRadius: 6,
                  fontSize: 11,
                  textAlign: 'left',
                  cursor: 'pointer',
                  overflow: 'hidden',
                },
              },
              h(
                'span',
                { style: { minWidth: 0, maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                [currentDisplayOption.tag, mdot(), currentDisplayOption.label],
              ),
              h(
                'svg',
                {
                  width: 12,
                  height: 12,
                  viewBox: '0 0 16 16',
                  fill: 'none',
                  style: { marginLeft: 'auto', flex: '0 0 auto', color: C.faint },
                },
                h('path', {
                  d: 'M3 6 L8 10 L13 6',
                  stroke: 'currentColor',
                  strokeWidth: 1.8,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                }),
              ),
            ),
            displayMenuOpen
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      top: 'calc(100% + 4px)',
                      left: 0,
                      zIndex: 30,
                      minWidth: 200,
                      maxWidth: 320,
                      padding: 4,
                      background: 'var(--dsw-specific-menu, ' + C.surface + ')',
                      backdropFilter: 'var(--dsw-menu-backdrop-filter, blur(16px))',
                      WebkitBackdropFilter: 'var(--dsw-menu-backdrop-filter, blur(16px))',
                      border: '1px solid ' + C.border,
                      borderRadius: 10,
                      boxShadow: '0 12px 32px rgba(0,0,0,.35)',
                      overflow: 'hidden',
                    },
                    onMouseLeave: () => setHoverSource(null),
                  },
                  displayOptions.map((option) =>
                    h(
                      'button',
                      {
                        key: option.value,
                        onClick: () => {
                          setDisplayMenuOpen(false)
                          changeSource(option.value)
                        },
                        onMouseEnter: () => setHoverSource(option.value),
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          width: '100%',
                          padding: '6px 8px',
                          background:
                            hoverSource === option.value
                              ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))'
                              : 'transparent',
                          color: C.text,
                          border: 0,
                          borderRadius: 6,
                          fontSize: 12,
                          textAlign: 'left',
                          cursor: 'pointer',
                        },
                      },
                      h(
                        'span',
                        { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        [option.tag, mdot(), option.label],
                      ),
                      h(
                        'span',
                        { style: { flex: '0 0 auto', color: C.faint, fontSize: 10 } },
                        option.value === sourceSelectValue ? '✓' : '',
                      ),
                    ),
                  ),
                )
              : null,
          ),
          h(
            'span',
            { style: { flex: '0 0 auto', marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4, color: C.faint, whiteSpace: 'nowrap' } },
            displayNote
              ? h('span', { style: { width: 8, height: 8, borderRadius: 2, background: online ? C.success : C.border, flex: '0 0 auto' } })
              : null,
            displayNote ? displayNote.split('×').join(' × ') : '',
          ),
        ),
        source.startsWith('mrc:')
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              mrcError && !mrcLive
                ? h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 11 } },
                    h('span', { style: { color: C.error || '#f87171' } }, 'MRC 画面不可用：' + mrcError),
                    mrcRepairAvailable
                      ? h(
                          'button',
                          {
                            type: 'button',
                            onClick: repairMrcNetwork,
                            disabled: mrcRepairBusy,
                            title: '重启宿主以恢复 macOS 本地网络权限',
                            style: {
                              padding: '2px 8px',
                              borderRadius: 5,
                              border: '1px solid ' + C.border,
                              background: 'transparent',
                              color: C.text,
                              fontSize: 10.5,
                              cursor: mrcRepairBusy ? 'not-allowed' : 'pointer',
                              opacity: mrcRepairBusy ? 0.6 : 1,
                            },
                          },
                          mrcRepairBusy ? '正在修复…' : '一键修复连接',
                        )
                      : null,
                  )
                : null,
              viewerUrl
                ? mrcLive && mrcReady
                  ? h(
                      'div',
                      {
                        style: {
                          position: 'relative',
                          width: '100%',
                          aspectRatio: '16 / 10',
                          background: '#000',
                          borderRadius: 6,
                          overflow: 'hidden',
                        },
                      },
                      mrcLocal && !mrcFallback && docVisible
                        ? h('canvas', {
                            ref: setMrcCanvasNode,
                            style: { width: '100%', height: '100%', display: 'block', background: '#000' },
                          })
                        : !docVisible
                          ? h('div', {
                              style: { width: '100%', height: '100%', background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#666', fontSize: 12 },
                            }, '窗口已隐藏，已暂停 MRC 播放')
                            : h('iframe', {
                              key: 'mrc-live-' + mrcNonce,
                              ref: mrcFrameRef,
                              src: '/remote/mrc/viewer' + (device.serial ? '?serial=' + encodeURIComponent(device.serial) : ''),
                              title: 'MRC 画面',
                              allow: 'autoplay',
                              style: { width: '100%', height: '100%', border: 0, background: '#000' },
                            }),
                      // standby 覆盖层：canvas 常驻，避免 OffscreenCanvas 的 DOM 画布被卸载后 Worker 无处可画
                      mrcLocal && !mrcFallback && docVisible && mrcStandby
                        ? h('div', {
                            style: { position: 'absolute', inset: 0, background: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#666', fontSize: 12 },
                          }, '其他窗口/应用正在显示 MRC 画面，切到本窗口后自动接管')
                        : null,
                      h('div', {
                        ref: mrcBadgeRef,
                        style: {
                          position: 'absolute',
                          left: 8,
                          top: 8,
                          padding: '1px 5px',
                          fontSize: 10,
                          lineHeight: '14px',
                          borderRadius: 3,
                          color: '#ddd',
                          background: 'rgba(0,0,0,0.5)',
                          fontFamily: 'monospace',
                          pointerEvents: 'none',
                        },
                      }, mrcLocal && !mrcFallback ? 'HUB' : 'IFRAME'),
                      h(
                        'div',
                        { style: { position: 'absolute', right: 8, bottom: 8, display: 'flex', alignItems: 'center', gap: 6 } },
                        overlayButton(overlayIcon('camera'), '截屏', mrcShot, { title: '截屏并下载 PNG' }),
                        overlayButton(mrcRecording ? overlayIcon('stop') : overlayIcon('record'), mrcRecording ? '录制中' : '录屏', mrcRecording ? mrcStopRecording : mrcStartRecording, {
                          tone: mrcRecording ? 'danger' : undefined,
                          title: mrcLive ? '录制画面为 WebM' : '等待实时流，准备后即可录制',
                        }),
                        mrcBusy
                          ? overlayButton(
                              mrcStopped ? overlayIcon('play') : overlayIcon('stop'),
                              mrcBusy === 'starting' ? '启动中…' : '关闭中…',
                              () => {},
                              { title: '正在切换投屏状态，请稍候', disabled: true },
                            )
                          : mrcStopped
                            ? overlayButton(overlayIcon('play'), '启动投屏', mrcStartCasting, { title: '重新启动 MRC 投屏' })
                            : overlayButton(overlayIcon('stop'), '停止投屏', mrcStopCasting, { title: '停止 MRC 投屏，不会自动重连' }),
                      ),
                    )
                  : h(
                      'div',
                      {
                        style: {
                          position: 'relative',
                          width: '100%',
                          aspectRatio: '16 / 10',
                          background: '#000',
                          borderRadius: 6,
                          display: 'grid',
                          placeItems: 'center',
                          color: C.faint,
                          fontSize: 11,
                        },
                      },
                      mrcBusy === 'starting' || mrcStartingNow
                        ? '正在启动投屏…'
                        : mrcBusy === 'stopping'
                          ? '正在停止投屏…'
                          : mrcStopped
                            ? '已停止投屏'
                            : '等待投屏画面…',
                      mrcStopped || mrcBusy || mrcStartingNow
                        ? h(
                            'div',
                            { style: { position: 'absolute', right: 8, bottom: 8, display: 'flex', alignItems: 'center', gap: 6 } },
                            mrcBusy === 'starting' || mrcStartingNow
                              ? overlayButton(overlayIcon('play'), '启动中…', () => {}, { disabled: true, title: '正在启动投屏，请稍候' })
                              : mrcBusy === 'stopping'
                                ? overlayButton(overlayIcon('stop'), '关闭中…', () => {}, { disabled: true, title: '正在停止投屏，请稍候' })
                                : overlayButton(overlayIcon('play'), '启动投屏', mrcStartCasting, { title: '重新启动 MRC 投屏' }),
                          )
                        : null,
                    )
                : h('div', { style: { fontSize: 11, color: C.faint } }, '等待设备 IP…'),
              h(
                'div',
                { style: { fontSize: 10, color: C.faint, display: 'flex', gap: 8, alignItems: 'center' } },
                'MRC · ' +
                  (mrcStrategy === 'gray' ? 'Gray' : 'Rgb') +
                  ' · ' +
                  (mrcBusy === 'starting'
                    ? '启动中'
                    : mrcBusy === 'stopping'
                      ? '关闭中'
                      : mrc && mrc.status && mrc.status.state
                        ? mrcStateText(mrc.status.state)
                        : '连接中…'),
              ),
            )
          : h(ScreenView, {
              sessionKey,
              key: 'scrcpy-view-' + (device.serial || '') + '-' + screenNonce,
              online: online,
              serial: device.serial,
              displayId: device.displayId,
              leftOnly: stereo,
              uxr: uxrSupported,
              onReset: () => setScreenNonce((value) => value + 1),
            }),
        log ? h('div', { style: { color: C.faint, fontSize: 10, fontFamily: C.mono, wordBreak: 'break-all' } }, log) : null,
        h('div', { style: { color: C.faint, fontSize: 10, lineHeight: '16px', borderTop: '1px solid ' + C.hairline, paddingTop: 6 } },
          '点击画面 = 触摸注入（scrcpy 控制通道），拖动 = 滑动；右下角可截屏 / 录屏。'),
      )
    }
    function TabIcon(props) {
      const size = (props && props.size) || 16
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          xmlns: 'http://www.w3.org/2000/svg',
          'aria-hidden': 'true',
        },
        h('rect', { x: 1.4, y: 4.9, width: 5.6, height: 6.2, rx: 2.4, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('rect', { x: 9, y: 4.9, width: 5.6, height: 6.2, rx: 2.4, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('path', { d: 'M7 7.5c.6-.6 1.4-.6 2 0', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
      )
    }

    function TabTitle() {
      return h('span', { style: { fontWeight: 600 } }, 'Rokid Remote')
    }

    // 原生 sidebar.right.pane.tab 槽主体：通过宿主注入的 useTabInfo 读取页签可见态。
    function RokidNativeSlotTab(props) {
      const info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      const sid = props && props.sessionId
      const visible = !!(info && info.tab && info.tab.visible)
      return h(RokidRemotePanel, {
        ...(props || {}),
        key: 'rokid-remote:' + (sid || 'default'),
        sessionId: sid || '',
        tabSessionId: sid || '',
        visible,
      })
    }

    // 对齐宿主 / awf / logcat 的会话头按钮尺寸：按 root font-size/14 缩放（默认 16px → 1.14x），
    // 否则图标、圆角、点击热区与左边距会和同一行的其它按钮不一致。
    function rokidHeaderScale() {
      try {
        if (
          typeof window !== 'undefined' &&
          typeof window.getComputedStyle === 'function' &&
          typeof document !== 'undefined' &&
          document.documentElement
        ) {
          const rootFont = parseFloat(window.getComputedStyle(document.documentElement).fontSize)
          if (Number.isFinite(rootFont) && rootFont > 0) return rootFont / 14
        }
      } catch (_error) {
        /* 宿主未就绪时按 1x */
      }
      return 1
    }

    // 会话头 utilities 图标入口（与 session-panel / awf / logcat / better-sidebar 同一行）。
    // 点击通过 better-sidebar 的 openTab 打开/聚焦右侧栏 Rokid Remote 页签（single 页签复用已开的）。
    function RokidHeaderButton(props) {
      const better = props && props.better
      const sessionId = props && props.sessionId
      const [active, setActive] = useState(() => isRokidTabVisible(sessionId))
      useEffect(() => {
        setActive(isRokidTabVisible(sessionId))
        return subscribeRokidTabVisible(() => setActive(isRokidTabVisible(sessionId)))
      }, [sessionId])
      const activeBg = 'rgba(255,255,255,0.10)'
      const scale = rokidHeaderScale()
      const f = (n) => Math.round(n * scale)
      const openRokid = () => {
        try {
          if (better && typeof better.openTab === 'function') {
            better.openTab({ type: 'rokid-remote' }, { sessionId: sessionId })
          }
        } catch (error) {
          try {
            console.warn('[rokid-remote] 打开右侧栏面板失败', error)
          } catch (_error) {
            /* 忽略 */
          }
        }
      }
      return h(
        'button',
        {
          type: 'button',
          title: '打开 Rokid Remote 面板',
          'aria-label': '打开 Rokid Remote 面板',
          'aria-pressed': active ? 'true' : 'false',
          'data-rokid-header-button': 'true',
          'data-rokid-header-active': active ? 'true' : 'false',
          onClick: openRokid,
          onMouseEnter: (event) => {
            try {
              const el = event && event.currentTarget
              if (el) el.style.background = active ? 'rgba(255,255,255,0.16)' : activeBg
            } catch (_error) {
              /* 忽略 */
            }
          },
          onMouseLeave: (event) => {
            try {
              const el = event && event.currentTarget
              if (el) el.style.background = active ? activeBg : 'transparent'
            } catch (_error) {
              /* 忽略 */
            }
          },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flex: 'none',
            width: f(24),
            height: f(24),
            marginLeft: f(4),
            padding: 0,
            border: 'none',
            borderRadius: f(6),
            background: active ? activeBg : 'transparent',
            color: 'inherit',
            cursor: 'pointer',
            opacity: 0.82,
          },
        },
        h(TabIcon, { size: f(14) }),
      )
    }

    // DSH 左侧栏全局面板入口（sidebar.panellist 只渲染图标，label/选中态由宿主负责）
    function SidebarPanelIcon(props) {
      const size = props && props.size ? props.size : 18
      return h(TabIcon, { size, active: Boolean(props && props.active) })
    }

    // DSH 左侧栏入口打开的 main 全局面板：复用现有 RokidRemotePanel，仅在宿主 main 区给出合适容器
    function RokidRemoteMainPanel(slotProps) {
      const sid = slotProps && slotProps.sessionId
      let darwinDesktop = false
      try {
        darwinDesktop =
          typeof document !== 'undefined' &&
          document.documentElement &&
          document.documentElement.dataset &&
          document.documentElement.dataset.platform === 'darwin'
      } catch {
        /* ignore */
      }
      // Windows titlebar height 已由 AppFrame 作为 padding-top 计入，这里仅在 macOS 桌面叠加 frame chrome 留白
      const padding = darwinDesktop
        ? 'calc(16px + var(--dsh-frame-top-clearance, 0px)) 20px 16px'
        : '16px 20px 16px'
      return h(
        'div',
        {
          style: {
            height: '100%',
            width: '100%',
            boxSizing: 'border-box',
            overflow: 'hidden',
            padding,
          },
        },
        h(
          'div',
          {
            style: {
              height: '100%',
              width: '100%',
              maxWidth: 760,
              margin: '0 auto',
              minHeight: 0,
              display: 'flex',
              flexDirection: 'column',
            },
          },
          h(RokidRemotePanel, {
            ...(slotProps || {}),
            // main 是 root scope，宿主不传 sessionId；给稳定的全局面板 key，避免每次重启生成随机 tab 会话丢配置
            panelKey: 'rokid-remote-main',
            key: 'rokid-remote-main:' + (sid || 'global'),
            sessionId: sid || '',
          }),
        ),
      )
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => {
        const disposers = []
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: 'rokid-remote',
          inject: (sessionId) => ({ sessionId }),
        }, RokidNativeSlotTab)))

        // better-sidebar 接管右侧边栏时宿主原生 tab 槽不渲染，需注册到它的 tab 服务。
        // 未安装 better-sidebar 时该回调永不触发，原生槽位仍生效。
        disposers.push(ctx.inject(['betterSidebar'], (injected) => {
          const better = injected.get('betterSidebar')
          if (!better || typeof better.registerTab !== 'function') return () => {}
          try {
            const end = better.registerTab({
              id: 'rokid-remote',
              title: 'Rokid Remote',
              description: 'scrcpy 实时投屏与触摸注入',
              icon: TabIcon,
              single: true,
              component: (tabProps) => {
                const sid = tabProps && tabProps.scope && tabProps.scope.sessionId
                return h(RokidRemotePanel, {
                  key: 'rokid-remote:' + (sid || 'default'),
                  sessionId: sid || '',
                  tabSessionId: sid || '',
                  visible: Boolean(tabProps && tabProps.visible === true),
                })
              },
            })
            // 会话头 utilities 图标入口：点击打开/聚焦右侧栏 Rokid Remote 页签
            const endHeader = ctx.slots.inject('conversation.session.header.utilities', () =>
              ctx.slots.register({
                name: 'conversation.session.header.utilities',
                id: 'rokid-remote-header',
                priority: 3,
                inject: (sessionId) => ({ sessionId }),
              }, (slotProps) => h(RokidHeaderButton, { better: better, sessionId: slotProps && slotProps.sessionId })),
            )
            return () => {
              try { endHeader() } catch { /* ignore */ }
              try { end() } catch { /* ignore */ }
            }
          } catch { return () => {} }
        }))
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: 'rokid-remote',
          inject: (sessionId) => ({ sessionId }),
        }, TabTitle)))
        // DSH 左侧栏全局入口：sidebar.panellist 图标 + main keyed 全局面板（原右侧栏页签保留不变）
        disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'rokid-remote',
          order: 20,
          label: 'Rokid Remote',
        }, SidebarPanelIcon)))
        disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'rokid-remote',
        }, RokidRemoteMainPanel)))
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch { /* ignore */ }
          }
        }
      })
    }

    exports.inject = inject
    exports.apply = apply
    exports.RokidRemotePanel = RokidRemotePanel
    exports.ScreenView = ScreenView
    exports.requestJson = requestJson
    exports.errorText = errorText
    exports.readPanelKey = readPanelKey
    exports.readPageSerial = readPageSerial
    exports.savePageSerial = savePageSerial
    exports.serialStorageKey = serialStorageKey
    exports.readSessionKey = readSessionKey
    exports.sourcesStorageKey = sourcesStorageKey
    exports.readDeviceSources = readDeviceSources
    exports.saveDeviceSource = saveDeviceSource
    exports.defaultSourceFor = defaultSourceFor
    exports.resolveSourceForDevice = resolveSourceForDevice
    exports.resolveDeviceSource = resolveDeviceSource
    exports.rememberDeviceSource = rememberDeviceSource
    exports.mrcWorkerSupported = mrcWorkerSupported
    exports.mrcBadgeText = mrcBadgeText
    exports.mrcWorkerMain = mrcWorkerMain
    return module.exports
  },
})
