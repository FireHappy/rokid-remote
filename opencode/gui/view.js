// opencode-rokid-remote — 会话侧栏面板的声明式 UI 节点（纯函数，便于单测）
//
// ui.embed 使用已验证可交互的写法：稳定 key、不传固定宽高（由宿主按布局同步 viewport）、
// 不包 view.Memo，外层不给 pointer 拦截；语义色 token 跟随 OpenCode 明暗主题。

'use strict'

const ui = require('@opencode/ui')

const EMBED_KEY = 'rokid-embed'
const FALLBACK_URL = 'http://127.0.0.1:45731'

function panelContent({ phase, error, url, embedId, onRetry, onBrowser }) {
  if (phase === 'ready' && embedId) {
    return ui.embed({
      key: EMBED_KEY,
      embed: embedId,
      w: 'full',
      h: 'full',
      grow: 1,
      minW: 0,
      minH: 0,
      radius: 9,
      label: 'Rokid Remote',
    })
  }
  if (phase === 'error') {
    return ui.col({ key: 'rokid-error', w: 'full', h: 'full', grow: 1, center: true, pad: 16, gap: 8, fill: 'bg-base' }, [
      ui.icon('circle-exclamation', { size: 20, color: 'status-danger' }),
      ui.text('Rokid Remote 面板不可用', {
        key: 'rokid-error-title',
        size: 13,
        weight: 'semibold',
        color: 'text-strong',
        textAlign: 'center',
        w: 'full',
        wrap: true,
      }),
      ui.text(String(error || '未知错误'), {
        key: 'rokid-error-detail',
        size: 11,
        color: 'text-weak',
        textAlign: 'center',
        w: 'full',
        wrap: true,
      }),
      ui.row({ key: 'rokid-error-actions', w: 'full', justify: 'center', gap: 8, align: 'center' }, [
        ui.button({ key: 'rokid-retry', text: '重试', size: 'small', onPress: onRetry }),
        ui.button({ key: 'rokid-browser', text: '在浏览器打开', size: 'small', onPress: onBrowser }),
      ]),
      ui.text(String(url || FALLBACK_URL), {
        key: 'rokid-error-url',
        size: 10,
        color: 'text-weaker',
        mono: true,
        textAlign: 'center',
        w: 'full',
        wrap: true,
      }),
    ])
  }
  return ui.col({ key: 'rokid-loading', w: 'full', h: 'full', grow: 1, center: true, pad: 16, gap: 8, fill: 'bg-base' }, [
    ui.loader({ key: 'rokid-loader' }),
    ui.text('正在连接 Rokid Remote 本地服务…', {
      key: 'rokid-loading-text',
      size: 12,
      color: 'text-weak',
      textAlign: 'center',
      w: 'full',
      wrap: true,
    }),
  ])
}

module.exports = { panelContent, EMBED_KEY, FALLBACK_URL }
