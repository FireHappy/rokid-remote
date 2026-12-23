// opencode-rokid-remote — OpenCode Desktop GUI 插件（window half）
//
// 会话右侧「Rokid Remote」侧栏面板（AddPanel）：
//   - RPC rokid-remote.status 取本机 Web 宿主地址（服务端插件启动的 /remote/* 服务）
//   - Embeds.CreateAsync 创建内嵌 web surface，面板内渲染 ui.embed（不另开浏览器页签）
//   - 交互要点对齐已验证可用的 ui.embed 写法：embed 带稳定 key、不包 view.Memo、
//     CreateAsync 不传固定宽高（viewport 由宿主按布局同步）、面板激活/打开后 Layout.Focus
//   - 命令 /rokid-remote 打开侧栏面板；「重新加载 Rokid Remote 面板」重建内嵌页

'use strict'

const plugin = require('@opencode/plugin')
const { panelContent, EMBED_KEY, FALLBACK_URL } = require('./view.js')

const PANEL_ID = 'main'
const RPC_ID = 'rokid-remote'

function errorText(error) {
  return String((error && error.message) || error || '未知错误')
}

module.exports = plugin.defineWindow((ctx) => {
  function service(name) {
    try {
      return ctx.GetService(name)
    } catch {
      return null
    }
  }

  const App = service('App')
  const Embeds = service('Embeds')
  const Layout = service('Layout')
  const Server = service('Server')
  const System = service('System')
  const Tabs = service('Tabs')
  const Theme = service('Theme')
  const changed = ctx.CreateSignal()

  let disposed = false
  let embedId = ''
  let url = ''
  let phase = 'idle' // idle | connecting | ready | error
  let error = ''
  let busy = false
  let queued = ''
  let attemptSeq = 0
  let panelActive = false
  let wasActive = false
  // 当前面板所属的 OpenCode 会话：内嵌页靠 ?session= 生成客户端 sessionKey，
  // 否则所有会话共用一个 embed webview 的 sessionStorage，配置会串。（DEV-036）
  let sessionId = ''
  let embedSessionId = ''

  function fire() {
    if (!disposed) changed.Fire()
  }

  function runAsync(fn) {
    if (typeof task !== 'undefined' && task && typeof task.spawn === 'function') return task.spawn(fn)
    return Promise.resolve().then(fn)
  }

  function delay(seconds, fn) {
    if (typeof task !== 'undefined' && task && typeof task.delay === 'function') return task.delay(seconds, fn)
    return setTimeout(fn, seconds * 1000)
  }

  function rpcPayload(res) {
    if (res && res.json && res.json.output && typeof res.json.output === 'object') return res.json.output
    return res && res.json
  }

  function themeName() {
    try {
      return Theme && typeof Theme.IsDark === 'function' && Theme.IsDark() ? 'dark' : 'light'
    } catch {
      return 'light'
    }
  }

  function themedUrl(base, session) {
    try {
      const target = new URL(base)
      target.searchParams.set('theme', themeName())
      const sid = session === undefined ? sessionId : session
      if (sid) target.searchParams.set('session', sid)
      else target.searchParams.delete('session')
      return target.toString()
    } catch {
      return base
    }
  }

  function activeTabSessionId() {
    try {
      if (Tabs && typeof Tabs.List === 'function') {
        const tabs = Tabs.List() || []
        const active = tabs.find((tab) => tab && tab.active && tab.sessionId)
        if (active) return String(active.sessionId)
      }
    } catch {
      /* ignore */
    }
    return ''
  }

  function embedStatus() {
    if (!embedId) return 'closed'
    try {
      const st = Embeds.State(embedId)
      return st && st.status ? st.status : 'closed'
    } catch {
      return 'closed'
    }
  }

  function aliveStatus(status) {
    return status === 'loading' || status === 'ready'
  }

  function dropEmbed() {
    if (!embedId) return
    const id = embedId
    embedId = ''
    try {
      Embeds.Close(id)
    } catch {
      /* ignore */
    }
  }

  async function fetchBaseUrl() {
    if (!Server || typeof Server.RpcAsync !== 'function') {
      throw new Error('当前 OpenCode 宿主不支持插件 RPC。')
    }
    const res = await Server.RpcAsync(RPC_ID, 'status', {})
    const payload = rpcPayload(res)
    if (!res || !res.ok || !payload || typeof payload.url !== 'string' || !payload.url) {
      const reason = res && res.error ? res.error : `RPC 返回 ${res ? res.status : '空响应'}`
      throw new Error(`无法连接 Rokid Remote 服务端插件（${reason}）。请确认服务端插件 opencode-rokid-remote 已加载。`)
    }
    return payload.url
  }

  async function connect() {
    if (disposed) return
    if (busy) {
      queued = 'reconnect'
      return
    }
    busy = true
    const seq = (attemptSeq += 1)
    if (!embedId) {
      phase = 'connecting'
      error = ''
      fire()
    }
    try {
      if (Embeds && typeof Embeds.Available === 'function' && !Embeds.Available()) {
        phase = 'error'
        error = '当前 OpenCode 版本不支持内嵌网页面板，请点击「在浏览器打开」使用独立 Web 版。'
        return
      }
      const baseUrl = await fetchBaseUrl()
      if (disposed || seq !== attemptSeq) return
      const wantedSession = sessionId
      const target = themedUrl(baseUrl, wantedSession)
      const newId = await Embeds.CreateAsync({
        url: target,
        title: 'Rokid Remote',
        backgroundColor: 'bg-base',
      })
      if (disposed || seq !== attemptSeq) {
        if (newId) {
          try {
            Embeds.Close(newId)
          } catch {
            /* ignore */
          }
        }
        return
      }
      if (!newId) {
        phase = 'error'
        error = '内嵌网页面板创建失败。'
        return
      }
      const oldId = embedId
      embedId = newId
      embedSessionId = wantedSession
      url = baseUrl
      phase = 'ready'
      error = ''
      if (oldId && oldId !== newId) {
        try {
          Embeds.Close(oldId)
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      if (!disposed && seq === attemptSeq) {
        phase = 'error'
        error = errorText(err)
      }
    } finally {
      busy = false
      fire()
      if (!disposed && phase === 'ready' && panelActive) delay(0.2, focusEmbed)
      if (queued && !disposed) {
        const next = queued
        queued = ''
        runAsync(() => connect(next))
      }
    }
  }

  function ensure() {
    if (disposed || busy) return
    if (phase === 'idle' || phase === 'error') {
      runAsync(() => connect())
      return
    }
    if (phase === 'ready' && embedId && !aliveStatus(embedStatus())) {
      runAsync(() => connect())
      return
    }
    if (phase === 'ready' && embedId && embedSessionId !== sessionId) {
      runAsync(() => connect())
      return
    }
    if (phase === 'ready' && panelActive) delay(0.12, focusEmbed)
  }

  function focusEmbed() {
    if (disposed || !panelActive || phase !== 'ready' || !embedId) return
    try {
      if (Layout && typeof Layout.Focus === 'function') Layout.Focus(EMBED_KEY)
    } catch {
      /* ignore */
    }
  }

  function reloadPanel() {
    if (disposed) return
    if (Layout && typeof Layout.OpenPanel === 'function') Layout.OpenPanel(PANEL_ID)
    runAsync(() => connect())
  }

  function openPanel() {
    if (Layout && typeof Layout.OpenPanel === 'function') Layout.OpenPanel(PANEL_ID)
    ensure()
    delay(0.18, focusEmbed)
  }

  function openInBrowser() {
    try {
      if (System && typeof System.OpenExternal === 'function') {
        System.OpenExternal(themedUrl(url || FALLBACK_URL, sessionId))
      }
    } catch {
      /* ignore */
    }
  }

  if (Embeds && Embeds.Changed && typeof Embeds.Changed.Connect === 'function') {
    Embeds.Changed.Connect((id) => {
      if (id === embedId) fire()
    })
  }
  if (Theme && Theme.Changed && typeof Theme.Changed.Connect === 'function') {
    Theme.Changed.Connect(() => {
      if (embedId) runAsync(() => connect())
    })
  }
  if (Tabs && Tabs.Changed && typeof Tabs.Changed.Connect === 'function') {
    Tabs.Changed.Connect(() => {
      if (disposed || !panelActive) return
      const next = activeTabSessionId()
      if (!next || next === sessionId) return
      sessionId = next
      if (embedId) runAsync(() => connect())
    })
  }
  try {
    if (App && App.VisibilityChanged && typeof App.VisibilityChanged.Connect === 'function') {
      App.VisibilityChanged.Connect((visible) => {
        if (!disposed && visible && panelActive) delay(0.12, focusEmbed)
      })
    }
  } catch {
    /* ignore */
  }

  ctx.AddCommand({
    id: 'open',
    title: '打开 Rokid Remote 面板',
    description: 'scrcpy/MRC 实时投屏 + UXR 测试桥与相机控制',
    keywords: 'rokid remote uxr scrcpy mrc 投屏 相机 设备',
    group: 'Rokid Remote',
    order: 70,
    slash: { name: 'rokid-remote' },
    requiresSession: true,
    run: () => openPanel(),
  })

  ctx.AddCommand({
    id: 'reload',
    title: '重新加载 Rokid Remote 面板',
    description: '重建会话侧栏里的 Rokid Remote 内嵌页',
    keywords: 'rokid remote reload 刷新 重载',
    group: 'Rokid Remote',
    order: 71,
    requiresSession: true,
    run: () => reloadPanel(),
  })

  ctx.AddPanel({
    id: PANEL_ID,
    title: 'Rokid Remote',
    description: 'scrcpy/MRC 实时投屏 + UXR 测试桥与相机控制',
    icon: 'rokid',
    order: 70,
    width: 560,
    mobile: { title: 'Rokid', order: 70, kind: 'tab', icon: 'rokid' },
    onFocus: () => {
      panelActive = true
      if (phase === 'idle' || phase === 'error') ensure()
      else if (phase === 'ready') delay(0.18, focusEmbed)
      changed.Fire()
    },
    onClose: () => {
      panelActive = false
      wasActive = false
      attemptSeq += 1
      dropEmbed()
      phase = 'idle'
      error = ''
    },
    render: (view, props) => {
      const active = !props || props.active !== false
      panelActive = active
      const sid = (props && typeof props.sessionId === 'string' && props.sessionId) || activeTabSessionId()
      if (active && sid && sid !== sessionId) {
        sessionId = sid
      }
      if (active && !wasActive) {
        wasActive = true
        delay(0.18, focusEmbed)
      } else if (!active) {
        wasActive = false
      }
      if (
        phase === 'idle' ||
        (phase === 'ready' && embedId && (!aliveStatus(embedStatus()) || embedSessionId !== sessionId))
      ) {
        ensure()
      }
      return panelContent({
        phase,
        error,
        url,
        embedId,
        onRetry: view.Handler(() => reloadPanel()),
        onBrowser: view.Handler(() => openInBrowser()),
      })
    },
  })

  if (ctx.Disposing && typeof ctx.Disposing.Connect === 'function') {
    ctx.Disposing.Connect(() => {
      disposed = true
      dropEmbed()
    })
  }
})
