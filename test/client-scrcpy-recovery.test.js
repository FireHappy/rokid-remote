// Rokid Remote —— scrcpy ScreenView 解码器错误自愈状态机回归测试（vm + 极简 hooks 挂载器）
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(path.resolve(here, '..', 'lib', 'client.js'), 'utf8')

function waitFor(condition, timeoutMs = 1500, label = '') {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      let ok = false
      try {
        ok = condition()
      } catch {
        ok = false
      }
      if (ok) return resolve()
      if (Date.now() > deadline) return reject(new Error('waitFor timeout' + (label ? ': ' + label : '')))
      setTimeout(tick, 5)
    }
    tick()
  })
}

function createHarness() {
  const hooks = []
  let hookIndex = 0
  let rendering = false
  let scheduled = false
  let mounted = false
  let component = null
  let props = null
  let tree = null
  let pendingEffects = []

  const canvas = {
    width: 0,
    height: 0,
    style: {},
    listeners: new Map(),
    getContext() {
      return {
        drawImage() {},
      }
    },
    captureStream() {
      return {}
    },
    addEventListener(name, fn) {
      this.listeners.set(name, fn)
    },
    removeEventListener(name) {
      this.listeners.delete(name)
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 100, height: 100 }
    },
    toBlob() {},
  }
  const img = { style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) }
  const domNodes = { canvas, img }

  function attachRefs(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) attachRefs(child)
      return
    }
    const ref = node.props && node.props.ref
    if (ref && typeof ref === 'object' && 'current' in ref) {
      ref.current = domNodes[node.type] || { style: {}, addEventListener() {}, removeEventListener() {} }
    }
    const children = node.props && node.props.children
    if (children) attachRefs(children)
  }

  const React = {
    createElement(type, elementProps, ...children) {
      return { type, props: { ...(elementProps || {}), children } }
    },
    useRef(initial) {
      const i = hookIndex++
      if (!hooks[i]) hooks[i] = { kind: 'ref', current: initial }
      return hooks[i]
    },
    useState(initial) {
      const i = hookIndex++
      if (!hooks[i]) {
        hooks[i] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
      }
      const entry = hooks[i]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(entry.value) : next
        if (Object.is(value, entry.value)) return
        entry.value = value
        scheduleRender()
      }
      return [entry.value, setState]
    },
    useCallback(fn) {
      const i = hookIndex++
      if (!hooks[i]) hooks[i] = { kind: 'callback' }
      hooks[i].fn = fn
      return fn
    },
    useEffect(fn, deps) {
      const i = hookIndex++
      let entry = hooks[i]
      if (!entry) {
        entry = { kind: 'effect', deps: null, cleanup: null, fn: null }
        hooks[i] = entry
      }
      const changed =
        !entry.deps ||
        !deps ||
        deps.length !== entry.deps.length ||
        deps.some((value, index) => !Object.is(value, entry.deps[index]))
      if (changed) {
        entry.deps = deps ? [...deps] : null
        entry.fn = fn
        pendingEffects.push(entry)
      }
    },
  }

  function scheduleRender() {
    if (!mounted || scheduled || rendering) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (mounted) render()
    })
  }

  function render() {
    if (!mounted || rendering) return
    rendering = true
    hookIndex = 0
    pendingEffects = []
    tree = component(props)
    attachRefs(tree)
    rendering = false
    for (const hook of pendingEffects.splice(0)) {
      if (typeof hook.cleanup === 'function') {
        try {
          hook.cleanup()
        } catch {
          /* ignore */
        }
      }
      const cleanup = hook.fn()
      hook.cleanup = typeof cleanup === 'function' ? cleanup : null
    }
    if (scheduled) {
      scheduled = false
      render()
    }
  }

  function mount(comp, initialProps) {
    component = comp
    props = initialProps
    mounted = true
    render()
}

  function unmount() {
    mounted = false
    for (const hook of hooks) {
      if (hook && typeof hook.cleanup === 'function') {
        try {
          hook.cleanup()
        } catch {
          /* ignore */
        }
      }
    }
  }

  function texts() {
    const out = []
    const walk = (node) => {
      if (node === null || node === undefined || node === false) return
      if (typeof node === 'string' || typeof node === 'number') {
        out.push(String(node))
        return
      }
      if (Array.isArray(node)) {
        for (const child of node) walk(child)
        return
      }
      if (typeof node === 'object' && node.props) walk(node.props.children)
    }
    walk(tree)
    return out
  }

  return { React, mount, unmount, texts }
}

function loadClientForStream() {
  const harness = createHarness()
  const store = new Map()
  const localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  }
  const sessionStorage = { ...localStorage }
  const documentListeners = new Map()
  const windowListeners = new Map()
  const document = {
    visibilityState: 'visible',
    hasFocus: () => true,
    addEventListener(name, fn) {
      documentListeners.set(name, fn)
    },
    removeEventListener(name) {
      documentListeners.delete(name)
    },
    createElement: () => ({ click() {}, remove() {} }),
    body: { appendChild() {} },
  }
  const window = {
    __ModuleLoader__: {
      load(loaded) {
        spec = loaded
      },
    },
    addEventListener(name, fn) {
      windowListeners.set(name, fn)
    },
    removeEventListener(name) {
      windowListeners.delete(name)
    },
  }
  let spec = null

  class FakeVideoDecoder {
    static instances = []
    constructor(init) {
      this.init = init
      this.state = 'unconfigured'
      this.decodeQueueSize = 0
      this.chunks = []
      FakeVideoDecoder.instances.push(this)
    }
    configure(config) {
      this.config = config
      this.state = 'configured'
    }
    decode(chunk) {
      this.chunks.push(chunk)
    }
    close() {
      this.state = 'closed'
    }
    emitError(message = 'Decoder failure') {
      if (typeof this.init.error === 'function') this.init.error(new Error(message))
    }
    emitFrame() {
      if (typeof this.init.output === 'function') {
        this.init.output({ displayWidth: 100, displayHeight: 100, close() {} })
      }
    }
  }

  class FakeEncodedVideoChunk {
    constructor(init) {
      this.init = init
    }
  }

  class FakeWebSocket {
    static instances = []
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      FakeWebSocket.instances.push(this)
    }
    send(data) {
      this.sent.push(data)
    }
    close(code = 1000, reason = '') {
      this.readyState = 3
      if (this.onclose) this.onclose({ code, reason })
    }
    open() {
      this.readyState = 1
      if (this.onopen) this.onopen({})
    }
    emit(data) {
      if (this.onmessage) this.onmessage({ data })
    }
  }

  const context = {
    window,
    document,
    location: { search: '', protocol: 'http:', host: '127.0.0.1:45731' },
    sessionStorage,
    localStorage,
    URLSearchParams,
    fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }),
    WebSocket: FakeWebSocket,
    VideoDecoder: FakeVideoDecoder,
    EncodedVideoChunk: FakeEncodedVideoChunk,
    performance: { now: () => Date.now() },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
  }
  context.globalThis = context
  vm.createContext(context)
  vm.runInNewContext(clientSource, context, { filename: 'lib/client.js' })
  assert.ok(spec, 'client chunk 应调用 __ModuleLoader__.load')
  const exports = spec.factory((name) => {
    if (name === 'react') return harness.React
    return {}
  })
  return { exports, context, harness, FakeWebSocket, FakeVideoDecoder }
}

function keyFrame() {
  return new Uint8Array([
    1,
    0, 0, 0, 1, 0x67, 0x42, 0xe0, 0x1e,
    0, 0, 0, 1, 0x68, 0xce, 0x3c, 0x80,
    0, 0, 0, 1, 0x65, 0x88, 0x84, 0x21,
  ])
}

test('scrcpy 解码器错误自愈：画面恢复后 mode 回到 live、提示消失', async () => {
  const { exports, context, harness, FakeWebSocket, FakeVideoDecoder } = loadClientForStream()
  harness.mount(exports.ScreenView, {
    online: true,
    serial: 'fake-serial',
    displayId: 0,
    leftOnly: false,
    uxr: true,
    sessionKey: 's1',
  })
  try {
    await waitFor(() => FakeWebSocket.instances.some((ws) => ws.url.includes('/remote/stream')))
    const stream = FakeWebSocket.instances.find((ws) => ws.url.includes('/remote/stream'))
    stream.open()
    stream.emit(JSON.stringify({ type: 'config', codec: 'h264', width: 100, height: 100, cropped: false }))
    await waitFor(
      () =>
        !harness.texts().some((text) => text.includes('流断开') || text.includes('正在建立 scrcpy 流')),
      1000,
      'config 后应 live 隐藏占位',
    )
    stream.emit(keyFrame())
    await waitFor(() => FakeVideoDecoder.instances.length === 1)
    const firstDecoder = FakeVideoDecoder.instances[0]
    assert.equal(firstDecoder.state, 'configured')
    assert.equal(firstDecoder.chunks.length, 1, '关键帧应送入 VideoDecoder.decode')
    firstDecoder.emitFrame()
    assert.equal(harness.texts().some((text) => text.includes('流断开')), false, '正常播放不应显示流断开')

    // 真实 decoder error 回调（当前 bug 路径）
    firstDecoder.emitError('simulated decoder failure')
    await waitFor(() => harness.texts().some((text) => text.includes('流断开')), 1000, '错误后应进入断开/重建态')
    assert.equal(firstDecoder.state, 'closed', '错误后旧 decoder 必须关闭')
    assert.ok(
      harness.texts().some((text) => text.includes('解码失败，正在重建')),
      '错误提示应先出现',
    )
    // 旧 decoder 迟到输出不得恢复/覆盖 error 状态
    firstDecoder.emitFrame()
    await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(harness.texts().some((text) => text.includes('流断开')), true, '旧 decoder 迟到帧不得清掉 error')

    // 下一个关键帧重建 decoder 并出帧 → 画面恢复，UI 必须恢复 live 并清掉提示
    stream.emit(keyFrame())
    await waitFor(() => FakeVideoDecoder.instances.length === 2)
    const secondDecoder = FakeVideoDecoder.instances[1]
    secondDecoder.emitFrame()
    await waitFor(() => !harness.texts().some((text) => text.includes('流断开')), 1500, '自愈后应恢复 live/隐藏流断开')
    assert.equal(
      harness.texts().some((text) => text.includes('解码失败，正在重建')),
      false,
      '自愈后错误提示必须消失',
    )

    // 第二次真实 decoder error → 再次关键帧自愈
    secondDecoder.emitError('second decoder failure')
    await waitFor(() => harness.texts().some((text) => text.includes('流断开')), 1000, '第二次错误应再次进入重建态')
    stream.emit(keyFrame())
    await waitFor(() => FakeVideoDecoder.instances.length === 3)
    FakeVideoDecoder.instances[2].emitFrame()
    await waitFor(() => !harness.texts().some((text) => text.includes('流断开')), 1500, '第二次应自愈恢复')

    // 现有验证钩子 __rokidForceDecoderError 也要走错误→自愈闭环
    assert.equal(typeof context.__rokidForceDecoderError, 'function')
    context.__rokidForceDecoderError()
    await waitFor(() => harness.texts().some((text) => text.includes('流断开')), 1000, '钩子应触发 decoder error UI')
    stream.emit(keyFrame())
    await waitFor(() => FakeVideoDecoder.instances.length === 4)
    FakeVideoDecoder.instances[3].emitFrame()
    await waitFor(() => !harness.texts().some((text) => text.includes('流断开')), 1500, '钩子注入后应自愈恢复')
  } finally {
    harness.unmount()
  }
})


test('scrcpy 解码器恢复窗口内收到 evicted：迟到输出不得把 UI 覆盖回 live', async () => {
  const { exports, context, harness, FakeWebSocket, FakeVideoDecoder } = loadClientForStream()
  harness.mount(exports.ScreenView, {
    online: true,
    serial: 'fake-serial',
    displayId: 0,
    leftOnly: false,
    uxr: true,
    sessionKey: 's2',
  })
  try {
    await waitFor(() => FakeWebSocket.instances.some((ws) => ws.url.includes('/remote/stream')))
    const stream = FakeWebSocket.instances.find((ws) => ws.url.includes('/remote/stream'))
    stream.open()
    stream.emit(JSON.stringify({ type: 'config', codec: 'h264', width: 100, height: 100, cropped: false }))
    stream.emit(keyFrame())
    await waitFor(() => FakeVideoDecoder.instances.length === 1)
    FakeVideoDecoder.instances[0].emitFrame()

    // 进入 decoder error 重建态，并已拿到新 decoder（尚未输出首帧）
    context.__rokidForceDecoderError()
    await waitFor(() => harness.texts().some((text) => text.includes('流断开')))
    stream.emit(keyFrame())
    await waitFor(() => FakeVideoDecoder.instances.length === 2)
    const recoveringDecoder = FakeVideoDecoder.instances[1]

    // 恢复窗口内服务端通知本窗口被接管（evicted）
    stream.emit(JSON.stringify({ type: 'end', reason: 'evicted' }))
    await waitFor(() => harness.texts().some((text) => text.includes('其他窗口已接管画面')))
    // 迟到的恢复帧不得把 idle/evicted 覆盖成 live 或清掉被接管提示
    recoveringDecoder.emitFrame()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(
      harness.texts().some((text) => text.includes('其他窗口已接管画面')),
      '迟到 decoder 输出不得清除 evicted 提示',
    )
  } finally {
    harness.unmount()
  }
})
