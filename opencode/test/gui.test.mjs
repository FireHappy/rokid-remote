import assert from 'node:assert/strict'
import Module from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const guiDir = path.resolve(here, '..', 'gui')
const require = Module.createRequire(import.meta.url)

function makeNode(tag, props, children) {
  return { tag, props: props || {}, children: (children || []).flat(Infinity).filter((c) => c != null && c !== false) }
}

const fakeUi = {
  box: (props, children) => makeNode('box', props, children),
  row: (props, children) => makeNode('row', props, children),
  col: (props, children) => makeNode('col', props, children),
  text: (content, props) => makeNode('text', { ...(props || {}), content: String(content) }, []),
  icon: (name, props) => makeNode('icon', { ...(props || {}), name }, []),
  loader: (props) => makeNode('loader', props || {}, []),
  button: (props) => makeNode('button', props || {}, []),
  embed: (props) => makeNode('embed', props || {}, []),
}

const fakePlugin = {
  contract: '1.22',
  defineWindow(setup) {
    return { kind: 'window', setup }
  },
}

function loadGui() {
  const originalLoad = Module._load
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === '@opencode/plugin') return fakePlugin
    if (request === '@opencode/ui') return fakeUi
    return originalLoad.call(this, request, parent, isMain)
  }
  try {
    for (const name of ['view.js', 'init.js']) delete require.cache[require.resolve(path.join(guiDir, name))]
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function findAll(node, tag, out = []) {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, tag, out)
    return out
  }
  if (node.tag === tag) out.push(node)
  findAll(node.children, tag, out)
  return out
}

function setupHost(options = {}) {
  const callbacks = []
  const calls = {
    rpc: [],
    create: [],
    close: [],
    external: [],
    openPanel: [],
    focus: [],
  }
  let nextEmbed = 1
  const embedStates = new Map()
  let darkTheme = options.dark === true
  const themeChanged = createSignal()
  const visibilityChanged = createSignal()
  const tabsChanged = createSignal()
  let activeTabSession = options.activeSession || ''
  const disposing = createSignal()
  let rpcImpl =
    options.rpc ||
    (async () => ({
      ok: true,
      status: 200,
      json: { ok: true, url: 'http://127.0.0.1:45731', port: 45731, reused: false },
      text: '',
    }))

  const services = {
    Layout: {
      OpenPanel: (id) => calls.openPanel.push(id),
      Focus: (key) => calls.focus.push(key),
    },
    Server: {
      async RpcAsync(...args) {
        calls.rpc.push(args)
        return rpcImpl(...args)
      },
    },
    Embeds: {
      Available: () => options.available !== false,
      async CreateAsync(opts) {
        if (options.createFail) return ''
        const id = `embed-${nextEmbed++}`
        calls.create.push(opts)
        embedStates.set(id, { status: 'ready', url: opts.url, error: '' })
        return id
      },
      State: (id) => embedStates.get(id),
      Close: (id) => {
        calls.close.push(id)
        embedStates.delete(id)
      },
      Changed: createSignal(),
    },
    System: {
      OpenExternal: (url) => calls.external.push(url),
    },
    Theme: {
      IsDark: () => darkTheme,
      Changed: themeChanged,
    },
    App: {
      VisibilityChanged: visibilityChanged,
    },
    Tabs: {
      List: () =>
        activeTabSession
          ? [
              {
                id: 'tab-1',
                kind: 'session',
                title: activeTabSession,
                server: 'local',
                directory: '',
                sessionId: activeTabSession,
                active: true,
              },
            ]
          : [],
      Changed: tabsChanged,
    },
  }

  const ctx = {
    GetService: (name) => services[name] || null,
    CreateSignal: createSignal,
    Disposing: disposing,
    AddCommand: (spec) => callbacks.push({ kind: 'command', spec }),
    AddPanel: (spec) => callbacks.push({ kind: 'panel', spec }),
  }
  const definition = loadGui()
  definition.setup(ctx)
  const commands = callbacks.filter((item) => item.kind === 'command').map((item) => item.spec)
  const panel = callbacks.find((item) => item.kind === 'panel')?.spec
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  return {
    commands,
    panel,
    view,
    calls,
    embedStates,
    disposing,
    setRpc: (fn) => {
      rpcImpl = fn
    },
    setDark: (value) => {
      darkTheme = value
      themeChanged.Fire()
    },
    setTabsSession: (value) => {
      activeTabSession = value
      tabsChanged.Fire()
    },
  }
}

test('gui: 注册会话侧栏面板与打开/重新加载命令', () => {
  const host = setupHost()
  assert.ok(host.panel)
  assert.equal(host.panel.id, 'main')
  assert.equal(host.panel.icon, 'rokid')
  assert.notEqual(host.panel.transient, true)
  assert.equal(host.panel.width, 560)
  const open = host.commands.find((item) => item.id === 'open')
  assert.equal(open.slash.name, 'rokid-remote')
  open.run()
  assert.deepEqual(host.calls.openPanel, ['main'])
})

test('gui: 面板渲染创建内嵌页（不传宽高、带 key、无 Memo 包装）并聚焦 embed', async () => {
  const host = setupHost()
  const first = host.panel.render(host.view, { active: true, width: 560, height: 700 })
  assert.equal(first.tag, 'col')
  await flush()
  await flush()
  assert.equal(host.calls.rpc.length, 1)
  assert.deepEqual(host.calls.rpc[0], ['rokid-remote', 'status', {}])
  assert.equal(host.calls.create.length, 1)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light')
  assert.equal(host.calls.create[0].width, undefined)
  assert.equal(host.calls.create[0].height, undefined)

  const ready = host.panel.render(host.view, { active: true, width: 560, height: 700 })
  assert.equal(ready.tag, 'embed')
  assert.equal(ready.props.key, 'rokid-embed')
  assert.equal(ready.props.embed, 'embed-1')
  assert.equal(ready.props.grow, 1)
  assert.equal(ready.props.minW, 0)
  assert.equal(ready.props.minH, 0)

  await delay(250)
  assert.ok(host.calls.focus.includes('rokid-embed'))
})

test('gui: RPC 失败显示错误与重试/浏览器打开按钮，重试成功后可内嵌', async () => {
  let fail = true
  const host = setupHost({
    rpc: async () => {
      if (fail) return { ok: false, status: 404, error: 'rpc.unavailable', text: '' }
      return {
        ok: true,
        status: 200,
        json: { ok: true, url: 'http://127.0.0.1:45732', port: 45732, reused: false },
        text: '',
      }
    },
  })
  host.panel.render(host.view, { active: true, width: 500, height: 500 })
  await flush()
  await flush()

  let view = host.panel.render(host.view, { active: true, width: 500, height: 500 })
  const texts = findAll(view, 'text').map((node) => node.props.content)
  assert.ok(texts.some((line) => line.includes('Rokid Remote 面板不可用')))
  assert.ok(texts.some((line) => line.includes('rpc.unavailable')))
  const buttons = findAll(view, 'button')
  assert.deepEqual(buttons.map((node) => node.props.text), ['重试', '在浏览器打开'])

  buttons[1].props.onPress()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731/?theme=light'])

  fail = false
  buttons[0].props.onPress()
  await flush()
  await flush()
  view = host.panel.render(host.view, { active: true, width: 500, height: 500 })
  assert.equal(view.tag, 'embed')
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45732/?theme=light')
})

test('gui: 不支持内嵌时给出错误提示', async () => {
  const host = setupHost({ available: false })
  host.panel.render(host.view, { active: true, width: 500, height: 500 })
  await flush()
  await flush()
  const view = host.panel.render(host.view, { active: true, width: 500, height: 500 })
  const texts = findAll(view, 'text').map((node) => node.props.content)
  assert.ok(texts.some((line) => line.includes('不支持内嵌网页')))
  assert.equal(host.calls.rpc.length, 0)
})

test('gui: 深色主题传给内嵌页，主题切换自动重建', async () => {
  const host = setupHost({ dark: true })
  host.panel.render(host.view, { active: true, width: 520, height: 600 })
  await flush()
  await flush()
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=dark')

  host.setDark(false)
  await flush()
  await flush()
  assert.equal(host.calls.create[1].url, 'http://127.0.0.1:45731/?theme=light')
  assert.deepEqual(host.calls.close, ['embed-1'])
  const view = host.panel.render(host.view, { active: true, width: 520, height: 600 })
  assert.equal(view.tag, 'embed')
  assert.equal(view.props.embed, 'embed-2')
})

test('gui: 重新加载命令重建内嵌页，关闭面板释放 embed', async () => {
  const host = setupHost()
  host.panel.render(host.view, { active: true, width: 520, height: 600 })
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 1)

  host.commands.find((item) => item.id === 'reload').run()
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 2)
  assert.deepEqual(host.calls.close, ['embed-1'])

  host.panel.onClose({})
  assert.deepEqual(host.calls.close, ['embed-1', 'embed-2'])
})

test('gui: 内嵌页 URL 带当前会话 session，切换会话时重建 embed', async () => {
  const host = setupHost()
  host.panel.render(host.view, { active: true, width: 560, height: 700, sessionId: 'ses-a' })
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 1)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light&session=ses-a')

  host.panel.render(host.view, { active: true, width: 560, height: 700, sessionId: 'ses-b' })
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 2)
  assert.equal(host.calls.create[1].url, 'http://127.0.0.1:45731/?theme=light&session=ses-b')
  assert.deepEqual(host.calls.close, ['embed-1'])
})

test('gui: 无 props.sessionId 时用 Tabs.List 活动会话，Tabs.Changed 切会话重建', async () => {
  const host = setupHost({ activeSession: 'tab-s1' })
  host.panel.render(host.view, { active: true, width: 500, height: 500 })
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 1)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light&session=tab-s1')

  host.setTabsSession('tab-s2')
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 2)
  assert.equal(host.calls.create[1].url, 'http://127.0.0.1:45731/?theme=light&session=tab-s2')
  assert.deepEqual(host.calls.close, ['embed-1'])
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
  host.panel.render(host.view, { active: true, width: 500, height: 500 })
  await flush()
  await flush()
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45733/?theme=light')
})

test('gui: 插件卸载释放 embed', async () => {
  const host = setupHost()
  host.panel.render(host.view, { active: true, width: 500, height: 500 })
  await flush()
  await flush()
  host.disposing.Fire()
  assert.deepEqual(host.calls.close, ['embed-1'])
})
