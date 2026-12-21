// opencode-rokid-remote — OpenCode Desktop GUI 插件（window half）
//
// 会话右侧侧栏 dock（不打开浏览器页签）：
//   - window.right 槽位渲染带边框的右侧 dock，内容为 ui.embed 内嵌本机 Web 面板
//   - window.overlay 槽位渲染右侧竖排 Rokid 标签，点击开/关 dock
//   - 命令 /rokid-remote 打开；「重新加载 Rokid Remote 面板」重建内嵌页
//   - 侧栏「+」菜单保留 transient 的 Rokid Remote 启动入口（选中后打开 dock 并收起自身）
//
// 内嵌交互要点（对齐 OpenCode Desktop 上已验证的 ui.embed 插件做法）：
//   - ui.embed 必须带稳定的 key（"rokid-embed"）；渲染树不使用 view.Memo 包裹
//   - CreateAsync 不传 width/height，viewport 由宿主按实际布局自动同步
//   - 打开 dock / 窗口重新可见后调用 Layout.Focus("rokid-embed")，确保内嵌页拿到输入焦点

'use strict'

const plugin = require('@opencode/plugin')
const { panelContent, rail, dock, INSET } = require('./view.js')

const PANEL_ID = 'main'
const EMBED_KEY = 'rokid-embed'
const RPC_ID = 'rokid-remote'
const FALLBACK_URL = 'http://127.0.0.1:45731'
const NARROW_WIDTH = 560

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
  const Theme = service('Theme')
  const Console = service('Console')
  const changed = ctx.CreateSignal()

  let disposed = false
  let open = false
  let embedId = ''
  let url = ''
  let phase = 'idle' // idle | connecting | ready | error
  let error = ''
  let busy = false
  let queued = ''
  let windowWidth = 1200
  let widthToken = 0
  let attemptSeq = 0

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

  function themedUrl(base) {
    try {
      const target = new URL(base)
      target.searchParams.set('theme', themeName())
      return target.toString()
    } catch {
      return base
    }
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
      const target = themedUrl(baseUrl)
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
      if (!disposed && phase === 'ready') delay(0.35, fire)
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
    }
  }

  function focusEmbed() {
    if (disposed || !open || phase !== 'ready' || !embedId) return
    try {
      if (Layout && typeof Layout.Focus === 'function') Layout.Focus(EMBED_KEY)
    } catch {
      /* ignore */
    }
  }

  function openDock() {
    if (disposed) return
    if (!open) {
      open = true
      fire()
    }
    ensure()
    delay(0.18, focusEmbed)
  }

  function closeDock() {
    if (!open) return
    open = false
    fire()
  }

  function toggleDock() {
    if (open) closeDock()
    else openDock()
  }

  function reloadDock() {
    if (disposed) return
    if (!open) {
      open = true
      fire()
    }
    runAsync(() => connect())
  }

  function panelWidthNow() {
    const maxW = Math.max(320, windowWidth - 360 - INSET)
    return Math.min(NARROW_WIDTH, maxW)
  }

  function openInBrowser() {
    try {
      if (System && typeof System.OpenExternal === 'function') {
        System.OpenExternal(themedUrl(url || FALLBACK_URL))
      }
    } catch {
      /* ignore */
    }
  }

  function closeLauncherPanel() {
    try {
      if (Layout && typeof Layout.ClosePanel === 'function') Layout.ClosePanel(PANEL_ID)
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
  try {
    if (App && App.VisibilityChanged && typeof App.VisibilityChanged.Connect === 'function') {
      App.VisibilityChanged.Connect((visible) => {
        if (!disposed && visible && open) delay(0.12, focusEmbed)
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
    run: () => openDock(),
  })

  ctx.AddCommand({
    id: 'reload',
    title: '重新加载 Rokid Remote 面板',
    description: '重建 Rokid Remote 侧栏内嵌页',
    keywords: 'rokid remote reload 刷新 重载',
    group: 'Rokid Remote',
    order: 71,
    run: () => reloadDock(),
  })

  // 侧栏「+」菜单入口：选中后直接打开右侧 dock 并收起这个临时页签
  ctx.AddPanel({
    id: PANEL_ID,
    title: 'Rokid Remote',
    description: 'scrcpy/MRC 实时投屏 + UXR 测试桥与相机控制',
    icon: 'rokid',
    order: 70,
    width: 420,
    transient: true,
    mobile: { title: 'Rokid', order: 70, kind: 'tab', icon: 'rokid' },
    onFocus: () => {
      openDock()
      closeLauncherPanel()
    },
    render: () => null,
  })

  // 量窗口宽度，算 dock 宽度
  ctx.AddSlot({
    id: 'measure',
    at: 'window.bottom',
    render: (_view, props) => {
      if (props && typeof props.width === 'number' && props.width > 0) {
        const w = props.width
        if (Math.abs(w - windowWidth) >= 0.5) {
          windowWidth = w
          const token = ++widthToken
          delay(0.1, () => {
            if (token === widthToken) fire()
          })
        }
      }
      return null
    },
  })

  // 右侧 dock 面板
  ctx.AddSlot({
    id: 'dock',
    at: 'window.right',
    order: 100,
    render: (view) => {
      if (!open) return null
      const width = panelWidthNow()
      const content = panelContent({
        phase,
        error,
        url,
        embedId,
        onRetry: view.Handler(() => reloadDock()),
        onBrowser: view.Handler(() => openInBrowser()),
      })
      return dock({ width, content })
    },
  })

  // 右侧竖排标签（开/关 dock）
  ctx.AddSlot({
    id: 'rail',
    at: 'window.overlay',
    order: 100,
    render: (view) => {
      const width = panelWidthNow()
      return rail({
        open,
        pinRight: open ? width + INSET : INSET,
        onToggle: view.Handler(() => toggleDock()),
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
