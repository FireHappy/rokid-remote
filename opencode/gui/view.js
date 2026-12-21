// opencode-rokid-remote — 侧栏 dock 的声明式 UI 节点（纯函数，便于单测）
//
// 结构参考 OpenCode Desktop 上已验证可交互的 ui.embed 插件（hermes-panel）：
//   window.right 槽位 → 带边框圆角的右侧 dock → ui.box → ui.embed（key 必填）
//   window.overlay 槽位 → 右侧竖排 Rokid 标签按钮（开/关 dock）
// 使用语义色 token，跟随 OpenCode 当前明暗主题。

'use strict'

const ui = require('@opencode/ui')

const RAIL = 28
const TAB_H = 120
const INSET = 8

function rail({ open, pinRight, onToggle }) {
  return ui.col(
    {
      key: 'rokid-rail',
      w: RAIL,
      align: 'center',
      justify: 'center',
      gap: 4,
      pin: { right: typeof pinRight === 'number' ? pinRight : INSET, top: 44 },
    },
    [
      ui.box(
        {
          key: 'rokid-rail-tab',
          w: RAIL,
          h: TAB_H,
          center: true,
          radius: 8,
          corners: [8, 0, 0, 8],
          fill: open ? 'surface-2' : 'surface-1',
          hover: 'surface-hover',
          press: 'surface-press',
          border: 'border-base',
          borderWidth: 1,
          shadow: 'raised',
          cursor: 'pointer',
          focusable: true,
          role: 'button',
          label: open ? '收起 Rokid Remote' : '打开 Rokid Remote',
          help: 'Rokid Remote',
          onPress: onToggle,
        },
        [
          ui.text('Rokid', {
            rotate: open ? -90 : 90,
            size: 12,
            weight: 'medium',
            noWrap: true,
            selectable: false,
            color: 'text-base',
          }),
        ],
      ),
    ],
  )
}

function panelContent({ phase, error, url, embedId, onRetry, onBrowser }) {
  if (phase === 'ready' && embedId) {
    return ui.embed({
      key: 'rokid-embed',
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
      ui.text(String(url || 'http://127.0.0.1:45731'), {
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

function dock({ width, content }) {
  const contentW = Math.max(1, width - 2)
  return ui.row(
    {
      key: 'rokid-dock',
      w: width + INSET,
      h: 'full',
      minH: 0,
      align: 'start',
      justify: 'end',
      pb: INSET,
      pr: INSET,
      gap: 0,
    },
    [
      ui.col(
        {
          key: 'rokid-panel',
          w: width,
          h: 'full',
          minW: 0,
          minH: 0,
          shrink: false,
          fill: 'bg-base',
          border: 'border-base',
          borderWidth: 1,
          radius: 10,
          shadow: 'raised',
        },
        [
          ui.row(
            {
              key: 'rokid-panel-inner',
              w: 'full',
              h: 'full',
              minH: 0,
              align: 'stretch',
              gap: 0,
              pad: 1,
            },
            [ui.box({ key: 'rokid-content', w: contentW, h: 'full', minW: 0, minH: 0 }, [content])],
          ),
        ],
      ),
    ],
  )
}

module.exports = { panelContent, rail, dock, RAIL, TAB_H, INSET }
