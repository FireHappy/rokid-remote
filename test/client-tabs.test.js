// Rokid Remote —— 客户端页签级设备选择持久化测试（vm 加载 ModuleLoader chunk）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(path.resolve(here, '..', 'lib', 'client.js'), 'utf8')

function loadClient({ search = '', fetchImpl = null } = {}) {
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
  const React = {
    createElement: () => null,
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
    },
    document: {},
    location: { search, protocol: 'http:', host: '127.0.0.1:45731' },
    sessionStorage,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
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
  return { exports, store }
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
