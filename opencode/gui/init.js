// opencode-rokid-remote — OpenCode Desktop GUI 插件（window half）
//
// 在会话右侧区域打开「Rokid Remote」面板：
//   - RPC rokid-remote.status 取本机 Web 宿主地址（服务端插件启动的 /remote/* 服务）
//   - 用 OpenCode 的 Browser 服务（会话侧栏浏览器页签）打开面板页面
//     （不再用 ui.embed：OpenCode Desktop 的内嵌 webview 在当前版本收不到鼠标点击，
//       Browser 页签走同引擎但输入转发正常，投屏/下拉/点击注入均可交互）
//   - 保留侧栏「Rokid Remote」面板入口（transient）：选中后自动打开 Browser 页签并收起自身；
//     打开失败时在面板内显示错误与重试/系统浏览器按钮
//   - 命令 /rokid-remote 直接打开；主题跟随 OpenCode 当前明暗主题（?theme=dark|light）

'use strict'

const plugin = require('@opencode/plugin')
const ui = require('@opencode/ui')

const PANEL_ID = 'main'
const RPC_ID = 'rokid-remote'
const FALLBACK_URL = 'http://127.0.0.1:45731'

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

  const Layout = service('Layout')
  const Server = service('Server')
  const Browser = service('Browser')
  const System = service('System')
  const Toast = service('Toast')
  const Theme = service('Theme')

  const changed = ctx.CreateSignal()
  const panelState = { phase: 'idle', error: '', url: '' }
  let lastTab = null
  let baseUrl = ''

  function runAsync(fn) {
    if (typeof task !== 'undefined' && task && typeof task.spawn === 'function') {
      return task.spawn(fn)
    }
    return Promise.resolve().then(fn)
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

  // 把 OpenCode 当前明暗主题带给 Web 面板（独立打开则跟随系统）
  function themedUrl(base) {
    try {
      const target = new URL(base)
      target.searchParams.set('theme', themeName())
      return target.toString()
    } catch {
      return base
    }
  }

  function notifyError(message) {
    try {
      if (Toast && typeof Toast.Error === 'function') {
        Toast.Error('Rokid Remote', message)
        return
      }
      if (Toast && typeof Toast.Show === 'function') {
        Toast.Show({ title: 'Rokid Remote', message, variant: 'error' })
      }
    } catch {
      /* Toast 不可用时不阻塞 */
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

  function isTabOpen(tab) {
    try {
      if (!tab) return false
      return typeof tab.IsOpen === 'function' ? Boolean(tab.IsOpen()) : true
    } catch {
      return false
    }
  }

  function closeLauncherPanel() {
    try {
      if (Layout && typeof Layout.ClosePanel === 'function') Layout.ClosePanel(PANEL_ID)
    } catch {
      /* 忽略 */
    }
  }

  async function openRemote(fromPanel = false) {
    if (fromPanel) {
      panelState.phase = 'opening'
      panelState.error = ''
      changed.Fire()
    }
    try {
      const url = await fetchBaseUrl()
      baseUrl = url
      panelState.url = url
      const target = themedUrl(url)
      if (Browser && typeof Browser.OpenAsync === 'function') {
        const tab = await Browser.OpenAsync({ url: target })
        if (tab) {
          lastTab = tab
          if (fromPanel) {
            panelState.phase = 'opened'
            closeLauncherPanel()
          }
          return tab
        }
      }
      if (System && typeof System.OpenExternal === 'function') {
        System.OpenExternal(target)
        if (fromPanel) {
          panelState.phase = 'opened'
          closeLauncherPanel()
        }
        return null
      }
      throw new Error('当前 OpenCode 版本不支持浏览器页签，且无法调用系统浏览器。')
    } catch (error) {
      const message = errorText(error)
      if (fromPanel) {
        panelState.phase = 'error'
        panelState.error = message
        changed.Fire()
      } else {
        notifyError(message)
      }
      return null
    }
  }

  async function reloadRemote() {
    if (isTabOpen(lastTab)) {
      try {
        if (baseUrl) {
          const target = themedUrl(baseUrl)
          if (typeof lastTab.Navigate === 'function') {
            lastTab.Navigate(target)
            return
          }
        }
        if (typeof lastTab.Reload === 'function') {
          lastTab.Reload()
          return
        }
      } catch {
        /* 回退重新打开 */
      }
    }
    await openRemote(false)
  }

  function openInSystemBrowser() {
    try {
      if (System && typeof System.OpenExternal === 'function') {
        System.OpenExternal(themedUrl(panelState.url || FALLBACK_URL))
      }
    } catch {
      /* 忽略 */
    }
  }

  if (Theme && Theme.Changed && typeof Theme.Changed.Connect === 'function') {
    Theme.Changed.Connect(() => {
      if (!baseUrl || !isTabOpen(lastTab)) return
      try {
        if (typeof lastTab.Navigate === 'function') lastTab.Navigate(themedUrl(baseUrl))
      } catch {
        /* 忽略 */
      }
    })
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
    run: () => openRemote(false),
  })

  ctx.AddCommand({
    id: 'reload',
    title: '重新加载 Rokid Remote 面板',
    description: '刷新 Rokid Remote 浏览器页签',
    keywords: 'rokid remote reload 刷新 重载',
    group: 'Rokid Remote',
    order: 71,
    requiresSession: true,
    run: () => reloadRemote(),
  })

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
      if (panelState.phase === 'opening') return
      runAsync(() => openRemote(true))
    },
    render: (view) => {
      const version = [changed.Version(), panelState.phase, panelState.error, panelState.url].join('|')
      return view.Memo('rokid-remote:launcher', version, () => {
        if (panelState.phase === 'error') {
          return ui.col({ w: 'full', h: 'full', grow: 1, center: true, gap: 10, px: 20, fill: 'bg-base' }, [
            ui.icon('circle-exclamation', { size: 20, color: 'status-danger' }),
            ui.text('Rokid Remote 面板打开失败', { size: 13, weight: 'semibold', color: 'text-strong' }),
            ui.text(panelState.error, { size: 12, color: 'text-weak', wrap: true }),
            ui.row({ gap: 8, align: 'center' }, [
              ui.button({
                text: '重试',
                size: 'small',
                onPress: view.Handler(() => runAsync(() => openRemote(true))),
              }),
              ui.button({
                text: '在浏览器打开',
                size: 'small',
                onPress: view.Handler(() => openInSystemBrowser()),
              }),
            ]),
            ui.text(panelState.url || FALLBACK_URL, { size: 11, color: 'text-weaker', mono: true, wrap: true }),
          ])
        }
        return ui.col({ w: 'full', h: 'full', grow: 1, center: true, gap: 10, px: 20, fill: 'bg-base' }, [
          ui.loader({}),
          ui.text('正在打开 Rokid Remote 面板…', { size: 12, color: 'text-weak', wrap: true }),
        ])
      })
    },
  })
})
