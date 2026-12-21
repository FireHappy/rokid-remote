import assert from 'node:assert/strict'
import Module from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const guiDir = path.resolve(here, '..', 'gui')
const require = Module.createRequire(import.meta.url)

const fakePlugin = {
  contract: '1.22',
  defineWindow(setup) {
    return { kind: 'window', setup }
  },
}

function makeNode(tag, props, children) {
  return { tag, props: props || {}, children: (children || []).flat(Infinity).filter((c) => c != null && c !== false) }
}

const fakeUi = {
  col: (props, children) => makeNode('col', props, children),
  row: (props, children) => makeNode('row', props, children),
  text: (content, props) => makeNode('text', { ...(props || {}), content: String(content) }, []),
  icon: (name, props) => makeNode('icon', { ...(props || {}), name }, []),
  loader: (props) => makeNode('loader', props || {}, []),
  button: (props) => makeNode('button', props || {}, []),
}

function loadGui() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === '@opencode/plugin') return fakePlugin
    if (request === '@opencode/ui') return fakeUi
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    delete require.cache[require.resolve(path.join(guiDir, 'init.js'))]
    return require(path.join(guiDir, 'init.js'))
  } finally {
    Module._load = originalLoad
  }
}

function createSignal() {
  let version = 0
  const callbacks = []
  return {
    Version: () => version,
    Fire: (...args) => {
      version += 1
      for (const callback of callbacks.slice()) callback(...args)
    },
    Connect: (callback) => {
      callbacks.push(callback)
      return { Connected: true, Disconnect() {} }
    },
  }
}

function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

function makeTab() {
  const tab = {
    open: true,
    navigated: [],
    reloaded: 0,
    IsOpen: () => tab.open,
    Navigate: (url) => tab.navigated.push(url),
    Reload: () => {
      tab.reloaded += 1
    },
    Close: () => {
      tab.open = false
    },
  }
  return tab
}

function setupHost(options = {}) {
  const added = []
  const calls = { rpc: [], open: [], external: [], toasts: [], closedPanels: [] }
  let darkTheme = options.dark === true
  const themeChanged = createSignal()
  let tabs = []
  let rpcImpl =
    options.rpc ||
    (async () => ({
      ok: true,
      status: 200,
      json: { ok: true, url: 'http://127.0.0.1:45731', port: 45731, reused: false },
      text: '',
    }))

  const services = {
    Server: {
      async RpcAsync(...args) {
        calls.rpc.push(args)
        return rpcImpl(...args)
      },
    },
    Browser: options.browser === false
      ? null
      : {
          async OpenAsync(spec) {
            calls.open.push(spec)
            if (options.openReturnsNull) return null
            const tab = makeTab()
            tabs.push(tab)
            return tab
          },
        },
    System: {
      OpenExternal: (url) => calls.external.push(url),
    },
    Toast: {
      Error: (title, message) => calls.toasts.push({ title, message }),
    },
    Theme: {
      IsDark: () => darkTheme,
      Changed: themeChanged,
    },
    Layout: {
      ClosePanel: (id) => calls.closedPanels.push(id),
    },
  }

  const ctx = {
    GetService: (name) => services[name] || null,
    CreateSignal: createSignal,
    AddCommand: (spec) => added.push({ kind: 'command', spec }),
    AddPanel: (spec) => added.push({ kind: 'panel', spec }),
  }
  const definition = loadGui()
  definition.setup(ctx)
  const commands = added.filter((item) => item.kind === 'command').map((item) => item.spec)
  const panel = added.find((item) => item.kind === 'panel')?.spec
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  return {
    commands,
    panel,
    view,
    calls,
    tabs,
    tab: () => tabs[tabs.length - 1],
    setRpc: (fn) => {
      rpcImpl = fn
    },
    setDark: (value) => {
      darkTheme = value
      themeChanged.Fire()
    },
  }
}

test('gui: 注册 /rokid-remote 打开与重新加载命令', () => {
  const host = setupHost()
  assert.deepEqual(host.commands.map((item) => item.id), ['open', 'reload'])
  const open = host.commands.find((item) => item.id === 'open')
  assert.equal(open.slash.name, 'rokid-remote')
  assert.equal(open.requiresSession, true)
})

test('gui: 打开命令通过 RPC 取地址并用 Browser 页签打开（带主题参数）', async () => {
  const host = setupHost()
  await host.commands[0].run()
  assert.equal(host.calls.rpc.length, 1)
  assert.deepEqual(host.calls.rpc[0], ['rokid-remote', 'status', {}])
  assert.equal(host.calls.open.length, 1)
  assert.equal(host.calls.open[0].url, 'http://127.0.0.1:45731/?theme=light')
})

test('gui: 深色主题传给页面，主题切换时重新导航当前页签', async () => {
  const host = setupHost({ dark: true })
  await host.commands[0].run()
  assert.equal(host.calls.open[0].url, 'http://127.0.0.1:45731/?theme=dark')

  host.setDark(false)
  assert.deepEqual(host.tab().navigated, ['http://127.0.0.1:45731/?theme=light'])
})

test('gui: RPC 失败时提示错误，不打开页签', async () => {
  const host = setupHost({
    rpc: async () => ({ ok: false, status: 404, error: 'rpc.unavailable', text: '' }),
  })
  await host.commands[0].run()
  assert.equal(host.calls.open.length, 0)
  assert.equal(host.calls.external.length, 0)
  assert.equal(host.calls.toasts.length, 1)
  assert.match(host.calls.toasts[0].message, /rpc\.unavailable/)
  assert.match(host.calls.toasts[0].message, /opencode-rokid-remote/)
})

test('gui: RPC 返回 { output } 包装时同样可解析', async () => {
  const host = setupHost({
    rpc: async () => ({
      ok: true,
      status: 200,
      json: { output: { ok: true, url: 'http://127.0.0.1:45733', port: 45733, reused: false } },
      text: '',
    }),
  })
  await host.commands[0].run()
  assert.equal(host.calls.open[0].url, 'http://127.0.0.1:45733/?theme=light')
})

test('gui: Browser 不可用时回退系统浏览器', async () => {
  const host = setupHost({ browser: false })
  await host.commands[0].run()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731/?theme=light'])
})

test('gui: Browser.OpenAsync 返回空时回退系统浏览器', async () => {
  const host = setupHost({ openReturnsNull: true })
  await host.commands[0].run()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731/?theme=light'])
})

test('gui: 侧栏面板入口在选中时自动打开页签并收起自身', async () => {
  const host = setupHost()
  assert.ok(host.panel)
  assert.equal(host.panel.transient, true)
  const loading = host.panel.render(host.view, { width: 420, height: 600 })
  assert.equal(loading.children[0].tag, 'loader')

  host.panel.onFocus({})
  await flush()
  await flush()
  assert.equal(host.calls.open.length, 1)
  assert.equal(host.calls.open[0].url, 'http://127.0.0.1:45731/?theme=light')
  assert.deepEqual(host.calls.closedPanels, ['main'])
})

test('gui: 侧栏面板打开失败时显示错误与重试按钮', async () => {
  const host = setupHost({
    rpc: async () => ({ ok: false, status: 404, error: 'rpc.unavailable', text: '' }),
  })
  host.panel.onFocus({})
  await flush()
  await flush()
  const errorView = host.panel.render(host.view, { width: 420, height: 600 })
  const texts = errorView.children.filter((child) => child.tag === 'text').map((child) => child.props.content)
  assert.ok(texts.some((line) => line.includes('打开失败')))
  assert.ok(texts.some((line) => line.includes('rpc.unavailable')))
  const row = errorView.children.find((child) => child.tag === 'row')
  const buttons = row.children.filter((child) => child.tag === 'button')
  assert.deepEqual(buttons.map((child) => child.props.text), ['重试', '在浏览器打开'])
  assert.deepEqual(host.calls.closedPanels, [])

  buttons[1].props.onPress()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731/?theme=light'])
})

test('gui: 重新加载复用已打开页签，关闭后重新打开', async () => {
  const host = setupHost()
  await host.commands[0].run()
  assert.equal(host.calls.open.length, 1)

  await host.commands[1].run()
  assert.equal(host.calls.open.length, 1)
  assert.deepEqual(host.tab().navigated, ['http://127.0.0.1:45731/?theme=light'])

  host.tab().open = false
  await host.commands[1].run()
  await flush()
  assert.equal(host.calls.open.length, 2)
})
