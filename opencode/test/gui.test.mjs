import assert from 'node:assert/strict'
import Module from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const guiDir = path.resolve(here, '..', 'gui')
const require = Module.createRequire(import.meta.url)

function makeNode(tag, props, children) {
  return {
    tag,
    props: props || {},
    children: (children || []).flat(Infinity).filter((child) => child != null && child !== false),
  }
}

const fakeUi = {
  col: (props, children) => makeNode('col', props, children),
  row: (props, children) => makeNode('row', props, children),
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

function setupHost(options = {}) {
  const added = []
  const signal = createSignal()
  const calls = {
    rpc: [],
    create: [],
    close: [],
    reload: [],
    external: [],
    openPanel: [],
  }
  let nextEmbed = 1
  const embedStates = new Map()
  let darkTheme = options.dark === true
  const themeChanged = createSignal()
  let rpcImpl =
    options.rpc ||
    (async () => ({ ok: true, status: 200, json: { ok: true, url: 'http://127.0.0.1:45731', port: 45731, reused: false }, text: '' }))

  const services = {
    Layout: {
      OpenPanel: (id) => calls.openPanel.push(id),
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
      Reload: (id) => calls.reload.push(id),
      Changed: createSignal(),
    },
    System: {
      OpenExternal: (url) => calls.external.push(url),
    },
    Theme: {
      IsDark: () => darkTheme,
      Changed: themeChanged,
    },
  }

  const ctx = {
    GetService: (name) => services[name],
    CreateSignal: () => signal,
    Disposing: createSignal(),
    AddCommand: (spec) => added.push({ kind: 'command', spec }),
    AddPanel: (spec) => added.push({ kind: 'panel', spec }),
  }
  const definition = loadGui()
  definition.setup(ctx)
  const panel = added.find((item) => item.kind === 'panel').spec
  const commands = added.filter((item) => item.kind === 'command').map((item) => item.spec)
  const view = {
    Memo: (_key, _version, build) => build(),
    Handler: (fn) => fn,
  }
  return {
    added,
    panel,
    commands,
    calls,
    view,
    embedStates,
    setRpc: (fn) => (rpcImpl = fn),
    setDark: (value) => {
      darkTheme = value
      themeChanged.Fire()
    },
  }
}

test('gui: 注册打开面板命令与面板', () => {
  const { panel, commands } = setupHost()
  const open = commands.find((item) => item.id === 'open')
  assert.ok(open)
  assert.equal(open.slash.name, 'rokid-remote')
  assert.equal(panel.id, 'main')
  assert.equal(panel.icon, 'rokid')
  assert.equal(typeof panel.render, 'function')

  open.run()
  assert.deepEqual(setupHost().commands.length, 2)
})

test('gui: 首次渲染加载 RPC 并创建内嵌 Web 面板', async () => {
  const host = setupHost()
  const first = host.panel.render(host.view, { width: 560, height: 700 })
  assert.equal(first.tag, 'col')
  assert.equal(first.children[0].tag, 'loader')

  await flush()
  await flush()
  assert.equal(host.calls.rpc.length, 1)
  assert.deepEqual(host.calls.rpc[0], ['rokid-remote', 'status', {}])
  assert.equal(host.calls.create.length, 1)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light')
  assert.equal(host.calls.create[0].width, 560)
  assert.equal(host.calls.create[0].height, 700)

  const second = host.panel.render(host.view, { width: 560, height: 700 })
  assert.equal(second.tag, 'col')
  const embed = second.children[0]
  assert.equal(embed.tag, 'embed')
  assert.equal(embed.props.embed, 'embed-1')
  assert.equal(embed.props.grow, 1)
})

test('gui: RPC 失败显示错误与重试/浏览器打开按钮，重试成功后可内嵌', async () => {
  let fail = true
  const host = setupHost({
    rpc: async () => {
      if (fail) return { ok: false, status: 404, error: 'rpc.unavailable', text: '' }
      return { ok: true, status: 200, json: { ok: true, url: 'http://127.0.0.1:45732', port: 45732, reused: false }, text: '' }
    },
  })
  host.panel.render(host.view, { width: 500, height: 500 })
  await flush()
  await flush()

  const errorView = host.panel.render(host.view, { width: 500, height: 500 })
  assert.equal(errorView.tag, 'col')
  const texts = errorView.children.filter((child) => child.tag === 'text').map((child) => child.props.content)
  assert.ok(texts.some((line) => line.includes('Rokid Remote 面板不可用')))
  assert.ok(texts.some((line) => line.includes('rpc.unavailable')))
  const row = errorView.children.find((child) => child.tag === 'row')
  const buttons = row.children.filter((child) => child.tag === 'button')
  assert.deepEqual(buttons.map((child) => child.props.text), ['重试', '在浏览器打开'])

  buttons[1].props.onPress()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731'])

  fail = false
  buttons[0].props.onPress()
  // changed.Fire 触发重渲染：render 里启动新一轮 connect
  host.panel.render(host.view, { width: 500, height: 500 })
  await flush()
  await flush()
  const ready = host.panel.render(host.view, { width: 500, height: 500 })
  assert.equal(ready.children[0].tag, 'embed')
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45732/?theme=light')
})

test('gui: 不支持内嵌时给出错误提示', async () => {
  const host = setupHost({ available: false })
  host.panel.render(host.view, { width: 500, height: 500 })
  await flush()
  await flush()
  const errorView = host.panel.render(host.view, { width: 500, height: 500 })
  const texts = errorView.children.filter((child) => child.tag === 'text').map((child) => child.props.content)
  assert.ok(texts.some((line) => line.includes('不支持内嵌网页')))
  assert.equal(host.calls.rpc.length, 0)
})

test('gui: open/reload 命令与面板关闭释放 embed', async () => {
  const host = setupHost()
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()

  const open = host.commands.find((item) => item.id === 'open')
  const reload = host.commands.find((item) => item.id === 'reload')
  open.run()
  assert.deepEqual(host.calls.openPanel, ['main'])

  reload.run()
  assert.deepEqual(host.calls.reload, ['embed-1'])

  host.panel.onClose({})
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
  host.panel.render(host.view, { width: 500, height: 500 })
  await flush()
  await flush()
  const ready = host.panel.render(host.view, { width: 500, height: 500 })
  assert.equal(ready.children[0].tag, 'embed')
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45733/?theme=light')
})

test('gui: 聚焦时发现 RPC 宿主地址变化会自动重建内嵌页', async () => {
  let currentUrl = 'http://127.0.0.1:45731'
  const host = setupHost({
    rpc: async () => ({
      ok: true,
      status: 200,
      json: { ok: true, url: currentUrl, port: Number(currentUrl.split(':').pop()), reused: false },
      text: '',
    }),
  })
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light')

  currentUrl = 'http://127.0.0.1:45733'
  host.panel.onFocus({})
  await flush()
  await flush()
  assert.deepEqual(host.calls.close, ['embed-1'])
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()
  assert.equal(host.calls.create[1].url, 'http://127.0.0.1:45733/?theme=light')
})

test('gui: 深色应用主题传给内嵌页，主题切换自动重建', async () => {
  const host = setupHost({ dark: true })
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=dark')

  host.setDark(false)
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()
  assert.deepEqual(host.calls.close, ['embed-1'])
  assert.equal(host.calls.create[1].url, 'http://127.0.0.1:45731/?theme=light')
})

test('gui: embed 状态 error 时显示错误视图', async () => {
  const host = setupHost()
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()
  host.embedStates.get('embed-1').status = 'error'
  host.embedStates.get('embed-1').error = 'navigation refused'
  const view = host.panel.render(host.view, { width: 520, height: 600 })
  const texts = view.children.filter((child) => child.tag === 'text').map((child) => child.props.content)
  assert.ok(texts.some((line) => line.includes('navigation refused')))
})
