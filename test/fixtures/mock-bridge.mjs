#!/usr/bin/env node
// 测试用假 UXR 控制服务（WebSocket）：模拟 SDK 内 RokidRemote 服务的协议，
// 用来离线验证插件的参数校验、错误码映射、面板状态推导，不依赖真机与 Unity。
//
// 用法（测试内直接调用）：
//   const bridge = await startMockBridge({ handlers: { 'sdk.state': (args) => ({ ok: true, data: {...} }) } })
//   bridge.port / bridge.calls / await bridge.close()
//
// 覆盖能力：
//   handlers[tool](args, ctx) → 返回 { ok, state?, data?, code?, message? }；缺省按内置行为应答
//   failOn[tool] = { code, message }          → 返回错误
//   delayMs[tool] / delayMs['*']              → 延迟应答（测超时）
//   calls: [{ tool, args }]                   → 记录每次调用
//
// 协议与 SDK 侧一致：请求 {"tool","args"}，响应 {"ok","tool","state"?,"data"?,"code"?,"message"?}，
// state/data 都是 JSON 字符串。

import { pathToFileURL } from 'node:url'

import { startWsServer } from '../../src/ws.js'

const DEFAULT_TOOLS = [
  'test_mode.enable',
  'test_mode.disable',
  'test_mode.reset',
  'viewer.set_pose',
  'viewer.reset',
  'input.activate',
  'input.deactivate',
  'input.pointer',
  'input.hover',
  'input.click_down',
  'input.click_up',
  'input.scroll',
  'input.press',
  'input.release',
  'sdk.state',
  'sdk.health',
  'camera.attach',
  'camera.detach',
  'camera.set_pose',
]

const DEFAULT_HANDLERS = {
  'test_mode.enable': () => ({ ok: true, state: { testMode: true } }),
  'test_mode.disable': () => ({ ok: true, state: { testMode: false } }),
  'test_mode.reset': () => ({ ok: true, state: { testMode: false } }),
  'viewer.set_pose': (args) => ({ ok: true, state: { viewer: args } }),
  'viewer.reset': () => ({ ok: true, state: { viewer: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 } } }),
  'input.activate': () => ({ ok: true, data: { mouseActive: true } }),
  'input.deactivate': () => ({ ok: true, data: { mouseActive: false } }),
  'input.pointer': (args) => ({ ok: true, data: { pointed: args } }),
  'input.hover': (args) => ({ ok: true, data: { moved: args } }),
  'input.click_down': () => ({ ok: true, data: { mouseHeld: true } }),
  'input.click_up': () => ({ ok: true, data: { mouseHeld: false } }),
  'input.scroll': (args) => ({ ok: true, data: { scroll: args } }),
  'input.press': () => ({ ok: true, data: { mouseHeld: true } }),
  'input.release': () => ({ ok: true, data: { mouseHeld: false } }),
  'sdk.state': () => ({
    ok: true,
    data: {
      module: 'uxr-test-bridge',
      attached: true,
      testMode: true,
      x: 0,
      y: 1.6,
      z: -2,
      yaw: 0,
      pitch: 0,
      roll: 0,
    },
  }),
  'camera.attach': () => ({ ok: true, state: { attached: true, x: 0, y: 0, z: 0 } }),
  'camera.detach': () => ({ ok: true, state: { attached: false } }),
  'camera.set_pose': (args) => ({ ok: true, state: { attached: true, ...args } }),
}

export function startMockBridge(options = {}) {
  const handlers = { ...DEFAULT_HANDLERS, ...(options.handlers || {}) }
  const failOn = options.failOn || {}
  const delayMs = options.delayMs || {}
  const calls = []
  const tools = options.tools || DEFAULT_TOOLS
  const protocol = Number(options.protocol) || 1

  const onText = async (text) => {
    let body = {}
    try {
      body = JSON.parse(text)
    } catch {
      body = {}
    }

    let args = {}
    try {
      args = body.args ? JSON.parse(body.args) : {}
    } catch {
      args = body.args
    }

    const tool = String(body.tool || '')
    calls.push({ tool, args })

    const delay = Number(delayMs[tool] || delayMs['*'] || 0)
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))

    const failure = failOn[tool]
    if (failure) {
      return JSON.stringify({ ok: false, tool, code: failure.code, message: failure.message })
    }

    if (tool === 'sdk.health') {
      return JSON.stringify({
        ok: true,
        tool,
        data: JSON.stringify({
          ok: true,
          app: 'rokid-remote-test-bridge',
          version: '1.2.3',
          protocol,
          tools,
        }),
      })
    }

    const handler = handlers[tool]
    if (!handler) {
      return JSON.stringify({ ok: false, tool, code: 'bridge-bad-tool', message: `unknown tool ${tool}` })
    }

    const result = (await handler(args, { tool, calls })) || {}
    const payload = { ok: result.ok !== false, tool }
    if (result.state !== undefined) {
      payload.state = typeof result.state === 'string' ? result.state : JSON.stringify(result.state)
    }
    if (result.data !== undefined) {
      payload.data = typeof result.data === 'string' ? result.data : JSON.stringify(result.data)
    }
    if (result.code) payload.code = result.code
    if (result.message) payload.message = result.message
    return JSON.stringify(payload)
  }

  return startWsServer({ port: Number(options.port) || 0, onText }).then((server) => ({
    port: server.port,
    calls,
    close: server.close,
  }))
}

// 直接运行 = 本机假桥，供手测（不依赖真机/Unity）：
//   node test/fixtures/mock-bridge.mjs 47654
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2]) || 47654
  const bridge = await startMockBridge({ port })
  console.log(`mock UXR Control Bridge: ws://127.0.0.1:${bridge.port}`)
  console.log('可用工具：sdk.health / sdk.state / camera.attach / camera.detach / camera.set_pose / viewer.*')
}
