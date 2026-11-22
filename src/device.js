// Orbit UXR —— 设备层（adb 封装，纯 Node，无外部依赖）
//
// 只做设备存在性与输入注入；UXR SDK 的测试模式通过 src/bridge.js 访问。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)

export const ADB_BIN = process.env.ORBIT_ADB || 'adb'
export const CONFIG_FILE = join(homedir(), '.orbit-uxr', 'config.json')

/** 解析 `adb devices` 输出：[{ serial, state }] */
export function parseDevices(text) {
  const rows = []
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue
    const [serial, state] = trimmed.split(/\s+/)
    if (!serial) continue
    rows.push({ serial, state: state || 'unknown' })
    }
  return rows
}

/** 解析 `wm size` 输出：{ width, height }，取 Override 优先（若有） */
export function parseWmSize(text) {
  const s = String(text || '')
  const override = s.match(/Override size:\s*(\d+)x(\d+)/i)
  const physical = s.match(/Physical size:\s*(\d+)x(\d+)/i)
  const m = override || physical
  if (!m) return null
  return { width: Number(m[1]), height: Number(m[2]) }
}

/** 归一化坐标（0..1）转像素，越界钳制 */
export function toPixels(point, size) {
  if (!size || !size.width || !size.height) throw new Error('size-required')
  const norm = point && point.normalized !== false
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, Math.round(v)))
  const x = norm ? point.x * size.width : point.x
  const y = norm ? point.y * size.height : point.y
  return { x: clamp(Number(x) || 0, size.width), y: clamp(Number(y) || 0, size.height) }
}

export async function adbRaw(args, opts = {}) {
  const { serial, buffer = false, timeout = 20000 } = opts
  const full = serial ? ['-s', serial, ...args] : args
  const { stdout } = await execFileAsync(ADB_BIN, full, {
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    encoding: buffer ? 'buffer' : 'utf8',
  })
  return stdout
}

/** 已连接设备列表 */
export async function listDevices() {
  const out = await adbRaw(['devices'])
  return parseDevices(out)
}

/** 解析目标设备 serial：env → 配置文件 → 第一台在线设备 */
export async function resolveSerial() {
  const env = process.env.ORBIT_SERIAL
  if (env) return env

  try {
    const raw = await readFile(CONFIG_FILE, 'utf8')
    const conf = JSON.parse(raw)
    if (conf && typeof conf.serial === 'string' && conf.serial) return conf.serial
  } catch {
    /* 配置文件不存在时忽略 */
  }

  const devices = await listDevices()
  const online = devices.find((d) => d.state === 'device') || devices[0]
  return online ? online.serial : null
}

/** TCP 设备连接（serial 形如 192.168.4.173:5555） */
export async function connect(serial) {
  if (!serial || !serial.includes(':')) return { serial, tried: false }
  try {
    const out = await adbRaw(['connect', serial], { timeout: 8000 })
    return { serial, tried: true, output: String(out).trim() }
  } catch (error) {
    return { serial, tried: true, output: error instanceof Error ? error.message : String(error) }
  }
}

/** 截屏 PNG Buffer */
export async function screencap(serial) {
  return adbRaw(['exec-out', 'screencap', '-p'], { serial, buffer: true, timeout: 15000 })
}

/** 设备屏幕尺寸 */
export async function screenSize(serial) {
  const out = await adbRaw(['shell', 'wm', 'size'], { serial })
  return parseWmSize(out)
}

export async function tap(serial, point, size) {
  const px = toPixels(point, size)
  await adbRaw(['shell', 'input', 'tap', String(px.x), String(px.y)], { serial })
  return px
}

export async function swipe(serial, from, to, size, durationMs = 200) {
  const a = toPixels(from, size)
  const b = toPixels(to, size)
  await adbRaw(
    ['shell', 'input', 'swipe', String(a.x), String(a.y), String(b.x), String(b.y), String(durationMs)],
    { serial, timeout: 20000 },
  )
  return { from: a, to: b, durationMs }
}

export async function keyevent(serial, keycode) {
  await adbRaw(['shell', 'input', 'keyevent', String(keycode)], { serial })
  return { keycode }
}

/** 设备概览：连接、型号、屏幕尺寸 */
export async function deviceState(serial) {
  if (!serial) {
    const devices = await listDevices()
    return { connected: false, serial: null, devices }
  }
  const devices = await listDevices()
  const online = devices.some((d) => d.serial === serial && d.state === 'device')
  if (!online) return { connected: false, serial, devices }

  let model = ''
  let size = null
  try {
    model = String(await adbRaw(['shell', 'getprop', 'ro.product.model'], { serial })).trim()
  } catch { /* 型号取不到不影响 */ }
  try {
    size = await screenSize(serial)
  } catch { /* 尺寸取不到不影响 */ }
  return { connected: true, serial, model, size, devices }
}
