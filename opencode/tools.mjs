// Rokid Remote —— OpenCode agent 工具
//
// 工具全部代理到本机 Web 宿主（lib/local-host.js）的 /remote/* 与 /remote/command/* 路由，
// 与面板 UI 共用同一条设备/桥/命令中心链路，不重复实现业务逻辑。

import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const COMMAND_PREFIX = '/remote/command'

function pick(source, keys) {
  const out = {}
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) out[key] = source[key]
  }
  return out
}

function queryString(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

function describeError(json, text, status) {
  if (json && json.error && typeof json.error === 'object') {
    const code = json.error.code ? `${json.error.code}: ` : ''
    return `${code}${json.error.message || 'request failed'} (HTTP ${status})`
  }
  const body = String(text || '').trim().slice(0, 300)
  return body ? `HTTP ${status}: ${body}` : `HTTP ${status}`
}

export function createHttpClient(baseUrl, fetchImpl = fetch) {
  return async function request(method, routePath, body, options = {}) {
    const init = { method, signal: options.signal, headers: {} }
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }
    const res = await fetchImpl(baseUrl + routePath, init)
    const text = await res.text()
    let json
    try {
      json = text ? JSON.parse(text) : {}
    } catch {
      json = undefined
    }
    if (!res.ok) {
      const error = new Error(`${method} ${routePath} → ${describeError(json, text, res.status)}`)
      error.status = res.status
      error.code = json && json.error ? json.error.code : undefined
      throw error
    }
    return { status: res.status, text, json }
  }
}

function tail(lines, limit) {
  return lines.slice(Math.max(0, lines.length - limit))
}

function formatCommandList(state) {
  const commands = Array.isArray(state.commands) ? state.commands : []
  const lines = [
    `命令注册表：${commands.length} 条`,
    `设备 serial：${state.serial || '（未设置，ADB 命令不会自动加 -s）'}`,
  ]
  if (commands.length === 0) {
    lines.push('（空注册表）')
    return lines.join('\n')
  }
  for (const command of commands.slice(0, 200)) {
    const params = Object.entries(command.params || {})
      .map(([key, value]) => `${key}=${value === '' ? '(空)' : value}`)
      .join(', ')
    lines.push('', `- ${command.id} · ${command.name} [${command.type}] · ${command.group}`)
    lines.push(`  命令：${command.command}`)
    if (params) lines.push(`  参数：${params}`)
    if (command.description) lines.push(`  说明：${command.description}`)
  }
  if (commands.length > 200) lines.push('', `（仅显示前 200 条，共 ${commands.length} 条）`)
  return lines.join('\n')
}

function formatRunData(run, lines, next, limit = 120, full = false) {
  const elapsed = run.endedAt ? ((run.endedAt - run.startedAt) / 1000).toFixed(1) + 's' : '运行中'
  const head = [
    `命令：${run.command}`,
    `状态：${run.status}${run.exitCode === null || run.exitCode === undefined ? '' : `（exit=${run.exitCode}）`} · 用时 ${elapsed}`,
    `run_id：${run.id} · 输出游标 next=${next}`,
  ]
  if (run.status === 'running') head.push('仍在运行：可用 action=status 继续读输出，或 action=stop 停止。')
  const shown = full ? tail(lines, limit) : lines
  if (shown.length === 0) {
    head.push('', '（暂无输出）')
  } else {
    const omitted = lines.length - shown.length
    head.push('', omitted > 0 ? `输出（末 ${shown.length} 行，已省略 ${omitted} 行）：` : '输出：')
    for (const line of shown) head.push(line.text)
  }
  return head.join('\n')
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (ms <= 0) return resolve()
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      cleanup()
      const error = new Error('aborted')
      error.name = 'AbortError'
      reject(error)
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export const ROKID_REMOTE_TOOL_NAME = 'rokid_remote'
export const ROKID_COMMAND_TOOL_NAME = 'rokid_remote_command'

const REMOTE_ACTIONS = [
  'state',
  'screenshot',
  'tap',
  'swipe',
  'key',
  'connect',
  'refresh',
  'display',
  'scrcpy_status',
  'scrcpy_stop',
  'mrc_status',
  'mrc_start',
  'mrc_stop',
  'bridge',
  'bridge_connect',
  'bridge_disconnect',
]

/**
 * 创建 OpenCode 服务端插件要注册的工具。
 *
 * @param {{ baseUrl: string, fetchImpl?: typeof fetch, screenshotDir?: string }} options
 */
export function createRokidTools(options) {
  const baseUrl = options.baseUrl
  const request = createHttpClient(baseUrl, options.fetchImpl)
  const screenshotDir = options.screenshotDir || process.env.ROKID_REMOTE_SCREENSHOT_DIR || path.join(os.tmpdir(), 'rokid-remote')

  const rokidRemoteTool = {
    name: ROKID_REMOTE_TOOL_NAME,
    description: [
      'Rokid Remote 设备控制（UXR 眼镜 / Android 设备）：实时投屏会话、adb 设备管理、截屏、点击/滑动/按键注入、UXR 测试桥调用。',
      'action 说明：',
      '- state: 读取设备状态（连接/serial/型号/电量/Display 列表/桥/adb watchdog）；可带 serial',
      '- screenshot: 截取当前画面 PNG 保存到本地临时目录，返回文件路径；可带 serial',
      '- tap: 点击 {x, y}，normalized=true 时使用 0..1 归一化坐标；可带 serial',
      '- swipe: 滑动 {from:{x,y}, to:{x,y}, durationMs}，可带 normalized、serial',
      '- key: 按键 {keycode}（Android keycode 数字）；可带 serial',
      '- connect: 连接设备 {serial} 或 {host, port}；成功后写配置并停旧会话',
      '- refresh: 检查 adb 连接并重置投屏流（scrcpy 静默重启 / MRC 请求关键帧）；可带 serial',
      '- display: 选择 Display {displayId}；可带 serial',
      '- scrcpy_status / scrcpy_stop / mrc_status / mrc_start / mrc_stop: 查询或启停 scrcpy / MRC 投屏',
      '  （mrc_start 可带 strategy: rgb|gray、manual:true；mrc_stop 可带 latch:false）',
      '- bridge: 调用 UXR 测试桥 {tool, args}（如 camera.attach、viewer.set_pose、input.pointer、test_mode.enable）',
      '- bridge_connect / bridge_disconnect: 建立/拆除 adb forward 测试桥通道 {port?, remotePort?, serial?}',
    ].join('\n'),
    input: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: REMOTE_ACTIONS, description: '要执行的动作' },
        serial: { type: 'string', description: '目标设备 serial（如 192.168.3.102:5555）；缺省用配置或第一台在线设备' },
        x: { type: 'number', description: 'tap 的 x 坐标' },
        y: { type: 'number', description: 'tap 的 y 坐标' },
        normalized: { type: 'boolean', description: '坐标是否为 0..1 归一化' },
        from: { type: 'object', description: 'swipe 起点 {x, y}' },
        to: { type: 'object', description: 'swipe 终点 {x, y}' },
        durationMs: { type: 'number', description: 'swipe 持续时间（毫秒）' },
        keycode: { type: 'number', description: 'Android 按键 keycode' },
        host: { type: 'string', description: 'connect 的设备 IP' },
        port: { type: 'number', description: 'connect 的 adb 端口 / bridge 端口' },
        displayId: { type: 'number', description: 'display 动作的 Display ID' },
        strategy: { type: 'string', enum: ['rgb', 'gray'], description: 'mrc_start 的编码策略' },
        manual: { type: 'boolean', description: 'mrc_start 是否视为用户手动起流（清除停止闩锁）' },
        latch: { type: 'boolean', description: 'mrc_stop 是否落用户停止闩锁（默认 true）' },
        tool: { type: 'string', description: 'bridge 动作的桥工具名' },
        args: { type: 'object', description: 'bridge 动作的工具参数' },
        remotePort: { type: 'number', description: 'bridge_connect 的设备侧端口' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(input = {}, context = {}) {
      const action = String(input.action || '')
      const signal = context.signal
      const serial = input.serial

      switch (action) {
        case 'state': {
          const res = await request('GET', `/remote/state${queryString({ serial })}`, undefined, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'screenshot': {
          const res = await fetch(`${baseUrl}/remote/screenshot${queryString({ serial })}`, { signal })
          if (!res.ok) {
            const text = await res.text()
            let json
            try {
              json = JSON.parse(text)
            } catch {
              json = undefined
            }
            throw new Error(`GET /remote/screenshot → ${describeError(json, text, res.status)}`)
          }
          const bytes = Buffer.from(await res.arrayBuffer())
          await mkdir(screenshotDir, { recursive: true })
          const file = path.join(screenshotDir, `screenshot-${Date.now()}.png`)
          await writeFile(file, bytes)
          return { content: `已保存截屏：${file}（${bytes.length} 字节，可用 read 工具查看）` }
        }
        case 'tap': {
          const body = pick(input, ['x', 'y', 'normalized', 'serial'])
          if (body.x === undefined || body.y === undefined) throw new Error('tap 需要 x 与 y')
          const res = await request('POST', '/remote/tap', body, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'swipe': {
          const body = pick(input, ['from', 'to', 'durationMs', 'normalized', 'serial'])
          if (!body.from || !body.to) throw new Error('swipe 需要 from 与 to（{x, y}）')
          const res = await request('POST', '/remote/swipe', body, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'key': {
          const body = pick(input, ['keycode', 'serial'])
          if (body.keycode === undefined) throw new Error('key 需要 keycode')
          const res = await request('POST', '/remote/key', body, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'connect': {
          const body = pick(input, ['serial', 'host', 'port'])
          if (!body.serial && !body.host) throw new Error('connect 需要 serial 或 host（+port）')
          const res = await request('POST', '/remote/connect', body, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'refresh': {
          const res = await request('POST', '/remote/refresh', pick(input, ['serial']), { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'display': {
          const body = pick(input, ['displayId', 'serial'])
          if (body.displayId === undefined) throw new Error('display 需要 displayId')
          const res = await request('POST', '/remote/display', body, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'scrcpy_status': {
          const res = await request('GET', '/remote/scrcpy', undefined, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'scrcpy_stop': {
          const res = await request('POST', '/remote/scrcpy/stop', pick(input, ['serial']), { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'mrc_status': {
          const res = await request('GET', `/remote/mrc${queryString({ serial })}`, undefined, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'mrc_start': {
          const res = await request('POST', '/remote/mrc/start', pick(input, ['strategy', 'manual', 'serial']), { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'mrc_stop': {
          const res = await request('POST', '/remote/mrc/stop', pick(input, ['serial', 'latch']), { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'bridge': {
          const body = pick(input, ['tool', 'args', 'serial'])
          if (!body.tool) throw new Error('bridge 需要 tool')
          const res = await request('POST', '/remote/bridge', body, { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'bridge_connect': {
          const res = await request('POST', '/remote/bridge/connect', pick(input, ['port', 'remotePort', 'serial']), { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        case 'bridge_disconnect': {
          const res = await request('POST', '/remote/bridge/disconnect', pick(input, ['port', 'serial']), { signal })
          return { content: JSON.stringify(res.json, null, 2) }
        }
        default:
          throw new Error(`未知 action：${action}（可选 ${REMOTE_ACTIONS.join(' / ')}）`)
      }
    },
  }

  const commandTool = {
    name: ROKID_COMMAND_TOOL_NAME,
    description:
      'Rokid Remote 命令注册表（ADB/CMD，含 apk 安装、抓日志、截图拉取等团队常用命令）。用 action=list 查看已注册命令与 id/参数；用 action=run + id 运行一条命令，可传 params 覆盖默认 {占位符}；ADB 命令会自动加 -s <当前设备 serial>。run 默认最多等 20 秒并返回输出，未跑完时用 action=status + run_id 继续读输出，或 action=stop 停止。只能运行注册表中已有的命令，不能执行任意 shell。',
    input: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'run', 'status', 'stop'],
          description: 'list 列出命令；run 运行；status 读运行输出；stop 停止运行。',
        },
        id: { type: 'string', description: '命令 id（run 必填，见 list 输出）' },
        params: {
          type: 'object',
          description: '覆盖命令默认参数的键值对，键对应命令模板里的 {占位符}',
          additionalProperties: { type: 'string' },
        },
        run_id: { type: 'string', description: '运行 id（status/stop 必填）' },
        wait_seconds: { type: 'number', description: 'run 等待输出的秒数，默认 20，0 表示立即返回' },
        from: { type: 'number', description: 'status 输出起始行号（上次返回的 next）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    async execute(input = {}, context = {}) {
      const action = String(input.action || '')
      const signal = context.signal
      if (action === 'list') {
        const res = await request('GET', `${COMMAND_PREFIX}/state`, undefined, { signal })
        return { content: formatCommandList(res.json || {}) }
      }
      if (action === 'run') {
        if (!input.id) throw new Error('run 需要 id（先用 action=list 查看命令 id）')
        const params =
          input.params && typeof input.params === 'object' && !Array.isArray(input.params) ? input.params : {}
        const started = await request('POST', `${COMMAND_PREFIX}/run`, { id: String(input.id), params }, { signal })
        const run = started.json && started.json.run
        if (!run) throw new Error('run 返回缺少 run 信息')
        const seconds = Number.isFinite(Number(input.wait_seconds))
          ? Math.max(0, Math.min(300, Number(input.wait_seconds)))
          : 20
        const deadline = Date.now() + seconds * 1000
        let data = { run, lines: [], next: 0 }
        while (true) {
          const out = await request(
            'GET',
            `${COMMAND_PREFIX}/output?id=${encodeURIComponent(run.id)}&from=0`,
            undefined,
            { signal },
          )
          if (out.json) data = out.json
          if (!data.run || data.run.status !== 'running' || Date.now() >= deadline) break
          await sleep(Math.min(200, Math.max(0, deadline - Date.now())), signal)
        }
        return {
          content: formatRunData(data.run, Array.isArray(data.lines) ? data.lines : [], data.next || 0, 120, true),
        }
      }
      if (action === 'status') {
        if (!input.run_id) throw new Error('status 需要 run_id（run 的返回里有）')
        const from = Number(input.from) || 0
        const out = await request(
          'GET',
          `${COMMAND_PREFIX}/output?id=${encodeURIComponent(String(input.run_id))}&from=${from}`,
          undefined,
          { signal },
        )
        if (!out.json || !out.json.run) throw new Error(`未找到运行记录：${input.run_id}`)
        return {
          content: formatRunData(
            out.json.run,
            Array.isArray(out.json.lines) ? out.json.lines : [],
            out.json.next || 0,
            300,
            false,
          ),
        }
      }
      if (action === 'stop') {
        if (!input.run_id) throw new Error('stop 需要 run_id')
        const out = await request('POST', `${COMMAND_PREFIX}/stop`, { runId: String(input.run_id) }, { signal })
        const stopped = Boolean(out.json && out.json.stopped)
        return {
          content: stopped
            ? `已请求停止：${input.run_id}`
            : `没有可停止的运行：${input.run_id}（可能已结束或不存在）`,
        }
      }
      throw new Error(`未知 action：${action}（可选 list / run / status / stop）`)
    },
  }

  return [rokidRemoteTool, commandTool]
}
