// Orbit UXR —— 客户端（ModuleLoader chunk）
//
// 挂载：DSH 右侧边栏「Orbit UXR」页签。
//   GET  /orbit/state        设备状态 + 测试桥可用性
//   GET  /orbit/screenshot   截屏（轮询刷新）
//   POST /orbit/tap|swipe|key|connect
//   POST /orbit/bridge       UXR 测试桥透传（test_mode.* / viewer.* / sdk.state）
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

    function OrbitPanel() {
      const [state, setState] = useState(null)
      const [stateError, setStateError] = useState('')
      const [shotKey, setShotKey] = useState(Date.now())
      const [shotError, setShotError] = useState('')
      const [busy, setBusy] = useState(false)
      const [log, setLog] = useState('')
      const dragRef = useRef(null)
      const imgRef = useRef(null)
      const aliveRef = useRef(true)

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

      useEffect(() => {
        const timer = setInterval(() => {
          if (document.visibilityState === 'visible') setShotKey(Date.now())
        }, SHOT_MS)
        return () => clearInterval(timer)
      }, [])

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

      const pointOf = useCallback((event) => {
        const img = imgRef.current
        if (!img) return null
        const rect = img.getBoundingClientRect()
        if (!rect.width || !rect.height) return null
        return {
          x: (event.clientX - rect.left) / rect.width,
          y: (event.clientY - rect.top) / rect.height,
        }
      }, [])

      const onPointerDown = useCallback((event) => {
        event.preventDefault()
        const p = pointOf(event)
        if (p) dragRef.current = { start: p, last: p, at: Date.now(), moved: false }
      }, [pointOf])

      const onPointerUp = useCallback((event) => {
        const drag = dragRef.current
        dragRef.current = null
        if (!drag) return
        const p = pointOf(event)
        if (!p) return
        const img = imgRef.current
        const rect = img ? img.getBoundingClientRect() : null
        const dxPx = rect ? (p.x - drag.start.x) * rect.width : 0
        const dyPx = rect ? (p.y - drag.start.y) * rect.height : 0
        if (Math.hypot(dxPx, dyPx) <= TAP_SLOP) {
          doAction('点击 ' + p.x.toFixed(3) + ',' + p.y.toFixed(3), () =>
            postJson('/orbit/tap', { x: p.x, y: p.y }),
          )
        } else {
          const durationMs = Math.max(80, Math.min(1200, Date.now() - drag.at))
          doAction('拖拽', () =>
            postJson('/orbit/swipe', {
              from: drag.start,
              to: p,
              durationMs,
            }),
          )
        }
      }, [doAction, pointOf])

      const device = (state && state.device) || {}
      const bridge = (state && state.bridge) || {}
      const online = Boolean(device.connected)
      const size = device.size ? device.size.width + '×' + device.size.height : '—'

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
            bridge.configured ? '测试桥已接入' : '测试桥未接入'),
        ),
        stateError
          ? h('div', { style: { color: C.error, fontSize: 11 } }, '状态读取失败：' + stateError)
          : null,
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
          row('设备', device.serial || '未连接'),
          row('型号', device.model || '—'),
          row('屏幕', size),
        ),
        h(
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
          online
            ? h('img', {
                ref: imgRef,
                src: '/orbit/screenshot?t=' + shotKey,
                alt: 'device screen',
                draggable: false,
                onPointerDown,
                onPointerUp,
                onError: () => setShotError('截屏失败'),
                onLoad: () => setShotError(''),
                style: {
                  display: 'block',
                  width: '100%',
                  height: 'auto',
                  cursor: 'crosshair',
                  touchAction: 'none',
                  userSelect: 'none',
                },
              })
            : h('div', { style: { color: C.faint, fontSize: 11, padding: 20 } }, '设备未连接'),
          shotError
            ? h('div', { style: { position: 'absolute', left: 8, bottom: 6, color: C.error, fontSize: 10 } }, shotError)
            : null,
        ),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
          smallButton('刷新', () => doAction('刷新状态', refreshState)),
          smallButton('截图', () => { setShotKey(Date.now()) }),
          smallButton('测试模式', () =>
            doAction('测试模式', () => postJson('/orbit/bridge', { tool: 'test_mode.enable' })), {
            disabled: !bridge.configured,
            title: bridge.configured ? '开启 UXR 测试模式' : '需先在目标 app 接入 UXR Test Bridge',
          }),
          smallButton('复位视角', () =>
            doAction('复位视角', () => postJson('/orbit/bridge', { tool: 'viewer.reset' })), {
            disabled: !bridge.configured,
          }),
          smallButton('SDK 状态', () =>
            doAction('SDK 状态', () => postJson('/orbit/bridge', { tool: 'sdk.state' })), {
            disabled: !bridge.configured,
          }),
        ),
        log ? h('div', { style: { color: C.faint, fontSize: 10, fontFamily: C.mono, wordBreak: 'break-all' } }, log) : null,
        h('div', { style: { color: C.faint, fontSize: 10, lineHeight: '16px', borderTop: '1px solid ' + C.hairline, paddingTop: 6 } },
          '点击画面 = tap，拖动画面 = swipe。空间射线与相机父级控制需要目标 app 接入 UXR Test Bridge（ORBIT_BRIDGE_PORT）。'),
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
