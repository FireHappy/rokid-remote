// Rokid Remote —— DSH / 宿主侧 agent 工具（rokid_remote）
//
// 结构与 OpenCode 版 rokid_remote 对齐：单一 action 入口，覆盖设备状态/截屏/输入注入/
// 连接/刷新/Display/投屏启停/UXR 测试桥。所有动作经调用方注入的 invoke(method, path, body)
// 走宿主当前已注册的 /remote/* 路由（同一套实现，不重复业务逻辑）。

import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const ROKID_REMOTE_TOOL_NAME = 'rokid_remote'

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

function toJsonResult(res, routeLabel) {
  let json
  try {
    json = res.text ? JSON.parse(res.text) : {}
  } catch {
    json = undefined
  }
  if (res.status < 200 || res.status >= 300) {
    const error = new Error(`${routeLabel} → ${describeError(json, res.text, res.status)}`)
    error.status = res.status
    error.code = json && json.error ? json.error.code : undefined
    throw error
  }
  return JSON.stringify(json, null, 2)
}

export function makeRokidRemoteTool(options = {}) {
  const invoke = options.invoke
  if (typeof invoke !== 'function') throw new Error('rokid_remote: invoke 必填')
  const screenshotDir =
    options.screenshotDir || process.env.ROKID_REMOTE_SCREENSHOT_DIR || path.join(os.tmpdir(), 'rokid-remote')

  return {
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
    parameters: {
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
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(input = {}) {
      const action = String(input.action || '')
      const serial = input.serial

      switch (action) {
        case 'state': {
          const res = await invoke('GET', `/remote/state${queryString({ serial })}`)
          return toJsonResult(res, 'state')
        }
        case 'screenshot': {
          const res = await invoke('GET', `/remote/screenshot${queryString({ serial })}`)
          if (res.status < 200 || res.status >= 300) {
            let json
            try {
              json = JSON.parse(res.text)
            } catch {
              json = undefined
            }
            throw new Error(`GET /remote/screenshot → ${describeError(json, res.text, res.status)}`)
          }
          const bytes = Buffer.isBuffer(res.bytes) ? res.bytes : Buffer.from(String(res.text || ''), 'utf8')
          await mkdir(screenshotDir, { recursive: true })
          const file = path.join(screenshotDir, `screenshot-${Date.now()}.png`)
          await writeFile(file, bytes)
          return `已保存截屏：${file}（${bytes.length} 字节，可用 read 工具查看）`
        }
        case 'tap': {
          const body = pick(input, ['x', 'y', 'normalized', 'serial'])
          if (body.x === undefined || body.y === undefined) throw new Error('tap 需要 x 与 y')
          return toJsonResult(await invoke('POST', '/remote/tap', body), 'tap')
        }
        case 'swipe': {
          const body = pick(input, ['from', 'to', 'durationMs', 'normalized', 'serial'])
          if (!body.from || !body.to) throw new Error('swipe 需要 from 与 to（{x, y}）')
          return toJsonResult(await invoke('POST', '/remote/swipe', body), 'swipe')
        }
        case 'key': {
          const body = pick(input, ['keycode', 'serial'])
          if (body.keycode === undefined) throw new Error('key 需要 keycode')
          return toJsonResult(await invoke('POST', '/remote/key', body), 'key')
        }
        case 'connect': {
          const body = pick(input, ['serial', 'host', 'port'])
          if (!body.serial && !body.host) throw new Error('connect 需要 serial 或 host（+port）')
          return toJsonResult(await invoke('POST', '/remote/connect', body), 'connect')
        }
        case 'refresh': {
          return toJsonResult(await invoke('POST', '/remote/refresh', pick(input, ['serial'])), 'refresh')
        }
        case 'display': {
          const body = pick(input, ['displayId', 'serial'])
          if (body.displayId === undefined) throw new Error('display 需要 displayId')
          return toJsonResult(await invoke('POST', '/remote/display', body), 'display')
        }
        case 'scrcpy_status': {
          return toJsonResult(await invoke('GET', '/remote/scrcpy'), 'scrcpy_status')
        }
        case 'scrcpy_stop': {
          return toJsonResult(await invoke('POST', '/remote/scrcpy/stop', pick(input, ['serial'])), 'scrcpy_stop')
        }
        case 'mrc_status': {
          return toJsonResult(await invoke('GET', `/remote/mrc${queryString({ serial })}`), 'mrc_status')
        }
        case 'mrc_start': {
          return toJsonResult(
            await invoke('POST', '/remote/mrc/start', pick(input, ['strategy', 'manual', 'serial'])),
            'mrc_start',
          )
        }
        case 'mrc_stop': {
          return toJsonResult(
            await invoke('POST', '/remote/mrc/stop', pick(input, ['serial', 'latch'])),
            'mrc_stop',
          )
        }
        case 'bridge': {
          const body = pick(input, ['tool', 'args', 'serial'])
          if (!body.tool) throw new Error('bridge 需要 tool')
          return toJsonResult(await invoke('POST', '/remote/bridge', body), 'bridge')
        }
        case 'bridge_connect': {
          return toJsonResult(
            await invoke('POST', '/remote/bridge/connect', pick(input, ['port', 'remotePort', 'serial'])),
            'bridge_connect',
          )
        }
        case 'bridge_disconnect': {
          return toJsonResult(
            await invoke('POST', '/remote/bridge/disconnect', pick(input, ['port', 'serial'])),
            'bridge_disconnect',
          )
        }
        default:
          throw new Error(`未知 action：${action}（可选 ${REMOTE_ACTIONS.join(' / ')}）`)
      }
    },
  }
}
