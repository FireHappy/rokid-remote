// Orbit UXR —— 客户端（ModuleLoader chunk）
//
// 挂载：DSH 右侧边栏「Orbit UXR」页签。
//   GET  /orbit/state        设备详情（SN/名称/型号/厂商/Android/SDK）+ Display 列表 + 测试桥
//   GET  /orbit/screenshot   截屏（轮询 / 截屏下载）
//   POST /orbit/tap|swipe|key|connect|display
//   POST /orbit/bridge       UXR 测试桥调用（test_mode.* / viewer.* / input.* / sdk.state）
//   POST /orbit/bridge/connect|disconnect  adb forward 建立 / 拆除测试桥通道
//
// 约束：纯 h() 手写、无构建步骤、无外部依赖；颜色全部使用 DSH 主题变量。
//   注意：本文件导出的 inject 是 cordis **服务键**（slots），不是包名。
window.__ModuleLoader__.load({
  id: 'orbit-uxr',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useRef, useState } = React

    const POLL_MS = 2000
    const SHOT_MS = 700
    const TAP_SLOP = 6
    const STREAM_PATH = '/orbit/stream'
    const RETRY_MS = 3000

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

    async function requestJson(url, init) {
      const res = await fetch(url, { credentials: 'same-origin', ...init })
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

    const getJson = (url) => requestJson(url)
    const postJson = (url, body) =>
      requestJson(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })

    function errorText(payload) {
      if (!payload) return '无响应'
      if (payload.ok) return ''
      if (payload.error && payload.error.message) return payload.error.message
      if (payload.message) return payload.message
      if (payload.code) return payload.code
      return '请求失败'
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

    function overlayButton(icon, label, onClick, opts) {
      const o = opts || {}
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
            border: '1px solid rgba(255,255,255,0.22)',
            background: 'rgba(0,0,0,0.55)',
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
        icon,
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
    //   兜底：环境没有 WebCodecs 时退回 /orbit/screenshot 轮询 + REST 点按
    //   右下角悬浮按钮：截屏（PNG 下载）/ 录屏（WebM 下载）；眼镜立体屏只画左眼
    function ScreenView({ online, serial, displayId, leftOnly }) {
      const canvasRef = useRef(null)
      const imgRef = useRef(null)
      const dragRef = useRef(null)
      const wsRef = useRef(null)
      const decoderRef = useRef(null)
      const configRef = useRef({ codec: '', width: 0, height: 0 })
      const tsRef = useRef(0)
      const retryRef = useRef(null)
      const [mode, setMode] = useState('idle')
      const [note, setNote] = useState('')
      const [shotKey, setShotKey] = useState(Date.now())
      const [recording, setRecording] = useState(false)
      const recRef = useRef(null)
      // 3D 左右分屏屏（眼镜 HDMI）：只画左眼那一半，截屏/录屏天然也是左半
      const leftRef = useRef(Boolean(leftOnly))
      useEffect(() => {
        leftRef.current = Boolean(leftOnly)
      }, [leftOnly])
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
          const decoder = new VideoDecoder({
            output: (frame) => {
              const canvas = canvasRef.current
              if (canvas) {
                const width = leftRef.current
                  ? Math.max(1, Math.floor(frame.displayWidth / 2))
                  : frame.displayWidth
                if (canvas.width !== width) canvas.width = width
                if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight
                const ctx = canvas.getContext('2d')
                if (ctx) ctx.drawImage(frame, 0, 0, width, frame.displayHeight, 0, 0, width, frame.displayHeight)
              }
              frame.close()
            },
            error: (error) => {
              setNote('解码失败：' + (error && error.message ? error.message : String(error)))
              setMode('error')
            },
          })
          try {
            decoder.configure({ codec: codec.toLowerCase(), optimizeForLatency: true, avc: { format: 'annexb' } })
          } catch (error) {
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
            const codec = msg.codec
            if (codec !== configRef.current.codec) closeDecoder()
            configRef.current = { codec, width: msg.width || 0, height: msg.height || 0 }
            const canvas = canvasRef.current
            if (canvas && msg.width) {
              canvas.width = msg.width
              canvas.height = msg.height
            }
            setMode('live')
            setNote('')
          } else if (msg.type === 'error') {
            setMode('error')
            setNote(msg.message || '流启动失败')
          } else if (msg.type === 'end') {
            setMode('error')
            setNote('流已结束：' + (msg.reason || 'unknown'))
          }
        }

        const onBinary = (buffer) => {
          const bytes = new Uint8Array(buffer)
          if (bytes.length < 2) return
          const unit = bytes.subarray(1)
          let decoder = decoderRef.current
          if (!decoder || decoder.state !== 'configured') {
            const codec = codecFromAnnexB(unit) || configRef.current.codec
            decoder = ensureDecoder(codec)
            if (!decoder) return
          }
          tsRef.current += 33333
          try {
            decoder.decode(
              new EncodedVideoChunk({
                type: bytes[0] === 1 ? 'key' : 'delta',
                timestamp: tsRef.current,
                data: unit,
              }),
            )
          } catch (error) {
            setNote('喂帧失败：' + (error && error.message ? error.message : String(error)))
          }
        }

        const open = () => {
          if (closed) return
          setMode('connecting')
          const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://'
          const params = []
          if (serial) params.push('serial=' + encodeURIComponent(serial))
          if (displayId !== null && displayId !== undefined) {
            params.push('displayId=' + encodeURIComponent(String(displayId)))
          }
          const query = params.length ? '?' + params.join('&') : ''
          let ws = null
          try {
            ws = new WebSocket(scheme + location.host + STREAM_PATH + query)
          } catch (error) {
            setMode('error')
            setNote('WebSocket 建连失败：' + (error && error.message ? error.message : String(error)))
            return
          }
          ws.binaryType = 'arraybuffer'
          wsRef.current = ws
          ws.onmessage = (event) => {
            if (typeof event.data === 'string') onText(event.data)
            else onBinary(event.data)
          }
          ws.onclose = () => {
            if (closed) return
            setMode('error')
            closeDecoder()
            retryRef.current = setTimeout(open, RETRY_MS)
          }
          ws.onerror = () => {
            /* onclose 里统一处理 */
          }
        }

        open()
        return () => {
          closed = true
          if (retryRef.current) clearTimeout(retryRef.current)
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
      }, [online, serial, displayId, webCodecs])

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

      const sendTouch = (action, point) => {
        const ws = wsRef.current
        if (!live || !ws || ws.readyState !== 1) return false
        // 画面只画了左半，触摸坐标也要折算回设备左半（否则点到的是中间那条缝）
        const x = leftRef.current ? point.x / 2 : point.x
        ws.send(JSON.stringify({ type: 'touch', action, x, y: point.y }))
        return true
      }

      const onPointerDown = (event) => {
        event.preventDefault()
        const p = pointOf(event)
        if (!p) return
        dragRef.current = { start: p, at: Date.now() }
        if (live) sendTouch('down', p)
      }

      const onPointerMove = (event) => {
        if (!dragRef.current || !live) return
        const p = pointOf(event)
        if (p) sendTouch('move', p)
      }

      const onPointerUp = (event) => {
        const drag = dragRef.current
        dragRef.current = null
        if (!drag) return
        const p = pointOf(event)
        if (live) {
          sendTouch('up', p || drag.start)
          return
        }
        if (!p) return
        const dx = (p.x - drag.start.x) * p.rect.width
        const dy = (p.y - drag.start.y) * p.rect.height
        if (Math.hypot(dx, dy) <= TAP_SLOP) {
          postJson('/orbit/tap', { x: p.x, y: p.y })
        } else {
          postJson('/orbit/swipe', {
            from: drag.start,
            to: p,
            durationMs: Math.max(80, Math.min(1200, Date.now() - drag.at)),
          })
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
            if (blob) download(blob, 'orbit-shot-' + stamp() + '.png')
          }, 'image/png')
          return
        }
        try {
          const res = await fetch('/orbit/screenshot?t=' + Date.now(), { credentials: 'same-origin' })
          if (!res.ok) throw new Error('HTTP ' + res.status)
          download(await res.blob(), 'orbit-shot-' + stamp() + '.png')
        } catch (error) {
          setNote('截屏失败：' + (error && error.message ? error.message : String(error)))
        }
      }, [live])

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
          if (blob.size) download(blob, 'orbit-rec-' + stamp() + '.webm')
          setRecording(false)
        }
        recRef.current = { recorder }
        recorder.start(500)
        setRecording(true)
        setNote('')
      }, [])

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
        width: '100%',
        height: 'auto',
        cursor: 'crosshair',
        touchAction: 'none',
        userSelect: 'none',
        background: '#000',
      }

      return h(
        'div',
        {
          style: {
            position: 'relative',
            border: '1px solid ' + C.border,
            borderRadius: C.radius,
            background: '#000',
            overflow: 'hidden',
            minHeight: 160,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          },
        },
        !online
          ? h('div', { style: { color: C.faint, fontSize: 11, padding: 20 } }, '设备未连接')
          : webCodecs
            ? h('canvas', { ref: canvasRef, onPointerDown, onPointerMove, onPointerUp, style: surfaceStyle })
            : h('img', {
                ref: imgRef,
                src: '/orbit/screenshot?t=' + shotKey,
                alt: 'device screen',
                draggable: false,
                onPointerDown,
                onPointerUp,
                style: surfaceStyle,
              }),
        online && webCodecs && !live
          ? h(
              'div',
              {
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
                },
              },
              mode === 'connecting' ? '正在建立 scrcpy 流…' : '流断开，重连中…',
            )
          : null,
        note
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
          overlayButton('📷', '截屏', takeShot, { title: '截屏并下载 PNG' }),
          overlayButton(recording ? '⏹' : '🎬', recording ? '停止' : '录屏', recording ? stopRecording : startRecording, {
            disabled: !live && !recording,
            title: live ? '录制画面为 WebM' : '需要实时流才能录制',
          }),
        ),
      )
    }

    function OrbitPanel() {
      const [state, setState] = useState(null)
      const [stateError, setStateError] = useState('')
      const [busy, setBusy] = useState(false)
      const [log, setLog] = useState('')
      const [host, setHost] = useState('')
      const [port, setPort] = useState('')
      const [bridgePort, setBridgePort] = useState('')
      const [bridgeRemote, setBridgeRemote] = useState('')
      const [pose, setPose] = useState({ x: '0', y: '0', z: '-2', yaw: '0', pitch: '0' })
      const [sdk, setSdk] = useState(null)
      const aliveRef = useRef(true)
      const seededRef = useRef(false)

      useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
        }
      }, [])

      const refreshState = useCallback(async () => {
        const payload = await getJson('/orbit/state')
        if (!aliveRef.current) return
        if (payload && payload.ok) {
          setState(payload)
          setStateError('')
        } else {
          setStateError(errorText(payload))
        }
      }, [])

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
          if (!payload.ok) console.warn('[orbit-uxr]', label, payload)
        } catch (error) {
          setLog(label + ' ✗ ' + (error instanceof Error ? error.message : String(error)))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }, [busy])

      const device = (state && state.device) || {}
      const bridge = (state && state.bridge) || {}
      const online = Boolean(device.connected)
      const info = device.info || {}
      const displays = Array.isArray(device.displays) ? device.displays : []
      const currentDisplay = displays.find((item) => item.id === device.displayId) || null
      // 眼镜立体屏（EXTERNAL / 3840×1200 左右分屏）：画面只取左眼那一半
      const stereo = Boolean(
        currentDisplay &&
          (currentDisplay.type === 'EXTERNAL' ||
            (currentDisplay.width === 3840 && currentDisplay.height === 1200)),
      )
      const inputStyle = {
        flex: '1 1 auto',
        minWidth: 0,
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
          doAction('切换 Display', () => postJson('/orbit/display', { displayId: Number(nextId) })),
        [doAction],
      )

      const doConnect = useCallback(() => {
        const targetHost = host.trim()
        if (!targetHost) return
        doAction('连接设备', () =>
          postJson('/orbit/connect', { host: targetHost, port: Number(port) || 5555 }),
        )
      }, [doAction, host, port])

      // —— 测试桥 ——
      const bridgeReady = Boolean(bridge.configured && bridge.forwarded && bridge.reachable)
      const bridgeLabel = !bridge.configured
        ? '未配置'
        : !bridge.forwarded
          ? '已配置 · 未转发'
          : !bridge.reachable
            ? '已转发 · 无响应'
            : '就绪' + (bridge.health && bridge.health.version ? ' · v' + bridge.health.version : '')

      useEffect(() => {
        if (bridge.port) setBridgePort((prev) => prev || String(bridge.port))
        if (bridge.remotePort) setBridgeRemote((prev) => prev || String(bridge.remotePort))
      }, [bridge.port, bridge.remotePort])

      const connectBridge = useCallback(
        () =>
          doAction('桥接', () =>
            postJson('/orbit/bridge/connect', {
              port: Number(bridgePort) || undefined,
              remotePort: Number(bridgeRemote) || undefined,
            }),
          ),
        [doAction, bridgePort, bridgeRemote],
      )

      const callBridgeTool = useCallback(
        (label, tool, args) =>
          doAction(label, async () => {
            const payload = await postJson('/orbit/bridge', { tool: tool, args: args || {} })
            if (tool === 'sdk.state' && payload.ok) setSdk(payload)
            return payload
          }),
        [doAction],
      )

      const applyPose = useCallback(() => {
        const nums = {}
        for (const key of ['x', 'y', 'z', 'yaw', 'pitch']) {
          const value = Number(pose[key])
          if (!Number.isFinite(value)) return
          nums[key] = value
        }
        callBridgeTool('应用位姿', 'viewer.set_pose', nums)
      }, [callBridgeTool, pose])

      const slider = (key, min, max) =>
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 4, flex: '1 1 0', minWidth: 0 } },
          h('span', { style: { color: C.faint, fontSize: 10, minWidth: 20 } }, key),
          h('input', {
            type: 'range',
            min: min,
            max: max,
            step: 1,
            value: Number(pose[key]) || 0,
            onChange: (event) => setPose((prev) => ({ ...prev, [key]: event.target.value })),
            style: { flex: '1 1 auto', minWidth: 0 },
          }),
          h('span', { style: { color: C.faint, fontSize: 10, fontFamily: C.mono, minWidth: 30, textAlign: 'right' } }, String(pose[key]) + '°'),
        )

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: 10,
            height: '100%',
            overflow: 'auto',
            color: C.text,
            fontSize: 12,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          dot(online ? C.success : C.error),
          h('span', { style: { fontWeight: 600 } }, 'Orbit UXR'),
          h('span', { style: { color: C.faint, fontSize: 11, marginLeft: 'auto' } },
            '测试桥 ' + bridgeLabel),
        ),
        stateError
          ? h('div', { style: { color: C.error, fontSize: 11 } }, '状态读取失败：' + stateError)
          : null,
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              columnGap: 12,
              rowGap: 6,
              minWidth: 0,
            },
          },
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', columnGap: 12, rowGap: 2, minWidth: 0 } },
            cell('名称', info.name || '—'),
            cell('型号', device.model || '—'),
            cell('SN', info.sn || '—', true),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, marginLeft: 'auto' } },
            h('input', {
              value: host,
              placeholder: '设备 IP',
              onChange: (event) => setHost(event.target.value),
              style: { ...inputStyle, flex: '0 0 118px', width: 118 },
            }),
            h('input', {
              value: port,
              placeholder: '端口',
              onChange: (event) => setPort(event.target.value),
              style: { ...inputStyle, flex: '0 0 52px', width: 52 },
            }),
            smallButton('连接', doConnect, {
              disabled: !host.trim(),
              title: 'adb connect host:port，成功后写回 ~/.orbit-uxr/config.json',
            }),
          ),
        ),
        displays.length > 1
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11 } },
              h('span', { style: { color: C.faint, minWidth: 54 } }, '显示'),
              h(
                'select',
                {
                  value: device.displayId === null || device.displayId === undefined ? '' : String(device.displayId),
                  onChange: (event) => changeDisplay(event.target.value),
                  style: {
                    flex: '1 1 auto',
                    minWidth: 0,
                    background: C.surface,
                    color: C.text,
                    border: '1px solid ' + C.border,
                    borderRadius: 6,
                    padding: '3px 6px',
                    fontSize: 11,
                  },
                },
                displays.map((display) =>
                  h(
                    'option',
                    { key: display.id, value: String(display.id) },
                    'Display ' +
                      display.id +
                      ' · ' +
                      display.width +
                      '×' +
                      display.height +
                      (display.type ? ' · ' + display.type : '') +
                      (display.name ? ' · ' + display.name : '') +
                      ((display.width === 3840 && display.height === 1200) || display.type === 'EXTERNAL'
                        ? '（眼镜）'
                        : ''),
                  ),
                ),
              ),
            )
          : null,
        h(ScreenView, {
          online: online,
          serial: device.serial,
          displayId: device.displayId,
          leftOnly: stereo,
        }),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
          smallButton('刷新', () => doAction('刷新状态', refreshState)),
          smallButton('停止投屏', () => doAction('停止投屏', () => postJson('/orbit/scrcpy/stop', {})), {
            disabled: !online,
          }),
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid ' + C.hairline, paddingTop: 8 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            dot(bridgeReady ? C.success : bridge.configured ? C.warn : C.faint),
            h('span', { style: { fontWeight: 600, fontSize: 11 } }, 'UXR 测试桥'),
            h('span', { style: { color: C.faint, fontSize: 10, marginLeft: 'auto' } }, bridgeLabel),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('input', {
              value: bridgePort,
              placeholder: '桥端口（默认 47654）',
              onChange: (event) => setBridgePort(event.target.value),
              style: { ...inputStyle, flex: '1 1 auto' },
            }),
            h('input', {
              value: bridgeRemote,
              placeholder: '设备端口',
              onChange: (event) => setBridgeRemote(event.target.value),
              style: { ...inputStyle, flex: '0 0 72px', width: 72 },
            }),
            smallButton('桥接', connectBridge, {
              disabled: !bridgePort.trim(),
              title: 'adb forward tcp:<桥端口> tcp:<设备端口>，成功后探活 /orbit/health',
            }),
            smallButton('断开', () => doAction('断开桥', () => postJson('/orbit/bridge/disconnect', {})), {
              disabled: !bridge.configured,
            }),
          ),
          bridge.error
            ? h('div', { style: { color: C.faint, fontSize: 10, fontFamily: C.mono, wordBreak: 'break-all' } },
                '桥错误：' + bridge.error)
            : null,
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            smallButton('开测试模式', () => callBridgeTool('测试模式', 'test_mode.enable'), { disabled: !bridgeReady }),
            smallButton('关测试模式', () => callBridgeTool('关闭测试模式', 'test_mode.disable'), { disabled: !bridgeReady }),
            smallButton('复位', () => callBridgeTool('复位测试模式', 'test_mode.reset'), { disabled: !bridgeReady }),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { color: C.faint, minWidth: 54, fontSize: 11 } }, '相机父级'),
            ['x', 'y', 'z'].map((key) =>
              h('input', {
                key: key,
                value: pose[key],
                onChange: (event) => setPose((prev) => ({ ...prev, [key]: event.target.value })),
                style: { ...inputStyle, flex: '1 1 0', textAlign: 'center' },
                title: 'ViewerRoot 位置 ' + key + '（米）',
              }),
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            h('span', { style: { color: C.faint, minWidth: 54, fontSize: 11 } }, '朝向'),
            slider('yaw', -180, 180),
            slider('pitch', -90, 90),
          ),
          h(
            'div',
            { style: { display: 'flex', flexWrap: 'wrap', gap: 6 } },
            smallButton('应用位姿', applyPose, { disabled: !bridgeReady }),
            smallButton('位姿归零', () => callBridgeTool('位姿归零', 'viewer.reset'), { disabled: !bridgeReady }),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
            h('span', { style: { color: C.faint, minWidth: 54, fontSize: 11 } }, '输入注入'),
            smallButton('←', () => callBridgeTool('左移', 'input.move_delta', { dx: -40, dy: 0 }), { disabled: !bridgeReady }),
            smallButton('↑', () => callBridgeTool('上移', 'input.move_delta', { dx: 0, dy: -40 }), { disabled: !bridgeReady }),
            smallButton('↓', () => callBridgeTool('下移', 'input.move_delta', { dx: 0, dy: 40 }), { disabled: !bridgeReady }),
            smallButton('→', () => callBridgeTool('右移', 'input.move_delta', { dx: 40, dy: 0 }), { disabled: !bridgeReady }),
            smallButton('按下', () => callBridgeTool('按下', 'input.press', { button: 'trigger' }), { disabled: !bridgeReady }),
            smallButton('抬起', () => callBridgeTool('抬起', 'input.release', { button: 'trigger' }), { disabled: !bridgeReady }),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            smallButton('SDK 状态', () => callBridgeTool('SDK 状态', 'sdk.state'), { disabled: !bridgeReady }),
            sdk && sdk.data
              ? h('span', { style: { color: C.faint, fontSize: 10, fontFamily: C.mono } },
                  sdk.data.module || sdk.data.viewer ? '测试模式 ' + (sdk.data.testMode ? '开' : '关') : '')
              : null,
          ),
          sdk && sdk.data
            ? h(
                'div',
                {
                  style: {
                    fontFamily: C.mono,
                    fontSize: 10,
                    color: C.faint,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    maxHeight: 140,
                    overflow: 'auto',
                    background: C.surface,
                    border: '1px solid ' + C.border,
                    borderRadius: 6,
                    padding: 6,
                  },
                },
                JSON.stringify(sdk.data, null, 1),
              )
            : null,
        ),
        log ? h('div', { style: { color: C.faint, fontSize: 10, fontFamily: C.mono, wordBreak: 'break-all' } }, log) : null,
        h('div', { style: { color: C.faint, fontSize: 10, lineHeight: '16px', borderTop: '1px solid ' + C.hairline, paddingTop: 6 } },
          '点击画面 = 触摸注入（scrcpy 控制通道），拖动 = 滑动；右下角可截屏 / 录屏。相机父级与输入注入走 UXR 测试桥：先在目标 app 启动 Test Bridge，再在上面填端口点「桥接」（adb forward 到设备），状态变为「就绪」后可用。'),
      )
    }

    function TabTitle() {
      return h('span', { style: { fontWeight: 600 } }, 'Orbit UXR')
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => {
        const disposers = []
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: 'orbit-uxr',
          inject: (sessionId) => ({ sessionId }),
        }, OrbitPanel)))

        // better-sidebar 接管右侧边栏时宿主原生 tab 槽不渲染，需注册到它的 tab 服务。
        // 未安装 better-sidebar 时该回调永不触发，原生槽位仍生效。
        disposers.push(ctx.inject(['betterSidebar'], (injected) => {
          const better = injected.get('betterSidebar')
          if (!better || typeof better.registerTab !== 'function') return () => {}
          try {
            const end = better.registerTab({
              id: 'orbit-uxr',
              title: 'Orbit UXR',
              description: 'scrcpy 实时投屏、触摸注入与 UXR 测试桥',
              single: true,
              component: (tabProps) => {
                const sid = tabProps && tabProps.scope && tabProps.scope.sessionId
                return h(OrbitPanel, { key: 'orbit-uxr:' + (sid || 'default') })
              },
            })
            return () => { try { end() } catch { /* ignore */ } }
          } catch { return () => {} }
        }))
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: 'orbit-uxr',
          inject: (sessionId) => ({ sessionId }),
        }, TabTitle)))
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch { /* ignore */ }
          }
        }
      })
    }

    exports.inject = inject
    exports.apply = apply
    exports.OrbitPanel = OrbitPanel
    exports.requestJson = requestJson
    exports.errorText = errorText
    return module.exports
  },
})
