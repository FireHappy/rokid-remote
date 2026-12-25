// Rokid Remote —— 客户端页签级设备选择持久化测试（vm 加载 ModuleLoader chunk）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(path.resolve(here, '..', 'lib', 'client.js'), 'utf8')

function loadClient({ search = '', fetchImpl = null, rootFontSize = null } = {}) {
  const store = new Map()
  const sessionStorage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    },
  }
  const localStore = new Map()
  const localStorage = {
    getItem(key) {
      return localStore.has(key) ? localStore.get(key) : null
    },
    setItem(key, value) {
      localStore.set(key, String(value))
    },
    removeItem(key) {
      localStore.delete(key)
    },
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props || {}), children } }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  }
  let spec = null
  const context = {
    window: {
      __ModuleLoader__: {
        load(loaded) {
          spec = loaded
        },
      },
      ...(rootFontSize === null
        ? {}
        : { getComputedStyle: () => ({ fontSize: `${rootFontSize}px` }) }),
    },
    document: rootFontSize === null ? {} : { documentElement: {} },
    location: { search, protocol: 'http:', host: '127.0.0.1:45731' },
    sessionStorage,
    localStorage,
    URLSearchParams,
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, text: async () => '{}' })),
    console,
    setTimeout,
    clearTimeout,
  }
  context.globalThis = context
  vm.createContext(context)
  vm.runInNewContext(clientSource, context, { filename: 'lib/client.js' })
  assert.ok(spec, 'client chunk 应调用 __ModuleLoader__.load')
  const exports = spec.factory((name) => {
    if (name === 'react') return React
    return {}
  })
  return { exports, store, localStore }
}

test('客户端多页签设备选择：按 sessionId/panelKey 作用域隔离存储，不互相覆盖', () => {
  const { exports, store } = loadClient({ search: '' })
  const panelA = exports.readPanelKey({ sessionId: 'sess-A' })
  const panelB = exports.readPanelKey({ scope: { sessionId: 'sess-B' } })
  assert.equal(panelA, 'sess-A')
  assert.equal(panelB, 'sess-B')
  assert.equal(exports.serialStorageKey('sess-A'), 'rokid-remote:serial:sess-A')
  assert.equal(exports.serialStorageKey(''), 'rokid-remote:serial')

  exports.savePageSerial('192.168.3.102:5555', panelA)
  exports.savePageSerial('192.168.3.216:5555', panelB)
  assert.equal(exports.readPageSerial(panelA), '192.168.3.102:5555')
  assert.equal(exports.readPageSerial(panelB), '192.168.3.216:5555')
  assert.equal(store.get('rokid-remote:serial'), undefined, '有作用域页签不写共享 legacy key')

  // 无作用域（普通浏览器页签）沿用 sessionStorage（浏览器按 tab 隔离）
  exports.savePageSerial('sn-device', '')
  assert.equal(exports.readPageSerial(''), 'sn-device')
  assert.equal(exports.readPageSerial('sess-A'), '192.168.3.102:5555', 'legacy key 不影响有作用域页签')
})

test('客户端多页签设备选择：URL ?panel= 优先，?serial= 显式固定设备', () => {
  const panel = loadClient({ search: '?panel=tab-X' })
  assert.equal(panel.exports.readPanelKey({ sessionId: 'ignored' }), 'tab-X')
  panel.exports.savePageSerial('dev-A', panel.exports.readPanelKey({}))
  assert.equal(panel.store.get('rokid-remote:serial:tab-X'), 'dev-A')

  const pinned = loadClient({ search: '?panel=tab-Y&serial=192.168.3.216:5555' })
  assert.equal(pinned.exports.readPanelKey({}), 'tab-Y')
  pinned.exports.savePageSerial('other', 'tab-Y')
  assert.equal(pinned.exports.readPageSerial('tab-Y'), '192.168.3.216:5555', 'URL serial 优先于持久化选择')

  // 通用 ?session= 不得覆盖宿主注入的面板 sessionId；仅在 props 缺失时兜底
  const sessionUrl = loadClient({ search: '?session=global-session' })
  assert.equal(sessionUrl.exports.readPanelKey({ sessionId: 'panel-A' }), 'panel-A')
  assert.equal(sessionUrl.exports.readPanelKey({}), 'global-session')
})

test('客户端会话配置：请求带 x-rokid-session，无面板作用域时生成稳定 tab 会话 key', async () => {
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, init })
    return { ok: true, status: 200, text: async () => '{"ok":true}' }
  }
  const { exports, store } = loadClient({ search: '', fetchImpl })
  assert.equal(exports.readSessionKey('sess-A'), 'sess-A')
  const tabKey = exports.readSessionKey('')
  assert.ok(tabKey && tabKey.startsWith('tab-'))
  assert.equal(exports.readSessionKey(''), tabKey, '同一页签 session key 稳定')
  assert.equal(store.get('rokid-remote:session'), tabKey)

  await exports.requestJson('/remote/state', undefined, 'sess-A')
  assert.equal(requests[0].init.credentials, 'same-origin')
  assert.equal(requests[0].init.headers['x-rokid-session'], 'sess-A')

  await exports.requestJson('/remote/display', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, 'sess B')
  assert.equal(requests[1].init.headers['content-type'], 'application/json', '保留原有 headers')
  assert.equal(requests[1].init.headers['x-rokid-session'], 'sess%20B', '特殊字符编码进 header')
})

test('客户端「显示」来源：MRC 设备默认 mrc:gray，显式选择按设备 serial 记忆', () => {
  const { exports, localStore } = loadClient({ search: '?panel=tab-src' })
  // 没有显式选择：MRC 设备默认 mrc:gray，普通设备默认 scrcpy
  assert.equal(exports.defaultSourceFor(true), 'mrc:gray')
  assert.equal(exports.defaultSourceFor(false), 'scrcpy')
  assert.equal(exports.resolveSourceForDevice('', true), 'mrc:gray')
  assert.equal(exports.resolveSourceForDevice('', false), 'scrcpy')
  // 显式选过的 MRC 策略保留；非 MRC 设备不采纳 mrc 来源
  assert.equal(exports.resolveSourceForDevice('mrc:rgb', true), 'mrc:rgb')
  assert.equal(exports.resolveSourceForDevice('mrc:gray', false), 'scrcpy')
  // 显式 scrcpy display 保留；旧版遗留的裸 scrcpy 视为没选过 → MRC 设备回到默认 MRC
  assert.equal(exports.resolveSourceForDevice('scrcpy:41', true), 'scrcpy:41')
  assert.equal(exports.resolveSourceForDevice('scrcpy', true), 'mrc:gray')

  // 按 session + serial 分开存，互不覆盖
  exports.saveDeviceSource('sess-A', '192.168.3.102:5555', 'mrc:gray')
  exports.saveDeviceSource('sess-A', 'phone-1', 'scrcpy:0')
  assert.deepEqual(Object.assign({}, exports.readDeviceSources('sess-A')), {
    '192.168.3.102:5555': 'mrc:gray',
    'phone-1': 'scrcpy:0',
  })
  assert.deepEqual(Object.assign({}, exports.readDeviceSources('sess-B')), {})
  assert.ok(localStore.has('rokid-remote:sources:sess-A'))
  assert.equal(exports.sourcesStorageKey('sess-A'), 'rokid-remote:sources:sess-A')
})

test('客户端「显示」来源：保存 scrcpy 后立刻解析到 scrcpy，不会被挂载时的旧 MRC 快照改回', () => {
  const { exports, localStore } = loadClient({ search: '?panel=tab-src-stale' })
  const key = 'rokid-remote:source:tab-src-stale'
  // 挂载时这个会话有旧的按设备来源（mrc:gray）
  exports.saveDeviceSource('tab-src-stale', 'dev-1', 'mrc:gray')
  assert.equal(exports.resolveDeviceSource('tab-src-stale', 'dev-1', true, key), 'mrc:gray')
  // 用户点了 SCRCPY · Display 2：changeSource 的第一步就是写 deviceSources + legacy key
  exports.saveDeviceSource('tab-src-stale', 'dev-1', 'scrcpy:2')
  localStore.set(key, 'scrcpy:2')
  assert.equal(exports.resolveDeviceSource('tab-src-stale', 'dev-1', true, key), 'scrcpy:2', '必须现读最新存储')
  // 另一台设备仍按自己的能力取默认（不能串到 dev-1 的 scrcpy）
  assert.equal(exports.resolveDeviceSource('tab-src-stale', 'dev-2', true, key), 'mrc:gray')
  assert.equal(exports.resolveDeviceSource('tab-src-stale', 'dev-2', false, key), 'scrcpy')
  assert.deepEqual(Object.assign({}, exports.readDeviceSources('tab-src-stale')), {
    'dev-1': 'scrcpy:2',
  })
})

test('客户端 MRC Worker：能力探测与 badge 文案', () => {
  const { exports } = loadClient({ search: '?panel=tab-worker' })
  assert.equal(typeof exports.mrcWorkerMain, 'function')
  const full = {
    Worker: function () {},
    OffscreenCanvas: function () {},
    Blob: function () {},
    URL: { createObjectURL: () => 'blob:x' },
    HTMLCanvasElement: { prototype: { transferControlToOffscreen() {} } },
  }
  assert.equal(exports.mrcWorkerSupported(full), true)
  assert.equal(exports.mrcWorkerSupported({ ...full, Worker: undefined }), false)
  assert.equal(exports.mrcWorkerSupported({ ...full, OffscreenCanvas: undefined }), false)
  assert.equal(exports.mrcWorkerSupported({ ...full, Blob: undefined }), false)
  assert.equal(exports.mrcWorkerSupported({ ...full, URL: undefined }), false)
  assert.equal(exports.mrcWorkerSupported({ ...full, HTMLCanvasElement: undefined }), false)

  assert.equal(exports.mrcBadgeText('gray', 1920, 1200, 30), 'HUB · Gray · 1920×1200 · 30fps')
  assert.equal(exports.mrcBadgeText('rgb', 1920, 1200, 60), 'HUB · Rgb · 1920×1200 · 60fps')
  assert.equal(exports.mrcBadgeText('', 1280, 720, 15), 'HUB · 1280×720 · 15fps')

  // worker 源码是自包含函数（可 toString 后放进 Blob 执行）：不引用闭包外的变量
  const src = exports.mrcWorkerMain.toString()
  assert.ok(src.includes('VideoDecoder'))
  assert.ok(src.includes('postMessage'))
  assert.ok(src.includes('onmessage'))
})

test('客户端「显示」来源同步：设备端真相同步后持久化，不会被旧默认来源 effect 改回形成闪烁循环', () => {
  const { exports } = loadClient({ search: '?panel=tab-sync' })
  const session = 'tab-sync'
  const serial = '192.168.3.102:5555'
  const legacy = 'rokid-remote:source:tab-sync'
  // 旧选择是 Gray，设备实际已被别的面板切到 Rgb
  exports.saveDeviceSource(session, serial, 'mrc:gray')
  exports.rememberDeviceSource(session, serial, 'mrc:rgb', legacy)
  assert.equal(exports.resolveDeviceSource(session, serial, true, legacy), 'mrc:rgb', '同步后默认 effect 不再改回旧 Gray')
  assert.equal(exports.readDeviceSources(session)[serial], 'mrc:rgb')
})


test('客户端 DSH 左侧栏入口：注册 sidebar.panellist 图标 + main 全局面板，保留右侧栏 tab 并在 dispose 清理', () => {
  const { exports } = loadClient({ search: '?panel=left-rail' })
  const registrations = []
  const cleanups = []
  const betterTabs = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    inject(_deps, cb) {
      const dispose = cb({
        get: (name) =>
          name === 'betterSidebar'
            ? {
                registerTab(options) {
                  betterTabs.push(options)
                  return () => {
                    const index = betterTabs.indexOf(options)
                    if (index >= 0) betterTabs.splice(index, 1)
                  }
                },
              }
            : undefined,
      })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    slots: {
      inject(_name, cb) {
        const dispose = cb()
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      },
      register(options, component) {
        const registration = { options, component }
        registrations.push(registration)
        return () => {
          const index = registrations.indexOf(registration)
          if (index >= 0) registrations.splice(index, 1)
        }
      },
    },
  }
  exports.apply(ctx)

  const left = registrations.find((item) => item.options.name === 'sidebar.panellist')
  assert.ok(left, '应注册 DSH 左侧栏面板入口 sidebar.panellist')
  assert.equal(left.options.id, 'rokid-remote')
  assert.equal(left.options.label, 'Rokid Remote')
  assert.equal(left.options.order, 20)
  assert.equal(typeof left.component, 'function')
  const iconVNode = left.component({ size: 18, active: true })
  assert.ok(iconVNode && iconVNode.props && iconVNode.props.size === 18, '图标组件接收宿主传入的 size')

  const main = registrations.find((item) => item.options.name === 'main' && item.options.key === 'rokid-remote')
  assert.ok(main, '应注册 main keyed 全局面板（与左侧栏 id 对应）')
  assert.equal(typeof main.component, 'function')
  // 真实 main 是 root scope，不传 sessionId；面板需靠稳定 panelKey 保持会话配置
  const mainVNode = main.component({})
  assert.equal(mainVNode.type, 'div', 'main 面板外层应渲染容器')
  const outerChildren = mainVNode.props.children
  const inner = Array.isArray(outerChildren) ? outerChildren[0] : outerChildren
  const innerChildren = inner && inner.props && inner.props.children
  const panelVNode = Array.isArray(innerChildren) ? innerChildren[0] : innerChildren
  assert.ok(panelVNode && panelVNode.props, 'main 面板内部应渲染 RokidRemotePanel')
  assert.equal(panelVNode.props.panelKey, 'rokid-remote-main', '全局面板应使用稳定 panelKey 而非随机 tab 会话')
  assert.equal(panelVNode.props.sessionId, '')

  // 保留原右侧栏原生 tab / betterSidebar / 标题槽注册
  assert.ok(registrations.some((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'rokid-remote'))
  assert.ok(registrations.some((item) => item.options.name === 'sidebar.right.pane.tab.title' && item.options.key === 'rokid-remote'))
  assert.equal(betterTabs.length, 1, 'better-sidebar 接管时仍应注册右侧页签')
  assert.equal(betterTabs[0].id, 'rokid-remote')

  for (const dispose of cleanups) dispose()
  assert.equal(registrations.length, 0, '插件卸载应清理所有 slot 注册')
})

test('客户端 DSH 会话头 utilities 入口：注册图标按钮，点击打开右侧栏 Rokid Remote 页签并上报可见态', () => {
  // 真实 DSH root font-size=16px（缩放 16/14≈1.14）：按钮 27px、左距 5px、圆角 7px、图标 16px
  const { exports } = loadClient({ search: '?panel=header-entry', rootFontSize: 16 })
  const registrations = []
  const cleanups = []
  const betterTabs = []
  const opened = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    inject(_deps, cb) {
      const dispose = cb({
        get: (name) =>
          name === 'betterSidebar'
            ? {
                registerTab(options) {
                  betterTabs.push(options)
                  return () => {
                    const index = betterTabs.indexOf(options)
                    if (index >= 0) betterTabs.splice(index, 1)
                  }
                },
                openTab(seed, scope) {
                  opened.push({ seed, scope })
                },
              }
            : undefined,
      })
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    slots: {
      inject(_name, cb) {
        const dispose = cb()
        return () => {
          if (typeof dispose === 'function') dispose()
        }
      },
      register(options, component) {
        const registration = { options, component }
        registrations.push(registration)
        return () => {
          const index = registrations.indexOf(registration)
          if (index >= 0) registrations.splice(index, 1)
        }
      },
    },
  }
  exports.apply(ctx)

  const header = registrations.find((item) => item.options.name === 'conversation.session.header.utilities')
  assert.ok(header, '应在会话头 utilities 行注册入口按钮')
  assert.equal(header.options.id, 'rokid-remote-header')
  assert.equal(header.options.priority, 3)
  assert.deepEqual(Object.assign({}, header.options.inject('sess-header')), { sessionId: 'sess-header' })
  assert.equal(typeof header.component, 'function')

  const configured = header.options.inject('sess-header')
  const wrapperVNode = header.component(configured)
  const buttonVNode = wrapperVNode.type(wrapperVNode.props)
  assert.equal(buttonVNode.type, 'button')
  assert.match(buttonVNode.props.title, /Rokid Remote/)
  assert.match(buttonVNode.props['aria-label'], /Rokid Remote/)
  assert.equal(buttonVNode.props['data-rokid-header-button'], 'true')
  assert.equal(buttonVNode.props['aria-pressed'], 'false')
  assert.equal(buttonVNode.props.style.width, 27, '按钮尺寸随宿主 font-size 缩放，与 awf/logcat 一致')
  assert.equal(buttonVNode.props.style.height, 27)
  assert.equal(buttonVNode.props.style.marginLeft, 5, '保持与会话头其它按钮一致的左间距')
  assert.equal(buttonVNode.props.style.borderRadius, 7)
  const iconVNode = Array.isArray(buttonVNode.props.children) ? buttonVNode.props.children[0] : buttonVNode.props.children
  const svgVNode = iconVNode.type(iconVNode.props)
  assert.equal(svgVNode.type, 'svg', '应复用 TabIcon 图标')
  assert.equal(svgVNode.props.width, 16)

  buttonVNode.props.onClick()
  assert.equal(opened.length, 1, '点击应通过 better.openTab 打开右侧栏页签')
  assert.deepEqual(Object.assign({}, opened[0].seed), { type: 'rokid-remote' })
  assert.deepEqual(Object.assign({}, opened[0].scope), { sessionId: 'sess-header' })

  // better-sidebar 与原生槽两条渲染路径都把 visible/tabSessionId 传给面板以上报选中态
  assert.equal(betterTabs.length, 1)
  const betterVNode = betterTabs[0].component({ scope: { sessionId: 'sess-header' }, visible: true })
  assert.equal(betterVNode.props.sessionId, 'sess-header')
  assert.equal(betterVNode.props.tabSessionId, 'sess-header')
  assert.equal(betterVNode.props.visible, true)
  const native = registrations.find((item) => item.options.name === 'sidebar.right.pane.tab' && item.options.key === 'rokid-remote')
  const nativeVNode = native.component({ sessionId: 'sess-header', useTabInfo: () => ({ tab: { visible: false } }) })
  assert.equal(nativeVNode.props.sessionId, 'sess-header')
  assert.equal(nativeVNode.props.tabSessionId, 'sess-header')
  assert.equal(nativeVNode.props.visible, false)

  for (const dispose of cleanups) dispose()
  assert.equal(registrations.length, 0, '插件卸载应清理所有 slot 注册（含会话头入口）')
  assert.equal(betterTabs.length, 0, '插件卸载应注销 betterSidebar tab')
})
