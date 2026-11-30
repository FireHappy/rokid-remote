// Rokid Remote —— UXR 测试桥（SDK 侧测试模式的本地通道）
//
// 目标链路：插件 → 本机 loopback（adb forward）→ 目标 app 的 Test Bridge → UXR SDK 测试模式
//   test_mode.enable / disable / reset
//   viewer.set_pose / reset
//   input.move_delta / press / release
//   sdk.state
//
// 协议（SDK 侧 RokidRemote 服务实现，见 docs/bridge-protocol.md）：
//   WebSocket ws://127.0.0.1:<port>（adb forward 到设备上同一端口）
//   请求：{"tool":"camera.set_pose","args":"{\"x\":0,\"y\":0,\"z\":-2}"}  ← args 是 JSON 字符串
//   响应：{"ok":true,"tool":"camera.set_pose","state":"{...}"}
//        {"ok":false,"tool":"input.press","code":"input-unsupported","message":"..."}
//
// 端口来源：ROKID_REMOTE_BRIDGE_PORT（env）> ~/.rokid-remote/config.json 的 bridgePort；都没有 = 未接入。
// 转发：connect 时执行 `adb forward tcp:<port> tcp:<remotePort>`，disconnect 时 `--remove`。
// 未接入 / 不可达时返回结构化错误（bridge-not-configured / bridge-no-listener /
// bridge-unreachable / bridge-timeout），由服务端路由原样透传，前端据此显示状态，不阻塞面板其它功能。

import net from 'node:net'

import { adbRaw, readConfig } from './device.js'
import { openWsClient } from './ws.js'

export const DEFAULT_BRIDGE_PORT = 47654
export const BRIDGE_PROTOCOL = 1

/**
 * 允许转发的工具及参数约束。
 * args: true 表示可选，'number' / 'string' 表示类型；required 为必填项。
 */
export const BRIDGE_TOOLS = {
  'test_mode.enable': { desc: '开启 UXR 测试模式（输入链路锁定为鼠标）', args: {}, required: [] },
  'test_mode.disable': { desc: '关闭 UXR 测试模式，恢复自动输入切换', args: {}, required: [] },
  'test_mode.reset': { desc: '复位测试模式（关闭并清空测试位姿）', args: {}, required: [] },
  'viewer.set_pose': {
    desc: '设置相机父级（ViewerRoot）位姿：位置 + yaw/pitch',
    args: { x: 'number', y: 'number', z: 'number', yaw: 'number', pitch: 'number' },
    required: ['x', 'y', 'z'],
  },
  'viewer.reset': { desc: '相机父级位姿归零', args: {}, required: [] },
  'input.activate': { desc: '把交互切到 SDK 自带的 Mouse 模块', args: {}, required: [] },
  'input.pointer': { desc: '注入画面坐标（0..1，左上原点），鼠标射线直接指向该位置（编辑器式）', args: { x: 'number', y: 'number' }, required: ['x', 'y'] },
  'input.hover': { desc: '注入鼠标移动增量（像素），驱动 Mouse 射线转动', args: { dx: 'number', dy: 'number' }, required: ['dx', 'dy'] },
  'input.deactivate': { desc: '释放远程鼠标交互，切回接管前的交互模块', args: {}, required: [] },
  'input.click_down': { desc: '按下鼠标左键（射线选中）', args: {}, required: [] },
  'input.click_up': { desc: '抬起鼠标左键', args: {}, required: [] },
  'input.scroll': { desc: '注入滚轮增量', args: { dy: 'number' }, required: ['dy'] },
  'input.press': { desc: '按下鼠标左键（兼容别名）', args: {}, required: [] },
  'input.release': { desc: '抬起鼠标左键（兼容别名）', args: {}, required: [] },
  'sdk.state': { desc: '读取 SDK 与相机控制器状态', args: {}, required: [] },
  'sdk.health': { desc: '探活：返回 app/version/protocol/tools', args: {}, required: [] },
  'camera.attach': { desc: '激活相机控制器：相机挂到控制器 TSF 下（TSF 初始位姿为原点）', args: {}, required: [] },
  'camera.detach': { desc: '解除相机接管，相机还原到原父级与局部 pose', args: {}, required: [] },
  'cursor.visible': { desc: '显示/隐藏设备端鼠标光标（SDK MouseCursorVisual）', args: { visible: 'boolean' }, required: ['visible'] },
  'cursor.list': { desc: '列出设备端交互器与光标状态（排障用）', args: {}, required: [] },
  'camera.set_pose': {
    desc: '设置相机控制器 TSF 位姿（米 / 度）；未接管时先自动接管',
    args: { x: 'number', y: 'number', z: 'number', yaw: 'number', pitch: 'number', roll: 'number' },
    required: ['x', 'y', 'z'],
  },
}

export function toolNames() {
  return Object.keys(BRIDGE_TOOLS)
}

/** 桥地址（ws://host:port，端口经 adb forward 映射到设备） */
export function bridgeBaseUrl(port, host) {
  const p = Number(port) || DEFAULT_BRIDGE_PORT
  const h = host || process.env.ROKID_REMOTE_BRIDGE_HOST || '127.0.0.1'
  return `ws://${h}:${p}`
}

/** 把响应里的 JSON 字符串字段解析成对象（失败时原样返回）。 */
function parseJsonField(value) {
  if (typeof value !== 'string' || !value) return value === '' ? null : value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/**
 * 解析桥目标：env 优先，其次配置文件。
 * @returns {Promise<{port:number|null, remotePort:number|null, host:string, source:'env'|'config'|null,
 *   configured:boolean, serial:string|null}>}
 */
export async function resolveBridgeTarget(conf) {
  const config = conf || (await readConfig())
  const envPort = Number(process.env.ROKID_REMOTE_BRIDGE_PORT) || 0
  const confPort = Number(config.bridgePort) || 0
  const port = envPort || confPort || 0
  const remotePort =
    Number(process.env.ROKID_REMOTE_BRIDGE_REMOTE_PORT) || Number(config.bridgeRemotePort) || port || 0
  const source = envPort ? 'env' : confPort ? 'config' : null
  return {
    port: port || null,
    remotePort: remotePort || null,
    host: process.env.ROKID_REMOTE_BRIDGE_HOST || '127.0.0.1',
    source,
    configured: Boolean(port),
    serial: config.serial || null,
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 校验工具名与参数；返回清洗后的 args（只保留声明过的键）。
 * @returns {{ok:boolean, code?:string, message?:string, args?:object}}
 */
export function validateToolArgs(tool, args) {
  const spec = Object.hasOwn(BRIDGE_TOOLS, tool) ? BRIDGE_TOOLS[tool] : null
  if (!spec) {
    return {
      ok: false,
      code: 'bridge-bad-tool',
      message: `未知测试桥工具：${tool}（可用：${toolNames().join(', ')}）`,
    }
  }
  if (args !== undefined && args !== null && !isPlainObject(args)) {
    return { ok: false, code: 'bridge-bad-args', message: 'args 必须是对象' }
  }
  const input = args || {}
  const clean = {}
  for (const [key, type] of Object.entries(spec.args)) {
    const value = input[key]
    if (value === undefined || value === null) {
      if (spec.required.includes(key)) {
        return { ok: false, code: 'bridge-bad-args', message: `缺少参数：${key}` }
      }
      continue
    }
    if (type === 'number') {
      const num = Number(value)
      if (!Number.isFinite(num)) {
        return { ok: false, code: 'bridge-bad-args', message: `参数 ${key} 必须是数字` }
      }
      clean[key] = num
    } else if (type === 'string') {
      const text = String(value)
      if (!text) {
        return { ok: false, code: 'bridge-bad-args', message: `参数 ${key} 不能为空` }
      }
      clean[key] = text
    }
  }
  return { ok: true, args: clean }
}

/** 控制通道的常驻连接池：避免每条指令都重新握手（一次握手约 100–200ms）。 */
const clientPool = new Map()

function poolKey(target) {
  return `${target.host}:${target.port}`
}

async function acquireClient(target, timeoutMs) {
  const key = poolKey(target)
  let entry = clientPool.get(key)
  if (entry) {
    if (entry.connecting) {
      try {
        await entry.connecting
      } catch {
        /* 下面统一重连 */
      }
    }
    if (entry.conn) return entry
    clientPool.delete(key)
  }
  entry = { key, conn: null, connecting: null, chain: Promise.resolve() }
  entry.connecting = openWsClient(target.port, { host: target.host, timeoutMs })
  clientPool.set(key, entry)
  try {
    entry.conn = await entry.connecting
  } catch (error) {
    clientPool.delete(key)
    throw error
  } finally {
    entry.connecting = null
  }
  return entry
}

function dropClient(entry) {
  if (!entry) return
  if (clientPool.get(entry.key) === entry) clientPool.delete(entry.key)
  try {
    if (entry.conn) entry.conn.close()
  } catch {
    /* ignore */
  }
}

/** 同一条连接上按顺序发请求：服务端按到达顺序回包，串行化才能一一对应。 */
function requestOnClient(entry, text, timeoutMs) {
  const previous = entry.chain || Promise.resolve()
  let release
  entry.chain = new Promise((resolve) => {
    release = resolve
  })
  return (async () => {
    await previous
    try {
      entry.conn.send(text)
      return await entry.conn.next(timeoutMs)
    } finally {
      release()
    }
  })()
}

/** 主动清空常驻连接（桥断开 / 端口变更 / 插件卸载时调用） */
export function resetBridgeClients() {
  for (const entry of [...clientPool.values()]) dropClient(entry)
  clientPool.clear()
}

/** 探活：WebSocket 发 sdk.health；不可达时返回 {reachable:false, error}，不抛异常 */
export async function bridgeHealth(port, timeoutMs = 1200) {
  let conn = null
  try {
    conn = await openWsClient(port, { timeoutMs })
    conn.send(JSON.stringify({ tool: 'sdk.health', args: '{}' }))
    const text = await conn.next(timeoutMs)
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      return { reachable: false, error: 'health 返回不是 JSON' }
    }
    if (!payload || payload.ok !== true) {
      return { reachable: false, error: (payload && payload.message) || 'health 返回失败' }
    }
    const data = parseJsonField(payload.data)
    return { reachable: true, ...(data && typeof data === 'object' ? data : {}) }
  } catch (error) {
    const timeout = error instanceof Error && (error.code === 'bridge-timeout' || error.name === 'AbortError')
    return {
      reachable: false,
      code: timeout ? 'bridge-timeout' : 'bridge-unreachable',
      error: timeout ? '测试桥探活超时' : error instanceof Error ? error.message : String(error),
    }
  } finally {
    if (conn) conn.close()
  }
}

/** 快速探测本机端口是否有监听：open / refused / timeout / error。 */
function probeTcp(host, port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish('open'))
    socket.once('timeout', () => finish('timeout'))
    socket.once('error', (error) => {
      finish(error && error.code === 'ECONNREFUSED' ? 'refused' : 'error')
    })
  })
}

/**
 * 调用测试桥工具（参数校验 → 未配置拦截 → WebSocket 请求 → 归一化返回）。
 * @param {string} tool
 * @param {object} args
 * @param {{timeoutMs?:number, target?:object}} opts
 */
export async function callBridge(tool, args = {}, opts = {}) {
  const checked = validateToolArgs(tool, args)
  if (!checked.ok) return { ok: false, tool, code: checked.code, message: checked.message }

  const target = opts.target || (await resolveBridgeTarget())
  if (!target.configured) {
    return {
      ok: false,
      tool,
      code: 'bridge-not-configured',
      message: 'UXR 控制服务未接入：先在面板填端口并点「桥接」（adb forward），或设置 ROKID_REMOTE_BRIDGE_PORT',
    }
  }

  const timeoutMs = Number(opts.timeoutMs) || 5000
  let entry = null
  try {
    entry = await acquireClient(target, timeoutMs)
    const text = await requestOnClient(entry, JSON.stringify({ tool, args: JSON.stringify(checked.args) }), timeoutMs)
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = null
    }
    if (!payload || typeof payload !== 'object') {
      return { ok: false, tool, code: 'bridge-bad-response', message: `桥返回无法解析：${String(text || '').slice(0, 120)}` }
    }
    if (payload.ok === false) {
      return {
        ok: false,
        tool,
        code: payload.code || 'bridge-error',
        message: payload.message || '桥返回失败',
        data: parseJsonField(payload.data),
      }
    }
    return { ...payload, ok: true, tool: payload.tool || tool, state: parseJsonField(payload.state), data: parseJsonField(payload.data) }
  } catch (error) {
    // 连接可能已错位（超时后迟到的回包会污染后续请求），直接丢弃重连。
    dropClient(entry)
    const timeout = error instanceof Error && (error.code === 'bridge-timeout' || error.name === 'AbortError')
    if (timeout) {
      return { ok: false, tool, code: 'bridge-timeout', message: `桥调用超时（${timeoutMs}ms）` }
    }
    // 区分「设备端没监听」与「转发/网络问题」：前者=app 没跑桥，后者=adb forward 失效。
    const probe = await probeTcp(target.host || '127.0.0.1', target.port)
    if (probe === 'refused') {
      return {
        ok: false,
        tool,
        code: 'bridge-no-listener',
        message: `设备端 ${target.port} 端口没有监听：目标 app 未启用 RokidRemote 桥接服务（或该版本不含该模块）`,
      }
    }
    if (probe === 'timeout') {
      return {
        ok: false,
        tool,
        code: 'bridge-unreachable',
        message: `连接 ${target.host || '127.0.0.1'}:${target.port} 超时：adb forward 可能失效`,
      }
    }
    return {
      ok: false,
      tool,
      code: 'bridge-unreachable',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 解析 `adb forward --list`：`<serial> tcp:47654 tcp:47654` / `... localabstract:xxx` */
export function parseForwardList(text) {
  const rows = []
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().match(/^(\S+)\s+(tcp|localabstract|localreserved|localfilesystem):(\S+)\s+(tcp|localabstract|localreserved|localfilesystem):(\S+)$/)
    if (!m) continue
    rows.push({
      serial: m[1],
      localKind: m[2],
      local: m[3],
      remoteKind: m[4],
      remote: m[5],
      localPort: m[2] === 'tcp' ? Number(m[3]) : null,
    })
  }
  return rows
}

/** 当前转发列表（失败返回 []） */
export async function listForwards(serial) {
  try {
    const out = await adbRaw(['forward', '--list'], { serial: serial || undefined, timeout: 8000 })
    return parseForwardList(out)
  } catch {
    return []
  }
}

/**
 * 建立 `tcp:<port> → tcp:<remotePort>` 转发。
 * @returns {Promise<{ok:boolean, port:number, remotePort:number, output?:string, code?:string, message?:string}>}
 */
export async function bridgeForward({ port, remotePort, serial }) {
  const local = Number(port)
  const remote = Number(remotePort) || local
  if (!Number.isInteger(local) || local <= 0 || local > 65535) {
    return { ok: false, code: 'bad-port', message: '桥端口必须是 1..65535 的整数' }
  }
  if (!Number.isInteger(remote) || remote <= 0 || remote > 65535) {
    return { ok: false, code: 'bad-port', message: '设备侧端口必须是 1..65535 的整数' }
  }
  try {
    const out = await adbRaw(['forward', `tcp:${local}`, `tcp:${remote}`], {
      serial: serial || undefined,
      timeout: 8000,
    })
    return { ok: true, port: local, remotePort: remote, output: String(out).trim() }
  } catch (error) {
    return {
      ok: false,
      code: 'forward-failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 拆除端口转发（忽略不存在的情况） */
export async function bridgeUnforward({ port, serial }) {
  const local = Number(port)
  if (!Number.isInteger(local) || local <= 0) {
    return { ok: false, code: 'bad-port', message: '桥端口不合法' }
  }
  try {
    const out = await adbRaw(['forward', '--remove', `tcp:${local}`], {
      serial: serial || undefined,
      timeout: 8000,
    })
    return { ok: true, port: local, output: String(out).trim() }
  } catch (error) {
    return {
      ok: false,
      code: 'unforward-failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 汇总桥状态（供 /remote/state 与面板使用）：
 * { configured, port, remotePort, source, forwarded, reachable, health, error }
 */
export async function bridgeStatus(opts = {}) {
  const target = opts.target || (await resolveBridgeTarget(opts.config))
  if (!target.configured) {
    return {
      configured: false,
      port: null,
      remotePort: null,
      source: null,
      forwarded: false,
      reachable: false,
      health: null,
      error: null,
    }
  }
  const forwards = await listForwards(target.serial)
  const forwarded = forwards.some((item) => item.localPort === target.port)
  const base = {
    configured: true,
    port: target.port,
    remotePort: target.remotePort,
    source: target.source,
    forwarded,
    reachable: false,
    health: null,
    error: null,
  }
  if (!forwarded || opts.probe === false) {
    return { ...base, error: forwarded ? null : 'forward-not-established' }
  }
  const health = await bridgeHealth(target.port, opts.timeoutMs)
  if (!health.reachable) {
    return { ...base, reachable: false, error: health.error || 'bridge-unreachable', code: health.code }
  }
  return {
    ...base,
    reachable: true,
    health: {
      app: health.app || '',
      version: health.version || '',
      protocol: Number(health.protocol) || null,
      tools: Array.isArray(health.tools) ? health.tools : [],
      device: health.device || null,
    },
  }
}
