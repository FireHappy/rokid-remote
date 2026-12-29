// Rokid Remote —— 设备层（adb 封装，纯 Node，无外部依赖）
//
// 只做设备存在性、设备信息与输入注入；UXR SDK 的测试模式通过 src/bridge.js 访问。
//
// 移植自 master_autotest（PySide6）的 device 模块：
//   - 设备详情：SN / 名称 / 型号 / 厂商 / Android 版本 / SDK 版本（getprop 一次取全）
//   - Display 列表：dumpsys display 解析，面板暴露全部有效 display；选哪块由
//     pickDisplayId 决定（config 指定 > 眼镜屏 > 面积最大），可被 config 覆盖
//   - IP:端口：connect 成功后写 ~/.rokid-remote/config.json，供下次解析与自动重连
//
// 注意：adb 可执行文件、配置路径都在调用时读环境变量，方便测试注入假 adb。

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import net from 'node:net'
import { promisify } from 'node:util'
import { accessSync, constants as fsConstants } from 'node:fs'
import { mkdir, readFile, rename, stat, truncate, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { deviceCapabilities } from './device-profiles.js'

const execFileAsync = promisify(execFile)

/** 候选 adb 路径：GUI 启动的宿主常常没有登录 shell 的 PATH（拿不到 /opt/homebrew、Android SDK），
 *  这里按「Android SDK 环境变量 → 常见安装位置」探测，最后才回退 PATH 里的 adb。 */
export function resolveAdbBin() {
  const env = process.env.ROKID_REMOTE_ADB
  if (env) return env
  const isExecutable = (file) => {
    try {
      accessSync(file, fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }
  const sdkRoots = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT]
    .filter(Boolean)
    .map((root) => join(String(root), 'platform-tools', 'adb'))
  const candidates = [
    ...sdkRoots,
    join(homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb'),
    '/opt/homebrew/bin/adb',
    '/usr/local/bin/adb',
  ]
  for (const file of candidates) {
    if (file && isExecutable(file)) return file
  }
  return 'adb'
}

/** adb 可执行文件（每次调用读环境变量，测试可随时替换） */
export function adbBin() {
  return resolveAdbBin()
}

export const ADB_SERVER_PORT = 5037
export const ADB_PROBE_TIMEOUT_MS = 3000
export const ADB_START_SERVER_TIMEOUT_MS = 8000
export const ADB_INSPECT_TIMEOUT_MS = 2000
export const ADB_RESTART_SETTLE_MS = 150
export const ADB_HEAL_MAX_ROUNDS = 3
export const ADB_HEAL_RETRY_DELAY_MS = 500
export const TCP_REACH_TIMEOUT_MS = 1000
const ADB_SERVER_LOG_MAX_BYTES = 20 * 1024 * 1024

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 当前监听 adb server 端口的 pid（lsof；没装/没监听 → []）。
 *  adb 默认端口 5037（adb 客户端/服务端实际用 ADB_SERVER_SOCKET 或 tcp:5037，这里只需默认值）。 */
export async function adbServerListenerPids(port = ADB_SERVER_PORT, options = {}) {
  const { lsofPath = 'lsof', timeoutMs = ADB_INSPECT_TIMEOUT_MS } = options || {}
  try {
    const { stdout } = await execFileAsync(lsofPath, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      timeout: timeoutMs,
    })
    return String(stdout || '')
      .split(/\s+/)
      .filter(Boolean)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0)
  } catch {
    return [] // lsof 退出码 1 = 没有监听者
  }
}

/** 进程可执行文件是否 adb（只凭 p/o comm 的第一段判断；不认识的进程绝不动）。 */
function isAdbExecutable(command) {
  const exe = String(command || '').trim().split(/\s+/)[0] || ''
  return /(^|\/)adb(\.exe)?$/i.test(exe)
}

/** 杀掉仍占着 adb server 端口的「僵尸」adb server（只杀确认是 adb 的进程）。
 *  返回被 SIGKILL 的 pid 列表。 */
export async function killStuckAdbServer(port = ADB_SERVER_PORT, options = {}) {
  const {
    listenerPids = (p) => adbServerListenerPids(p),
    psCommand = async (pid) => {
      const { stdout } = await execFileAsync('ps', ['-o', 'comm=', '-p', String(pid)], {
        timeout: ADB_INSPECT_TIMEOUT_MS,
      })
      return String(stdout || '')
    },
    killImpl = (pid, signal) => process.kill(pid, signal),
  } = options || {}
  const killed = []
  for (const pid of await listenerPids(port)) {
    let command = ''
    try {
      command = String((await psCommand(pid)) || '').trim()
    } catch {
      continue
    }
    if (!isAdbExecutable(command)) continue
    try {
      killImpl(pid, 'SIGKILL')
      killed.push(pid)
    } catch {
      /* 进程可能刚好自己退了 */
    }
  }
  return killed
}

/** adb server 的日志文件候选。macOS 是 $TMPDIR/adb.<uid>.log（实测 adb.501.log），Linux 是 /tmp/adb.log。 */
export function adbServerLogPaths() {
  const tmp = process.env.TMPDIR || '/tmp'
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  const paths = []
  if (uid !== null) paths.push(join(tmp, `adb.${uid}.log`))
  paths.push(join(tmp, 'adb.log'))
  return [...new Set(paths)]
}

/** adb server 起不来时每次 start-server 都会往日志里灌完整启动日志（见过 122MB），重启前截断。
 *  只动超过 maxBytes 的文件；返回被截断的路径列表。 */
export async function trimAdbServerLog(maxBytes = ADB_SERVER_LOG_MAX_BYTES, paths = adbServerLogPaths()) {
  const trimmed = []
  for (const file of paths || []) {
    try {
      const info = await stat(file)
      if (!info.isFile() || info.size <= maxBytes) continue
      await truncate(file, 0)
      trimmed.push(file)
    } catch {
      /* 日志不存在/不可读：忽略 */
    }
  }
  return trimmed
}

const ADB_DAEMON_ERROR_PATTERN = new RegExp(
  [
    'cannot connect to daemon',
    'failed to start daemon',
    'daemon still not running',
    "server didn't ACK",
    'protocol fault',
    'could not install \\*smartsocket\\* listener',
    'could not install .* listener',
    'cannot bind .*:5037',
    "server version .* doesn't match this client",
    'adb server is out of date',
  ].join('|'),
  'i',
)

function daemonErrorLine(text) {
  const line = String(text || '')
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item && ADB_DAEMON_ERROR_PATTERN.test(item))
  return line || ''
}

/** 用 3s 的 `adb devices` 探针判断 adb server 是否可用。
 *  - 超时 / daemon 级错误：server 卡死或异常，需要清理重启
 *  - adb_missing：adb 可执行文件不存在，不能重启（直接如实报告） */
export async function probeAdbServer(options = {}) {
  const { adbPath = adbBin(), timeoutMs = ADB_PROBE_TIMEOUT_MS } = options || {}
  try {
    const { stdout = '', stderr = '' } = await execFileAsync(adbPath, ['devices'], {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    })
    const output = String(stdout || '') + String(stderr || '')
    const line = daemonErrorLine(output)
    if (line) return { ok: false, kind: 'daemon_error', message: line, output }
    return { ok: true, kind: 'ok', message: '', output }
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {
        ok: false,
        kind: 'adb_missing',
        message: error.message || 'adb executable not found',
        output: '',
      }
    }
    const output = [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n')
    const line = daemonErrorLine(output)
    if (line) return { ok: false, kind: 'daemon_error', message: line, output }
    const timedOut = Boolean(
      error &&
        (error.killed ||
          error.signal === 'SIGTERM' ||
          error.signal === 'SIGKILL' ||
          /timed out|timeout/i.test(error.message || '')),
    )
    if (timedOut) {
      return {
        ok: false,
        kind: 'timeout',
        message: `adb devices timed out after ${timeoutMs}ms`,
        output,
      }
    }
    return {
      ok: false,
      kind: 'daemon_error',
      message: `adb devices failed: ${String(
        error && error.message ? error.message : error,
      ).slice(0, 300)}`,
      output,
    }
  }
}

/** 纯 TCP 探活：目标 host:port 在 timeoutMs 内能否建立连接。
 *  只探测，不重启 adb server；真离线设备不会触发 server 重启。 */
export function probeTcpReachable(address, options = {}) {
  const {
    timeoutMs = TCP_REACH_TIMEOUT_MS,
    connectImpl = (opts) => net.connect(opts),
  } = options || {}
  const { ip, port } = parseSerial(String(address || '').trim())
  if (!ip || !port) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    let socket
    const finish = (value) => {
      if (settled) return
      settled = true
      try {
        socket?.destroy()
      } catch {
        /* ignore */
      }
      resolve(value)
    }
    try {
      socket = connectImpl({ host: ip, port })
    } catch {
      finish(false)
      return
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
    socket.once('close', () => finish(false))
  })
}

/** 清理 → 重启 → 复验 adb server。
 *
 *  adb 33.0.1 实测：server 卡死后 `adb kill-server` 也可能卡住（exit → cleanup →
 *  join 永不返回，5037 一直被占）。因此这里不再走 kill-server：直接 lsof 找 5037
 *  监听者、ps 确认进程名是 adb 后 SIGKILL，再 start-server（8s 超时）并复验。
 *  只杀确认是 adb 的进程；adb 缺失时不重启。 */
export async function recoverAdbServer(options = {}) {
  const {
    port = ADB_SERVER_PORT,
    logMaxBytes = ADB_SERVER_LOG_MAX_BYTES,
    logPaths = adbServerLogPaths(),
    settleMs = ADB_RESTART_SETTLE_MS,
    adbPath = adbBin(),
    probeTimeoutMs = ADB_PROBE_TIMEOUT_MS,
    startServerTimeoutMs = ADB_START_SERVER_TIMEOUT_MS,
    listenerPidsImpl,
    psCommandImpl,
    killImpl,
    sleepImpl = sleep,
    probeImpl,
  } = options || {}
  const results = []
  let killed = []
  try {
    killed = await killStuckAdbServer(port, {
      listenerPids: listenerPidsImpl,
      psCommand: psCommandImpl,
      killImpl,
    })
  } catch (error) {
    results.push(`inspect adb server failed: ${String(error?.message || error)}`)
  }
  if (killed.length) {
    results.push(`killed stuck adb server: ${killed.join(',')}`)
    await sleepImpl(settleMs)
  }
  let trimmed = []
  try {
    trimmed = await trimAdbServerLog(logMaxBytes, logPaths)
  } catch {
    /* 日志截断失败不影响重启 */
  }
  if (trimmed.length) results.push(`trimmed adb server log: ${trimmed.join(',')}`)
  let started = false
  let startError = ''
  try {
    await execFileAsync(adbPath, ['start-server'], {
      timeout: startServerTimeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
    })
    started = true
  } catch (error) {
    startError =
      error && error.code === 'ENOENT'
        ? 'adb executable not found'
        : String(error && error.message ? error.message : error)
    results.push(startError)
  }
  const probe = probeImpl
    ? await probeImpl({ timeoutMs: probeTimeoutMs, adbPath })
    : await probeAdbServer({ timeoutMs: probeTimeoutMs, adbPath })
  const recovered = Boolean(probe && probe.ok)
  const message = recovered
    ? 'adb server 已重启'
    : String(probe?.message || startError || 'adb server 重启失败')
  return { recovered, killed, trimmed, started, probe, message, log: results.join(' | ') }
}

/** 兼容旧调用：返回日志字符串（新逻辑内部不再 kill-server）。 */
export async function adbServerRestart(options = {}) {
  const result = await recoverAdbServer(options)
  const parts = []
  if (result.killed.length) parts.push(`killed stuck adb server: ${result.killed.join(',')}`)
  if (result.trimmed.length) parts.push(`trimmed adb server log: ${result.trimmed.join(',')}`)
  if (result.message) parts.push(result.message)
  return parts.join(' | ')
}

/** adb 探针一次：正常直接返回；adb 缺失不重启；超时 / daemon 级错误清理重启并复验一次。 */
export async function ensureAdbServerHealthy(options = {}) {
  const {
    adbPath = adbBin(),
    probeTimeoutMs = ADB_PROBE_TIMEOUT_MS,
    probeImpl,
    recoverImpl = recoverAdbServer,
  } = options || {}
  const probe = probeImpl
    ? await probeImpl({ timeoutMs: probeTimeoutMs, adbPath })
    : await probeAdbServer({ timeoutMs: probeTimeoutMs, adbPath })
  if (probe.ok) return { ok: true, restarted: false, missing: false, probe }
  if (probe.kind === 'adb_missing' || probe.missing === true) {
    return { ok: false, restarted: false, missing: true, probe }
  }
  const recovery = await recoverImpl(options)
  return {
    ok: Boolean(recovery && recovery.recovered),
    restarted: Boolean(recovery && recovery.recovered),
    missing: Boolean(recovery && recovery.probe && recovery.probe.kind === 'adb_missing'),
    probe: (recovery && recovery.probe) || probe,
    recovery,
  }
}

/** `adb connect` 失败后的自愈：
 *  1. 只对失败的 TCP serial 做 1s 纯 TCP 探活；不可达 = 设备真离线 → 不动 adb server；
 *  2. 可达 = server 异常态：最多 3 轮「清理重启复验 → 重连本轮全部可达设备」；
 *  3. 每轮都会重启 server 并带走上一轮连接，所以所有 reachable 设备每轮重新 connect；
 *  4. 全部成功立即停；3 轮仍失败如实返回，下次刷新继续重试，不无限循环。
 *  entries 会被原地更新；可把已知在线 TCP 设备标记 reconnectOnHeal:true 一并带上，
 *  避免重启时把它们踢掉（DEV-046）。 */
export async function healAdbConnections(entries, options = {}) {
  const {
    connectImpl = connect,
    tcpProbeImpl = probeTcpReachable,
    recoverImpl = recoverAdbServer,
    sleepImpl = sleep,
    maxRounds = ADB_HEAL_MAX_ROUNDS,
    retryDelayMs = ADB_HEAL_RETRY_DELAY_MS,
    write = false,
  } = options || {}
  const list = Array.isArray(entries) ? entries : []
  const result = { adbRestarted: false, rounds: 0, killed: [], message: '' }
  const failedTcp = list.filter(
    (entry) =>
      entry &&
      entry.ok === false &&
      typeof entry.serial === 'string' &&
      entry.serial.includes(':'),
  )
  if (!failedTcp.length) return result
  const reachable = []
  for (const entry of failedTcp) {
    let reachableFlag = false
    try {
      reachableFlag = Boolean(await tcpProbeImpl(entry.serial))
    } catch {
      reachableFlag = false
    }
    if (reachableFlag) reachable.push(entry)
  }
  if (!reachable.length) return result
  const onlineTcp = list.filter(
    (entry) =>
      entry &&
      entry.ok === true &&
      entry.reconnectOnHeal === true &&
      typeof entry.serial === 'string' &&
      entry.serial.includes(':'),
  )
  reachable.push(...onlineTcp)
  const roundsLimit = Math.max(1, Number(maxRounds) || ADB_HEAL_MAX_ROUNDS)
  for (let round = 1; round <= roundsLimit; round++) {
    let recovery
    try {
      recovery = await recoverImpl(options)
    } catch (error) {
      recovery = {
        recovered: false,
        killed: [],
        probe: { ok: false, kind: 'error', message: String(error?.message || error) },
        message: String(error?.message || error),
      }
    }
    if (Array.isArray(recovery?.killed) && recovery.killed.length) {
      result.killed.push(...recovery.killed)
    }
    if (!recovery || !recovery.recovered) {
      result.message = String(
        (recovery && recovery.message) || 'adb server 重启失败',
      ).slice(0, 300)
      if (recovery && recovery.probe && recovery.probe.kind === 'adb_missing') break
    } else {
      result.adbRestarted = true
      result.rounds = round
      result.message = ''
      for (const entry of reachable) {
        let retried
        try {
          retried = await connectImpl(entry.serial, {
            write: entry.write === true || write,
          })
        } catch (error) {
          retried = { ok: false, output: error instanceof Error ? error.message : String(error) }
        }
        entry.ok = Boolean(retried && retried.ok)
        entry.message =
          String((retried && (retried.output ?? retried.message)) || '').trim() ||
          (entry.ok ? 'adb connect 成功' : 'adb connect 失败')
        entry.skipped = false
      }
      if (reachable.every((entry) => entry.ok)) break
    }
    if (round < roundsLimit) await sleepImpl(retryDelayMs)
  }
  return result
}

/** 配置文件路径（ROKID_REMOTE_CONFIG 供测试覆盖） */
export function configPath() {
  return process.env.ROKID_REMOTE_CONFIG || join(homedir(), '.rokid-remote', 'config.json')
}

/**
 * 设备流规范 key：同一台设备的 scrcpy/MRC 上游/租约只应有一条，按 IP（网络）或 SN（USB/本地）管理。
 * - `192.168.3.102:5555` / `ip:192.168.3.102` → `ip:192.168.3.102`
 * - `2604092650030121` / `sn:2604092650030121` → `sn:2604092650030121`
 * 幂等：已带 `ip:`/`sn:` 前缀的规范 key 可直接再次传入。
 */
export function deviceStreamKey(serial) {
  const text = String(serial || '').trim()
  if (!text) return ''
  if (/^ip:/i.test(text)) {
    const raw = text.slice(3).trim()
    if (!raw) return ''
    const { ip } = parseSerial(raw)
    const resolved = (ip || raw).trim().toLowerCase()
    return resolved ? 'ip:' + resolved : ''
  }
  if (/^sn:/i.test(text)) {
    const raw = text.slice(3).trim()
    return raw ? 'sn:' + raw : ''
  }
  const { ip } = parseSerial(text)
  if (ip) return 'ip:' + ip.toLowerCase()
  return 'sn:' + text
}

/** 解析 `adb devices` / `adb devices -l` 输出：[{ serial, state, model? }] */
export function parseDevices(text) {
  const rows = []
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue
    const tokens = trimmed.split(/\s+/)
    const serial = tokens[0]
    if (!serial) continue
    const modelToken = tokens.find((token) => token.startsWith('model:'))
    const row = { serial, state: tokens[1] || 'unknown' }
    if (modelToken) row.model = modelToken.slice('model:'.length).replace(/_/g, '-')
    rows.push(row)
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

/** 解析 `getprop` 全量输出：[key]: [value] → { key: value } */
export function parseGetprop(text) {
  const props = {}
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*\[([^\]]+)\]:\s*\[(.*)\]\s*$/)
    if (m) props[m[1]] = m[2]
  }
  return props
}

/** getprop 字典 → 设备详情（字段与 master_autotest DeviceModel 对齐） */
export function parseDeviceInfo(props) {
  const p = props || {}
  return {
    sn: p['ro.boot.serialno'] || p['ro.serialno'] || '',
    name: p['ro.product.name'] || '',
    model: p['ro.product.model'] || '',
    manufacturer: p['ro.product.manufacturer'] || '',
    android: p['ro.build.version.release'] || '',
    sdk: p['ro.build.version.sdk'] || '',
  }
}

/** 解析 `dumpsys battery`：level/scale/status/temperature/voltage → 电量概览 */
export function parseBattery(text) {
  const out = String(text || '')
  const pick = (key) => {
    const m = out.match(new RegExp(`^\\s*${key}:\\s*(-?\\d+)`, 'm'))
    return m ? Number(m[1]) : null
  }
  const level = pick('level')
  if (level === null) return null
  const scale = pick('scale') || 100
  const status = pick('status')
  const percent = Math.max(0, Math.min(100, Math.round((level / (scale || 100)) * 100)))
  return {
    level,
    scale,
    percent,
    status,
    charging: status === 2 || status === 5,
    temperature: pick('temperature'),
    voltage: pick('voltage'),
  }
}

/** 扫一遍 `DisplayDeviceInfo{...}` 行，按 uniqueId 建元数据表（owner 只在这类行里） */
function parseDisplayDevices(text) {
  const byUniqueId = new Map()
  for (const line of String(text || '').split('\n')) {
    const head = line.match(/DisplayDeviceInfo\{["']?([^"':]*)["']?\s*:?\s*uniqueId="([^"]+)"/)
    if (!head) continue
    const type = line.match(/\btype\s+(INTERNAL|EXTERNAL|VIRTUAL|OVERLAY|WIFI)\b/)
    const owner = line.match(/\bowner\s+([^\s,]+)/)
    byUniqueId.set(head[2], {
      name: head[1].trim(),
      type: type ? type[1] : '',
      owner: owner ? owner[1] : '',
    })
  }
  return byUniqueId
}

/**
 * 解析 `dumpsys display`：以 "Display N"（或 displayId N）开块，块内找 real WxH。
 * 同一块内出现多次 real（base/override）时以最后一次为准。
 * 另外补上屏名 / 类型 / uniqueId / owner / canHostTasks——选屏要靠这些字段区分眼镜屏。
 */
export function parseDisplays(text) {
  const source = String(text || '')
  const devices = parseDisplayDevices(source)
  const displays = []
  let current = null
  for (const line of source.split('\n')) {
    const head = line.match(/\bDisplay\s+(\d+)/i) || line.match(/\bdisplayId\s+(\d+)/i)
    if (head) {
      const id = Number(head[1])
      current = displays.find((item) => item.id === id)
      if (!current) {
        current = { id, width: 0, height: 0 }
        displays.push(current)
      }
    }
    if (!current) continue
    const real = line.match(/\breal\s+(\d+)\s*[xX]\s*(\d+)/)
    if (real) {
      current.width = Number(real[1])
      current.height = Number(real[2])
    }
    const name = line.match(/DisplayInfo\{"([^"]*)"/)
    if (name) current.name = name[1]
    const type = line.match(/\btype\s+(INTERNAL|EXTERNAL|VIRTUAL|OVERLAY|WIFI)\b/)
    if (type) current.type = type[1]
    const uniqueId = line.match(/\buniqueId\s*[=:]?\s*"([^"]+)"/)
    if (uniqueId) current.uniqueId = uniqueId[1]
    const canHostTasks = line.match(/\bcanHostTasks\s+(true|false)\b/)
    if (canHostTasks) current.canHostTasks = canHostTasks[1] === 'true'
    const owner = line.match(/\bowner\s+([^\s,]+)/)
    if (owner && owner[1] !== 'null') current.owner = owner[1]
  }
  for (const display of displays) {
    let meta = display.uniqueId ? devices.get(display.uniqueId) : null
    // DisplayInfo 块本身不带 uniqueId/type，靠 DisplayDeviceInfo 的同名条目补齐
    if (!meta && display.name) {
      for (const item of devices.values()) {
        if (item.name === display.name) {
          meta = item
          break
        }
      }
    }
    if (!meta) continue
    if (!display.name && meta.name) display.name = meta.name
    if (!display.type && meta.type) display.type = meta.type
    if (!display.owner && meta.owner) display.owner = meta.owner
  }
  return displays.filter((item) => item.width > 0 && item.height > 0)
}

/** 眼镜屏（Station3 的 HDMI 输出，Rokid Max 3）的物理分辨率 */
export const GLASSES_DISPLAY_SIZE = Object.freeze({ width: 3840, height: 1200 })

/**
 * 是否为眼镜画面所在的屏：外接（HDMI）屏或 3840×1200 分辨率。
 * display id 会随插拔/场景动态变化（同一块屏可能是 2/13/19…），所以只认特征、不写死 id。
 */
export function isGlassesDisplay(display) {
  if (!display) return false
  if (display.type === 'EXTERNAL') return true
  // 虚拟屏（scrcpy 自建 VD、kaleido/runtime 的 VD）即使 3840×1200 也不是物理眼镜屏
  if (display.type === 'VIRTUAL') return false
  return (
    Number(display.width) === GLASSES_DISPLAY_SIZE.width &&
    Number(display.height) === GLASSES_DISPLAY_SIZE.height
  )
}

/**
 * 选择目标 display（动态）：配置里的 displayId 优先（且必须当前真实存在），
 * 其次眼镜屏（HDMI / 3840×1200），最后面积最大兜底。
 * 调用方每次都要重新算一遍——display id 不是常量。
 */
/**
 * 面板暴露的 display 列表：全部有效 display（内置/外接/虚拟都保留）。
 * 不再按「有眼镜屏就只留眼镜屏」裁剪——默认选哪块屏由 pickDisplayId 决定，
 * 用户可以在面板里显式选择其它屏（含 scrcpy/MRC/runtime 创建的虚拟屏）。
 */
/**
 * 是否是我们自己工具链创建的虚拟屏（scrcpy 的 VD、MRC 的 mrc-display-capture）。
 * 这类屏会随投屏会话出现/消失，再作为「可用显示」列出来会让人误以为眼镜有多个，
 * 选中后还会出现「自己投自己」的循环，故统一排除；其它虚拟屏（如 RokidVD）保留。
 */
function isToolingVirtualDisplay(display) {
  if (!display || display.type !== 'VIRTUAL') return false
  const owner = String(display.owner || '')
  const name = String(display.name || '')
  return /mrc|scrcpy/i.test(owner) || /mrc-display-capture|scrcpy/i.test(name)
}

export function usableDisplays(displays) {
  const list = Array.isArray(displays) ? displays : []
  return list.filter(
    (item) => item && item.width > 0 && item.height > 0 && !isToolingVirtualDisplay(item),
  )
}

export function pickDisplayId(displays, preferred) {
  const list = Array.isArray(displays) ? displays : []
  if (!list.length) return null
  if (preferred !== undefined && preferred !== null) {
    const hit = list.find((item) => item.id === Number(preferred))
    if (hit) return hit.id
  }
  const glasses = list.filter((item) => isGlassesDisplay(item))
  const pool = glasses.length ? glasses : list
  const best = pool
    .slice()
    .sort((a, b) => b.width * b.height - a.width * a.height || a.id - b.id)
    .at(0)
  return best ? best.id : null
}

/**
 * 动态解析目标 display：先拉一遍当前 Display 列表，再按 pickDisplayId 选。
 * 返回 { displays, displayId }；取不到设备信息时 displayId 为 null。
 */
export async function resolveDisplayId(serial, preferred) {
  const displays = await displayList(serial)
  return { displays, displayId: pickDisplayId(displays, preferred) }
}

/** 某个 serial 的 Display 偏好：优先 config.displays[serial]，其次全局 displayId（仅默认设备） */
export function preferredDisplayId(config, serial) {
  const conf = config && typeof config === 'object' ? config : {}
  const map = conf.displays && typeof conf.displays === 'object' && !Array.isArray(conf.displays) ? conf.displays : null
  if (serial && map && Object.prototype.hasOwnProperty.call(map, serial)) {
    const value = Number(map[serial])
    if (Number.isInteger(value) && value >= 0) return value
  }
  if (!serial) return Number.isInteger(conf.displayId) && conf.displayId >= 0 ? conf.displayId : undefined
  if (!conf.serial || conf.serial === serial) {
    return Number.isInteger(conf.displayId) && conf.displayId >= 0 ? conf.displayId : undefined
  }
  return undefined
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
  const { stdout } = await execFileAsync(adbBin(), full, {
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    encoding: buffer ? 'buffer' : 'utf8',
  })
  return stdout
}

/** 已连接设备列表 */
export async function listDevices() {
  const out = await adbRaw(['devices', '-l'])
  return parseDevices(out)
}

/** 读配置（不存在或损坏时返回 {}） */
export async function readConfig() {
  try {
    const raw = await readFile(configPath(), 'utf8')
    const conf = JSON.parse(raw)
    return conf && typeof conf === 'object' && !Array.isArray(conf) ? conf : {}
  } catch {
    return {}
  }
}

/** 合并写配置（host/port/serial/displayId 等），返回写入后的完整配置。
 * 读改写必须串行（并发写会互相覆盖丢字段），落盘用 tmp + rename 原子替换
 * （进程中断不会留下半截 JSON，被 readConfig 静默当成空配置）。 */
let configWriteChain = Promise.resolve()
export function writeConfig(patch) {
  const task = configWriteChain.then(async () => {
    const next = { ...(await readConfig()), ...(patch || {}) }
    const file = configPath()
    try {
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}`
      await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
      await rename(tmp, file)
    } catch {
      /* 配置写不进去不能影响设备主流程 */
    }
    return next
  })
  configWriteChain = task.catch(() => {})
  return task
}

// ── 会话级配置（Rokid Remote 配置跟随会话）─────────────────────────────
// DSH 每个会话/页签可能有不同的设备、Display、来源与桥设置：
//   - 全局 ~/.rokid-remote/config.json 保留为默认值（agent 工具、无会话客户端兼容）
//   - 会话配置写 <配置目录>/sessions/<safe>-<hash>.json，读取时浅合并 + displays 深合并
//   - 写入只落本会话文件，不改全局配置，也不影响其它会话

export function normalizeSessionKey(value) {
  return String(value || '')
    .trim()
    .replace(/[\r\n]/g, '')
    .slice(0, 200)
}

function sessionConfigPath(sessionKey) {
  const key = normalizeSessionKey(sessionKey)
  if (!key) return ''
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 12)
  const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'session'
  return join(dirname(configPath()), 'sessions', `${safe}-${hash}.json`)
}

async function readJsonFile(file) {
  if (!file) return {}
  try {
    const raw = await readFile(file, 'utf8')
    const conf = JSON.parse(raw)
    return conf && typeof conf === 'object' && !Array.isArray(conf) ? conf : {}
  } catch {
    return {}
  }
}

/** 读会话有效配置：全局默认 + 会话覆盖（displays 按 serial 深合并） */
export async function readConfigForSession(sessionKey) {
  const base = await readConfig()
  const key = normalizeSessionKey(sessionKey)
  if (!key) return base
  const session = await readJsonFile(sessionConfigPath(key))
  const merged = { ...base, ...session }
  const baseDisplays = base.displays && typeof base.displays === 'object' && !Array.isArray(base.displays) ? base.displays : {}
  const sessionDisplays = session.displays && typeof session.displays === 'object' && !Array.isArray(session.displays) ? session.displays : {}
  if (Object.keys(baseDisplays).length || Object.keys(sessionDisplays).length) {
    merged.displays = { ...baseDisplays, ...sessionDisplays }
  }
  return merged
}

/** 写会话配置（不传 sessionKey 时退化为写全局配置，保持旧行为） */
export function writeConfigForSession(sessionKey, patch) {
  const key = normalizeSessionKey(sessionKey)
  if (!key) return writeConfig(patch)
  const task = configWriteChain.then(async () => {
    const file = sessionConfigPath(key)
    const current = await readJsonFile(file)
    const nextPatch = patch || {}
    const next = { ...current, ...nextPatch }
    const currentDisplays = current.displays && typeof current.displays === 'object' && !Array.isArray(current.displays) ? current.displays : {}
    const patchDisplays = nextPatch.displays && typeof nextPatch.displays === 'object' && !Array.isArray(nextPatch.displays) ? nextPatch.displays : null
    if (patchDisplays) next.displays = { ...currentDisplays, ...patchDisplays }
    try {
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${file}.tmp-${process.pid}`
      await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
      await rename(tmp, file)
    } catch {
      /* 配置写不进去不能影响设备主流程 */
    }
    return next
  })
  configWriteChain = task.catch(() => {})
  return task
}

/** serial（host:port）→ { ip, port } */
export function parseSerial(serial) {
  const text = String(serial || '')
  const m = text.match(/^([^:]+):(\d+)$/)
  if (!m) return { ip: '', port: null }
  return { ip: m[1], port: Number(m[2]) }
}

/** 解析目标设备 serial：env → 配置（会话优先）serial → 配置 host:port → 第一台在线设备 */
export async function resolveSerial(sessionKey) {
  const env = process.env.ROKID_REMOTE_SERIAL
  if (env) return env

  const conf = await readConfigForSession(sessionKey)
  if (typeof conf.serial === 'string' && conf.serial) return conf.serial
  if (conf.host && conf.port) return `${conf.host}:${conf.port}`

  const devices = await listDevices()
  const online = devices.find((d) => d.state === 'device') || devices[0]
  return online ? online.serial : null
}

/**
 * TCP 设备连接（serial 形如 192.168.4.173:5555）。
 * adb connect 失败时也可能以 0 退出（例如 `failed to connect ... Operation timed out`），
 * 所以必须看输出判断；write=false 时只探测，供调用方确认设备真的上线后再落盘。
 */
export async function connect(serial, options = {}) {
  const { write = true } = options
  if (!serial) return { serial, tried: false, ok: false }
  const target = String(serial)
  if (!target.includes(':')) return { serial: target, tried: false, ok: false }
  try {
    const out = await adbRaw(['connect', target], { timeout: 8000 })
    const text = String(out || '').trim()
    if (/failed to connect|unable to connect|cannot connect/i.test(text)) {
      return { serial: target, tried: true, ok: false, output: text }
    }
    if (write) {
      const { ip, port } = parseSerial(target)
      await writeConfig({ serial: target, host: ip, port })
    }
    return { serial: target, tried: true, ok: true, output: text }
  } catch (error) {
    return {
      serial: target,
      tried: true,
      ok: false,
      output: error instanceof Error ? error.message : String(error),
    }
  }
}

/** 断开 TCP 设备：清掉旧的 offline transport，重连时 adb 才能重新建链 */
export async function disconnect(serial) {
  if (!serial) return { serial, tried: false }
  const target = String(serial)
  if (!target.includes(':')) return { serial: target, tried: false }
  try {
    const out = await adbRaw(['disconnect', target], { timeout: 5000 })
    return { serial: target, tried: true, output: String(out).trim() }
  } catch (error) {
    return { serial: target, tried: true, output: error instanceof Error ? error.message : String(error) }
  }
}

/** 截屏 PNG Buffer */
export async function screencap(serial) {
  const raw = await adbRaw(['exec-out', 'screencap', '-p'], { serial, buffer: true, timeout: 15000 })
  return stripBinaryPrefix(raw)
}

/**
 * 多 display 设备上 `screencap -p` 会先打印一段 `[Warning] Multiple displays ...`
 * 文本再输出 PNG；直接当 PNG 返回会让前端拿到坏图。这里按文件签名截掉文本前缀。
 */
export function stripBinaryPrefix(buf) {
  if (!Buffer.isBuffer(buf)) return buf
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const i = buf.indexOf(png)
  if (i > 0) return buf.subarray(i)
  if (i === 0) return buf
  const jpeg = Buffer.from([0xff, 0xd8, 0xff])
  const j = buf.indexOf(jpeg)
  if (j > 0) return buf.subarray(j)
  return buf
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

/** 设备 Display 列表（dumpsys display），取不到时返回 [] */
export async function displayList(serial) {
  try {
    const out = await adbRaw(['shell', 'dumpsys', 'display'], { serial, timeout: 15000 })
    return usableDisplays(parseDisplays(out))
  } catch {
    return []
  }
}

/**
 * 设备状态的字段级 TTL。页面每 2s 轮询一次 /remote/state，每次全量探测是 4 条 adb
 * 命令（其中 dumpsys display 输出很大）；几个页签各自轮询就会把 WiFi adb 通道打满，
 * 反过来挤占 scrcpy 视频流，甚至把 adb 连接挤掉线（device not found）。
 */
export const DEVICE_TTL = { devices: 1000, info: 60_000, size: 30_000, displays: 10_000, battery: 30_000 }

/**
 * 设备概览：连接状态、详情、屏幕尺寸、Display 列表与目标 displayId。
 * options.config 可复用调用方已读到的配置（省一次文件读）；options.cache 传一个 Map
 * 即可按 serial 复用上次探测结果；探测失败时退回上一次成功的值，避免单次抖动把页面判离线。
 */
export async function deviceState(serial, options = {}) {
  const config = options.config || (await readConfig())
  const cache = options.cache || null
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const ttl = { ...DEVICE_TTL, ...(options.ttl || {}) }
  let slot = null
  if (cache) {
    slot = cache.get(serial) || {}
    cache.set(serial, slot)
  }
  const valueOf = (key) => (slot && slot[key] ? slot[key].value : undefined)
  const fresh = (key) => Boolean(slot && slot[key] && now - slot[key].at < ttl[key])
  const remember = (key, value) => {
    if (slot) slot[key] = { at: now, value }
    return value
  }

  let devices = valueOf('devices')
  let stale = false
  if (!Array.isArray(devices) || !fresh('devices')) {
    try {
      devices = remember('devices', await listDevices())
    } catch {
      // adb 这一下没回应：沿用上次设备列表（如果有），宁可短时间当成在线也不让页面来回闪
      if (Array.isArray(devices)) stale = true
      else devices = []
    }
  }

  const target = serial || null
  const online = Boolean(target) && devices.some((d) => d.serial === target && d.state === 'device')
  const { ip, port } = parseSerial(target)

  const base = {
    connected: online,
    serial: target,
    ip: ip || config.host || '',
    port: port || config.port || null,
    devices,
  }
  if (stale) base.stale = true
  if (!online) {
    return {
      ...base,
      info: {},
      model: '',
      size: null,
      displays: [],
      battery: null,
      displayId: null,
      capabilities: deviceCapabilities({}),
    }
  }

  let info = valueOf('info')
  if (info === undefined) info = parseDeviceInfo({})
  if (!fresh('info')) {
    try {
      const next = parseDeviceInfo(parseGetprop(await adbRaw(['shell', 'getprop'], { serial: target, timeout: 15000 })))
      // 空结果多半是 adb 断线边缘的失败响应（devices 还显示 online，getprop 已经空/失败）：
      // 不把空结果缓存满 60s，只留 2s 就重试，设备恢复后 SN/型号/系统很快回填。
      if (next.sn || next.model) info = remember('info', next)
      else if (slot) slot.info = { at: now - ttl.info + 2000, value: info }
    } catch {
      // getprop 失败（adb 刚断/刚连上）：同上，2s 后重试，不把空结果钉 60s
      if (slot) slot.info = { at: now - ttl.info + 2000, value: info }
    }
  }

  let size = valueOf('size')
  if (size === undefined) size = null
  if (!fresh('size')) {
    try {
      size = await screenSize(target)
    } catch {
      /* 尺寸取不到不影响主流程 */
    }
    size = remember('size', size ?? null)
  }

  let displays = valueOf('displays') || []
  if (!fresh('displays')) {
    const next = await displayList(target)
    // dumpsys 偶发失败时 displayList 返回 []：保留上次结果，2s 后再试，别把「离线/空屏」误报给页面
    if (next.length) displays = remember('displays', next)
    else if (slot) slot.displays = { at: now - ttl.displays + 2000, value: displays }
  }
  // 串口显示里拿不到 display 时，用 wm size 兜底成 display 0（与 master 默认 0 一致）
  if (!displays.length && size) displays = [{ id: 0, width: size.width, height: size.height }]

  // 电量：30s 缓存，dumpsys battery 很轻但别让每个 2s 轮询都跑一次
  let battery = valueOf('battery')
  if (battery === undefined) battery = null
  if (!fresh('battery')) {
    try {
      battery = parseBattery(await adbRaw(['shell', 'dumpsys', 'battery'], { serial: target, timeout: 8000 }))
    } catch {
      /* 电量取不到不影响主流程 */
    }
    battery = remember('battery', battery ?? null)
  }

  return {
    ...base,
    info,
    model: info.model,
    size,
    displays,
    battery,
    displayId: pickDisplayId(displays, preferredDisplayId(config, target)),
    capabilities: deviceCapabilities(info),
  }
}
