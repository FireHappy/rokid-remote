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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function setupHost(options = {}) {
  const added = []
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
    (async () => ({
      ok: true,
      status: 200,
      json: { ok: true, url: 'http://127.0.0.1:45731', port: 45731, reused: false },
      text: '',
    }))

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
    GetService: (name) => services[name] || null,
    CreateSignal: createSignal,
    Disposing: createSignal(),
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
    embedStates,
    setRpc: (fn) => {
      rpcImpl = fn
    },
    setDark: (value) => {
      darkTheme = value
      themeChanged.Fire()
    },
  }
}

test('gui: 注册侧栏面板与打开/重新加载命令', () => {
  const host = setupHost()
  assert.ok(host.panel)
  assert.equal(host.panel.id, 'main')
  assert.equal(host.panel.icon, 'rokid')
  assert.notEqual(host.panel.transient, true)
  const open = host.commands.find((item) => item.id === 'open')
  assert.equal(open.slash.name, 'rokid-remote')
  open.run()
  assert.deepEqual(host.calls.openPanel, ['main'])
})

test('gui: 首次渲染等待有效尺寸后创建内嵌面板，直接作为根节点渲染', async () => {
  const host = setupHost()
  const first = host.panel.render(host.view, { width: 0, height: 0 })
  assert.equal(first.tag, 'col')
  await flush()
  assert.equal(host.calls.rpc.length, 0)

  host.panel.render(host.view, { width: 560, height: 700 })
  await flush()
  await flush()
  assert.equal(host.calls.rpc.length, 1)
  assert.deepEqual(host.calls.rpc[0], ['rokid-remote', 'status', {}])
  assert.equal(host.calls.create.length, 1)
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45731/?theme=light')
  assert.equal(host.calls.create[0].width, 560)
  assert.equal(host.calls.create[0].height, 700)

  const ready = host.panel.render(host.view, { width: 560, height: 700 })
  assert.equal(ready.tag, 'embed')
  assert.equal(ready.props.embed, 'embed-1')
  assert.equal(ready.props.w, 'full')
  assert.equal(ready.props.h, 'full')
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
  host.panel.render(host.view, { width: 500, height: 500 })
  await flush()
  await flush()

  const errorView = host.panel.render(host.view, { width: 500, height: 500 })
  const texts = errorView.children.filter((child) => child.tag === 'text').map((child) => child.props.content)
  assert.ok(texts.some((line) => line.includes('Rokid Remote 面板不可用')))
  assert.ok(texts.some((line) => line.includes('rpc.unavailable')))
  const row = errorView.children.find((child) => child.tag === 'row')
  const buttons = row.children.filter((child) => child.tag === 'button')
  assert.deepEqual(buttons.map((child) => child.props.text), ['重试', '在浏览器打开'])

  buttons[1].props.onPress()
  assert.deepEqual(host.calls.external, ['http://127.0.0.1:45731/?theme=light'])

  fail = false
  buttons[0].props.onPress()
  await flush()
  host.panel.render(host.view, { width: 500, height: 500 })
  await flush()
  await flush()
  const ready = host.panel.render(host.view, { width: 500, height: 500 })
  assert.equal(ready.tag, 'embed')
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

test('gui: 深色主题传给内嵌页，主题切换自动重建', async () => {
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

test('gui: 面板尺寸变化防抖重建内嵌页，保持 viewport 与命中区域一致', async () => {
  const host = setupHost()
  host.panel.render(host.view, { width: 500, height: 600 })
  await flush()
  await flush()
  assert.equal(host.calls.create[0].width, 500)
  assert.equal(host.calls.create[0].height, 600)

  host.panel.render(host.view, { width: 520, height: 640 })
  await delay(260)
  host.panel.render(host.view, { width: 520, height: 640 })
  await flush()
  await flush()
  assert.deepEqual(host.calls.close, ['embed-1'])
  assert.equal(host.calls.create[1].width, 520)
  assert.equal(host.calls.create[1].height, 640)
})

test('gui: 聚焦时发现宿主地址变化会自动重建内嵌页', async () => {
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

test('gui: 重新加载命令重载内嵌页，关闭面板释放 embed', async () => {
  const host = setupHost()
  host.panel.render(host.view, { width: 520, height: 600 })
  await flush()
  await flush()

  const reload = host.commands.find((item) => item.id === 'reload')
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
  assert.equal(host.calls.create[0].url, 'http://127.0.0.1:45733/?theme=light')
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
