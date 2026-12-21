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

function findTag(node, tag) {
  if (!node) return null
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findTag(item, tag)
      if (found) return found
    }
    return null
  }
  if (node.tag === tag) return node
  return findTag(node.children, tag)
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
  const slots = new Map()
  const calls = {
    rpc: [],
    create: [],
    close: [],
    external: [],
    openPanel: [],
    closePanel: [],
    focus: [],
  }
  let nextEmbed = 1
  const embedStates = new Map()
  let darkTheme = options.dark === true
  const themeChanged = createSignal()
  const visibilityChanged = createSignal()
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
      ClosePanel: (id) => calls.closePanel.push(id),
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
  }

  const ctx = {
    GetService: (name) => services[name] || null,
    CreateSignal: createSignal,
    Disposing: disposing,
    AddCommand: (spec) => callbacks.push({ kind: 'command', spec }),
    AddPanel: (spec) => callbacks.push({ kind: 'panel', spec }),
    AddSlot: (spec) => {
      slots.set(spec.id, spec)
      callbacks.push({ kind: 'slot', spec })
    },
  }
  const definition = loadGui()
  definition.setup(ctx)
  const commands = callbacks.filter((item) => item.kind === 'command').map((item) => item.spec)
  const panel = callbacks.find((item) => item.kind === 'panel')?.spec
  const view = { Memo: (_key, _version, build) => build(), Handler: (fn) => fn }
  const renderSlot = (id, props = {}) => slots.get(id).render(view, { width: 1200, height: 800, ...props })
  return {
    commands,
    panel,
    slots,
    renderSlot,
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
  }
}

test('gui: 注册命令、启动入口面板与窗口槽位（右侧 dock / 竖排标签 / 宽度测量）', () => {
  const host = setupHost()
  assert.deepEqual(host.commands.map((item) => item.id), ['open', 'reload'])
  assert.equal(host.commands.find((item) => item.id === 'open').slash.name, 'rokid-remote')
  assert.ok(host.panel)
  assert.equal(host.panel.transient, true)
  assert.ok(host.slots.has('measure'))
  assert.equal(host.slots.get('measure').at, 'window.bottom')
  assert.ok(host.slots.has('dock'))
  assert.equal(host.slots.get('dock').at, 'window.right')
  assert.ok(host.slots.has('rail'))
  assert.equal(host.slots.get('rail').at, 'window.overlay')
})

test('gui: 打开命令后创建内嵌页（不传宽高）并渲染到右侧 dock，且聚焦 embed', async () => {
  const host = setupHost()
  assert.equal(host.renderSlot('dock'), null)

  host.commands.find((item) => item.id === 'open').run()
  await flush()
  await flush()
  assert.equal(host.calls.rpc.length, 1)
  assert.deepEqual(host.calls.rpc[0], ['rokid-remote', 'status', {}])
  assert.equal(host.calls.create.length, 1)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light')
  assert.equal(host.calls.create[0].width, undefined)
  assert.equal(host.calls.create[0].height, undefined)

  const tree = host.renderSlot('dock')
  assert.ok(tree)
  const embed = findTag(tree, 'embed')
  assert.ok(embed)
  assert.equal(embed.props.embed, 'embed-1')
  assert.equal(embed.props.key, 'rokid-embed')
  assert.equal(embed.props.grow, 1)

  await delay(220)
  assert.ok(host.calls.focus.includes('rokid-embed'))

  const railTree = host.renderSlot('rail')
  const tab = findTag(railTree, 'box')
  assert.ok(tab)
  assert.equal(tab.props.key, 'rokid-rail-tab')
  assert.ok(tab.props.pin === undefined)
})

test('gui: 竖排标签点击可收起 dock，再点重新打开', async () => {
  const host = setupHost()
  host.commands.find((item) => item.id === 'open').run()
  await flush()
  await flush()
  let tab = findTag(host.renderSlot('rail'), 'box')
  tab.props.onPress()
  assert.equal(host.renderSlot('dock'), null)
  tab = findTag(host.renderSlot('rail'), 'box')
  tab.props.onPress()
  await flush()
  await flush()
  assert.ok(host.renderSlot('dock'))
  assert.equal(host.calls.create.length, 1)
})

test('gui: 侧栏启动入口选中时打开 dock 并收起自身', async () => {
  const host = setupHost()
  host.panel.onFocus({})
  await flush()
  await flush()
  assert.ok(host.renderSlot('dock'))
  assert.deepEqual(host.calls.closePanel, ['main'])
})

test('gui: RPC 失败时 dock 内显示错误与重试/浏览器打开按钮', async () => {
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
  host.commands.find((item) => item.id === 'open').run()
  await flush()
  await flush()

  let tree = host.renderSlot('dock')
  const texts = findAll(tree, 'text').map((node) => node.props.content)
  assert.ok(texts.some((line) => line.includes('Rokid Remote 面板不可用')))
  assert.ok(texts.some((line) => line.includes('rpc.unavailable')))
  const buttons = findAll(tree, 'button')
  assert.deepEqual(buttons.map((node) => node.props.text), ['重试', '在浏览器打开'])

  buttons[1].props.onPress()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731/?theme=light'])

  fail = false
  buttons[0].props.onPress()
  await flush()
  await flush()
  tree = host.renderSlot('dock')
  const embed = findTag(tree, 'embed')
  assert.ok(embed)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45732/?theme=light')
})

test('gui: 主题切换会用新主题重建内嵌页', async () => {
  const host = setupHost({ dark: true })
  host.commands.find((item) => item.id === 'open').run()
  await flush()
  await flush()
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=dark')

  host.setDark(false)
  await flush()
  await flush()
  assert.equal(host.calls.create[1].url, 'http://127.0.0.1:45731/?theme=light')
  assert.deepEqual(host.calls.close, ['embed-1'])
  const embed = findTag(host.renderSlot('dock'), 'embed')
  assert.equal(embed.props.embed, 'embed-2')
})

test('gui: 重新加载命令重建内嵌页；插件卸载释放 embed', async () => {
  const host = setupHost()
  host.commands.find((item) => item.id === 'open').run()
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 1)

  host.commands.find((item) => item.id === 'reload').run()
  await flush()
  await flush()
  assert.equal(host.calls.create.length, 2)
  assert.deepEqual(host.calls.close, ['embed-1'])

  host.disposing.Fire()
  assert.deepEqual(host.calls.close, ['embed-1', 'embed-2'])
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
  host.commands.find((item) => item.id === 'open').run()
  await flush()
  await flush()
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45733/?theme=light')
})
