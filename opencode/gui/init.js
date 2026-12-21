// opencode-rokid-remote — OpenCode Desktop GUI 插件（window half）
//
// 在会话右侧区域打开「Rokid Remote」面板：
//   - RPC rokid-remote.status 取本机 Web 宿主地址（服务端插件启动的 /remote/* 服务）
//   - 用 OpenCode 的 Browser 服务（会话侧栏浏览器页签）打开面板页面
//     （不再用 ui.embed：OpenCode Desktop 的内嵌 webview 在当前版本收不到鼠标点击，
//       Browser 页签走同引擎但输入转发正常，投屏/下拉/点击注入均可交互）
//   - 命令 /rokid-remote 打开；主题跟随 OpenCode 当前明暗主题（?theme=dark|light）

'use strict'

const plugin = require('@opencode/plugin')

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

  const Server = service('Server')
  const Browser = service('Browser')
  const System = service('System')
  const Toast = service('Toast')
  const Theme = service('Theme')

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

  async function openRemote() {
    try {
      const url = await fetchBaseUrl()
      baseUrl = url
      const target = themedUrl(url)
      if (Browser && typeof Browser.OpenAsync === 'function') {
        const tab = await Browser.OpenAsync({ url: target })
        if (tab) {
          lastTab = tab
          return
        }
      }
      if (System && typeof System.OpenExternal === 'function') {
        System.OpenExternal(target)
        return
      }
      throw new Error('当前 OpenCode 版本不支持浏览器页签，且无法调用系统浏览器。')
    } catch (error) {
      notifyError(errorText(error))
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
    await openRemote()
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
    run: () => openRemote(),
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
})
