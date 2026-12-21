// opencode-rokid-remote — OpenCode Desktop GUI 插件（window half）
//
// 在会话右侧区域打开「Rokid Remote」面板：通过 RPC 向服务端插件询问本机
// Web 宿主地址，再用 Embeds 内嵌现有 standalone 面板（scrcpy/MRC 投屏、
// 设备管理、交互注入与相机接管、命令中心路由都在宿主进程内）。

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
  const Layout = ctx.GetService('Layout')
  const Server = ctx.GetService('Server')
  const Embeds = ctx.GetService('Embeds')
  const System = ctx.GetService('System')
  let Theme
  try {
    Theme = ctx.GetService('Theme')
  } catch {
    Theme = null
  }
  const changed = ctx.CreateSignal()

  let phase = 'idle' // idle | loading | ready | error
  let embedId = ''
  let url = ''
  let error = ''
  let attemptSeq = 0
  let lastSize = { width: 480, height: 640 }

  function runAsync(fn) {
    if (typeof task !== 'undefined' && task && typeof task.spawn === 'function') {
      return task.spawn(fn)
    }
    return Promise.resolve().then(fn)
  }

  function embedState() {
    if (!embedId) return null
    try {
      return Embeds.State(embedId) || null
    } catch {
      return null
    }
  }

  function closeEmbed() {
    if (!embedId) return
    const id = embedId
    embedId = ''
    try {
      Embeds.Close(id)
    } catch {
      /* 已关闭 */
    }
  }

  function fail(seq, message) {
    if (seq !== undefined && seq !== attemptSeq) return
    closeEmbed()
    error = message
    phase = 'error'
    changed.Fire()
  }

  function connect(width, height) {
    if (phase === 'loading' || phase === 'ready') return
    const seq = (attemptSeq += 1)
    const w = Math.max(320, Math.round(Number(width) || lastSize.width))
    const h = Math.max(320, Math.round(Number(height) || lastSize.height))
    lastSize = { width: w, height: h }
    error = ''
    phase = 'loading'
    changed.Fire()

    runAsync(async () => {
      try {
        if (Embeds && typeof Embeds.Available === 'function' && !Embeds.Available()) {
          return fail(seq, '当前 OpenCode 版本不支持内嵌网页面板，请点击「在浏览器打开」使用独立 Web 版。')
        }
        if (!Server || typeof Server.RpcAsync !== 'function') {
          return fail(seq, '当前 OpenCode 宿主不支持插件 RPC。')
        }
        const res = await Server.RpcAsync(RPC_ID, 'status', {})
        if (seq !== attemptSeq) return
        // Server.RpcAsync 的 json 可能是方法输出本身，也可能带 { output } 包装
        const payload = rpcPayload(res)
        if (!res || !res.ok || !payload || typeof payload.url !== 'string' || !payload.url) {
          const reason = res && res.error ? res.error : `RPC 返回 ${res ? res.status : '空响应'}`
          return fail(
            seq,
            `无法连接 Rokid Remote 服务端插件（${reason}）。请确认服务端插件 opencode-rokid-remote 已加载。`,
          )
        }
        url = payload.url
        const embedUrl = themedUrl(url)
        const id = await Embeds.CreateAsync({
          url: embedUrl,
          title: 'Rokid Remote',
          width: w,
          height: h,
          backgroundColor: 'bg-base',
        })
        if (seq !== attemptSeq) {
          if (id) {
            try {
              Embeds.Close(id)
            } catch {
              /* ignore */
            }
          }
          return
        }
        if (!id) return fail(seq, '内嵌网页面板创建失败。')
        embedId = id
        phase = 'ready'
        error = ''
        changed.Fire()
      } catch (err) {
        fail(seq, errorText(err))
      }
    })
  }

  function retry() {
    closeEmbed()
    phase = 'idle'
    error = ''
    changed.Fire()
  }

  function reloadPanel() {
    Layout.OpenPanel(PANEL_ID)
    if (embedId && typeof Embeds.Reload === 'function') {
      try {
        Embeds.Reload(embedId)
        changed.Fire()
        return
      } catch {
        /* 回退：重建 embed */
      }
    }
    retry()
  }

  function openInBrowser() {
    try {
      System.OpenExternal(url || FALLBACK_URL)
    } catch {
      /* ignore */
    }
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

  // 把 OpenCode 当前明暗主题带给内嵌 Web 面板（独立打开则跟随系统）
  function themedUrl(base) {
    try {
      const target = new URL(base)
      target.searchParams.set('theme', themeName())
      return target.toString()
    } catch {
      return base
    }
  }

  // 面板重新获得焦点时与服务端核对宿主地址：服务端插件重载/换端口后自动重建内嵌页
  function syncUrl() {
    if (!url || phase === 'loading') return
    runAsync(async () => {
      try {
        if (!Server || typeof Server.RpcAsync !== 'function') return
        const res = await Server.RpcAsync(RPC_ID, 'status', {})
        if (!res || !res.ok) return
        const payload = rpcPayload(res)
        if (!payload || typeof payload.url !== 'string' || !payload.url) return
        if (payload.url !== url && phase === 'ready') retry()
      } catch {
        /* 保留当前面板，下一次聚焦再试 */
      }
    })
  }

  if (Embeds && Embeds.Changed && typeof Embeds.Changed.Connect === 'function') {
    Embeds.Changed.Connect((id) => {
      if (id === embedId) changed.Fire()
    })
  }
  if (Theme && Theme.Changed && typeof Theme.Changed.Connect === 'function') {
    Theme.Changed.Connect(() => {
      if (embedId && phase === 'ready') retry()
    })
  }
  if (ctx.Disposing && typeof ctx.Disposing.Connect === 'function') {
    ctx.Disposing.Connect(() => {
      closeEmbed()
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
    run: () => {
      Layout.OpenPanel(PANEL_ID)
    },
  })

  ctx.AddCommand({
    id: 'reload',
    title: '重新加载 Rokid Remote 面板',
    description: '刷新内嵌的 Rokid Remote Web 面板',
    keywords: 'rokid remote reload 刷新 重载',
    group: 'Rokid Remote',
    order: 71,
    requiresSession: true,
    run: () => {
      reloadPanel()
    },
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
      if (phase === 'idle') changed.Fire()
      else syncUrl()
    },
    onClose: () => {
      attemptSeq += 1
      closeEmbed()
      phase = 'idle'
      error = ''
    },
    render: (view, props) => {
      const width = (props && props.width) || lastSize.width
      const height = (props && props.height) || lastSize.height
      if (phase === 'idle') connect(width, height)

      const state = embedState()
      const stateStatus = state && state.status ? state.status : ''
      const showEmbedError = phase === 'ready' && (stateStatus === 'error' || stateStatus === 'unavailable')
      const effectiveError = showEmbedError
        ? (state && state.error) || `内嵌页面状态异常（${stateStatus}）`
        : error

      const version = [
        changed.Version(),
        phase,
        embedId,
        url,
        effectiveError,
        Math.round(Number(width) || 0),
        Math.round(Number(height) || 0),
        stateStatus,
      ].join('|')

      return view.Memo(`rokid-remote:panel`, version, () => {
        if (phase === 'ready' && embedId && !showEmbedError) {
          return ui.col({ w: 'full', h: 'full', grow: 1, fill: 'bg-base' }, [
            ui.embed({ embed: embedId, w: 'full', h: 'full', grow: 1, label: 'Rokid Remote' }),
          ])
        }

        if (phase === 'error' || showEmbedError) {
          return ui.col({ w: 'full', h: 'full', grow: 1, center: true, gap: 10, px: 20, fill: 'bg-base' }, [
            ui.icon('circle-exclamation', { size: 20, color: 'status-danger' }),
            ui.text('Rokid Remote 面板不可用', { size: 13, weight: 'semibold', color: 'text-strong' }),
            ui.text(effectiveError, { size: 12, color: 'text-weak', wrap: true }),
            ui.row({ gap: 8, align: 'center' }, [
              ui.button({
                text: '重试',
                size: 'small',
                onPress: view.Handler(() => retry()),
              }),
              ui.button({
                text: '在浏览器打开',
                size: 'small',
                onPress: view.Handler(() => openInBrowser()),
              }),
            ]),
            ui.text(url || FALLBACK_URL, { size: 11, color: 'text-weaker', mono: true, wrap: true }),
          ])
        }

        return ui.col({ w: 'full', h: 'full', grow: 1, center: true, gap: 10, px: 20, fill: 'bg-base' }, [
          ui.loader({}),
          ui.text('正在连接 Rokid Remote 本地服务…', { size: 12, color: 'text-weak', wrap: true }),
        ])
      })
    },
  })
})
