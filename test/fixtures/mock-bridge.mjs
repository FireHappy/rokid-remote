#!/usr/bin/env node
// 测试用假 UXR Test Bridge：实现 docs/bridge-protocol.md 的两个端点，用来离线验证
// 插件的参数校验、错误码映射、面板状态推导，不依赖真机与 Unity。
//
// 用法（测试内直接调用）：
//   const bridge = await startMockBridge({ handlers: { 'sdk.state': () => ({ ok: true, data: {...} }) } })
//   bridge.port / bridge.calls / await bridge.close()
//
// 覆盖能力：
//   handlers[tool](args, ctx) → 返回 { ok, state?, data?, error? }；缺省按内置行为应答
//   failOn[tool] = { code, message, status }  → 返回错误（status 默认 400）
//   delayMs[tool] / delayMs['*']              → 延迟应答（测超时）
//   calls: [{ tool, args, protocol }]         → 记录每次调用

import http from 'node:http'
import { pathToFileURL } from 'node:url'

const DEFAULT_TOOLS = [
  'test_mode.enable',
  'test_mode.disable',
  'test_mode.reset',
  'viewer.set_pose',
  'viewer.reset',
  'input.move_delta',
  'input.press',
  'input.release',
  'sdk.state',
]

const DEFAULT_HANDLERS = {
  'test_mode.enable': () => ({ ok: true, state: { testMode: true } }),
  'test_mode.disable': () => ({ ok: true, state: { testMode: false } }),
  'test_mode.reset': () => ({ ok: true, state: { testMode: false } }),
  'viewer.set_pose': (args) => ({ ok: true, state: { viewer: args } }),
  'viewer.reset': () => ({ ok: true, state: { viewer: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 } } }),
  'input.move_delta': (args) => ({ ok: true, data: { moved: args } }),
  'input.press': (args) => ({ ok: true, data: { button: args.button, pressed: true } }),
  'input.release': (args) => ({ ok: true, data: { button: args.button, pressed: false } }),
  'sdk.state': () => ({
    ok: true,
    data: {
      module: 'uxr-test-bridge',
      testMode: true,
      viewer: { x: 0, y: 1.6, z: -2, yaw: 0, pitch: 0 },
      slam: 'tracking',
      ray: { hover: null, selected: null },
    },
  }),
}

const readBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })

export function startMockBridge(options = {}) {
  const handlers = { ...DEFAULT_HANDLERS, ...(options.handlers || {}) }
  const failOn = options.failOn || {}
  const delayMs = options.delayMs || {}
  const calls = []
  const tools = options.tools || DEFAULT_TOOLS

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const send = (status, payload) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(payload))
    }

    if (pathname === '/orbit/health') {
      return send(200, {
        ok: true,
        app: 'orbit-test-bridge',
        version: '1.2.3',
        protocol: Number(options.protocol) || 1,
        tools,
        device: { serial: 'fake-serial', displayId: 2 },
      })
    }

    if (pathname !== '/orbit/tool') return send(404, { ok: false, error: { code: 'not-found' } })
    if (req.method !== 'POST') return send(405, { ok: false, error: { code: 'method-error' } })

    let body = {}
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      body = {}
    }
    const tool = String(body.tool || '')
    calls.push({ tool, args: body.args || {}, protocol: body.protocol })

    const failure = failOn[tool]
    if (failure) {
      return send(failure.status || 400, { ok: false, tool, error: { code: failure.code, message: failure.message } })
    }

    const delay = Number(delayMs[tool] || delayMs['*'] || 0)
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))

    const handler = handlers[tool]
    if (!handler) {
      return send(404, { ok: false, tool, error: { code: 'bridge-bad-tool', message: 'unknown tool ' + tool } })
    }
    const result = (await handler(body.args || {}, { tool, calls })) || {}
    return send(200, { tool, ...result })
  })

  return new Promise((resolve) => {
    server.listen(Number(options.port) || 0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        calls,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}

// 直接运行 = 本机假桥，供侧栏面板手测（不依赖真机/Unity）：
//   node test/fixtures/mock-bridge.mjs 47654
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2]) || 47654
  const bridge = await startMockBridge({ port })
  console.log(`mock UXR Test Bridge: http://127.0.0.1:${bridge.port}`)
  console.log('面板填端口后点「桥接」→ 状态应变「就绪 · v1.2.3」')
}
