// Rokid Remote —— 独立本地 MRC 服务
//
// 背景：设备侧 mrc-server 只允许一个 WebRTC viewer（maxViewers=1）。DSH / OpenCode /
// standalone 各宿主进程原先各自创建 MrcHub + 上游，同一台设备会被多个进程反复 takeover。
// 本服务作为本机唯一 MRC gateway 进程持有 MrcHub（每个 serial 一路上游），各宿主面板的
// `/remote/mrc/stream` 通过宿主代理接入；配合 src/lease.js 的抢占式租约，聚焦页面
// 可直接抢走流，失焦页面无竞争时不断流。
//
// 发现：服务监听后把 { url, port, pid, startedAt } 原子写入
// <配置目录>/mrc-service.json；宿主读取后做健康检查再复用。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { configPath, deviceStreamKey, parseSerial } from '../device.js'
import { upgradeToWebSocket } from '../ws.js'
import { MrcHub } from './hub.js'
import { isLocalNetworkBlockedError, probeUrlWithCurl } from './local-network.js'
import { DeviceLease } from '../lease.js'

export const MRC_SERVICE_NAME = 'rokid-remote-mrc-service'
export const DEFAULT_MRC_SERVICE_PORT = 45739

export function mrcRuntimeDir() {
  return path.dirname(configPath())
}

export function mrcRegistryPath() {
  return path.join(mrcRuntimeDir(), 'mrc-service.json')
}

export function mrcLeaseDir() {
  return path.join(mrcRuntimeDir(), 'mrc-leases')
}

export function readRegistryFile(file = mrcRegistryPath()) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (!data || typeof data !== 'object' || !data.url) return null
    return data
  } catch {
    return null
  }
}

export function writeRegistryFile(file, info) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 })
  try {
    renameSync(tmp, file)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
    throw error
  }
}

export function removeRegistryFile(file = mrcRegistryPath(), pid = process.pid) {
  try {
    const current = readRegistryFile(file)
    if (current && pid && Number(current.pid) !== Number(pid)) return false
    rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

/** 探测一个 MRC 服务地址是否健康；返回服务信息或 null */
export async function checkMrcServiceHealth(url, timeoutMs = 800) {
  if (!url) return null
  const base = String(url).replace(/\/+$/, '')
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(base + '/__rokid-mrc/health', { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    const json = await res.json()
    if (!json || json.name !== MRC_SERVICE_NAME || json.ok !== true) return null
    return { ...json, url: base }
  } catch {
    return null
  }
}

/** 带 token 验证服务控制面可用性（env URL 发现时防止 token 缺失/错误导致 WS 401 循环） */
export async function checkMrcServiceAuth(url, token, timeoutMs = 800) {
  if (!url || !token) return false
  const base = String(url).replace(/\/+$/, '')
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(base + '/__rokid-mrc/state', {
      headers: { 'x-rokid-mrc-token': String(token) },
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) return false
    const json = await res.json()
    return Boolean(json && json.ok === true)
  } catch {
    return false
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 1_000_000) {
        resolve({})
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
  })
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * 创建（尚未 listen 的）独立 MRC 服务实例。
 * 测试可注入 createUpstream/resolveBase/lease/port=0 隔离端口与上游。
 */
export async function createMrcService(options = {}) {
  const host = options.host || process.env.ROKID_REMOTE_MRC_SERVICE_HOST || '127.0.0.1'
  const configuredPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.ROKID_REMOTE_MRC_SERVICE_PORT) || DEFAULT_MRC_SERVICE_PORT
  const runtimeDir = options.runtimeDir || mrcRuntimeDir()
  const registryFile = options.registryFile || path.join(runtimeDir, 'mrc-service.json')
  const log = options.log ?? (() => {})
  const startedAt = Date.now()
  const app = options.app || process.env.ROKID_REMOTE_APP || 'service'
  const participant = options.participant || { id: `service:${process.pid}`, app, pid: process.pid }
  // 本机服务鉴权 token：写进 0600 registry，宿主读 registry 后用于控制端点与 WS 升级；
  // 防止本机任意网页（WebSocket 不受同源读取限制 / no-cors POST）连入抢占或停止 MRC 流。
  const token = options.token ? String(options.token) : randomBytes(16).toString('hex')
  const tokenMatches = (candidate) => {
    const a = Buffer.from(String(candidate || ''))
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const requestToken = (req, url) =>
    (req.headers && req.headers['x-rokid-mrc-token']) || (url && url.searchParams.get('token')) || ''
  const authorized = (req, url) => tokenMatches(requestToken(req, url))
  const lease =
    options.lease ??
    new DeviceLease({
      dir: options.leaseDir || path.join(runtimeDir, 'mrc-leases'),
      ttlMs: options.leaseTtlMs,
      now: options.now,
    })
  const mrcPort = Number(options.mrcPort ?? process.env.ROKID_REMOTE_MRC_PORT ?? 18080)
  const resolveBase =
    options.resolveBase ??
    ((serial) => {
      const text = String(serial || '').trim()
      const ip = /^ip:/i.test(text) ? text.slice(3) : parseSerial(text).ip
      return ip ? `http://${ip}:${mrcPort}` : null
    })

  // 本地网络权限失效检测：Node fetch 报 EHOSTUNREACH、但系统 curl 能访问同一设备 →
  // 说明不是设备离线，而是当前服务进程失去了 macOS 本地网络权限；交给入口退出让其它宿主重新拉起。
  let localNetworkProbeBusy = false
  let localNetworkReported = false
  const reportLocalNetworkBlocked = (serial, error) => {
    if (!options.onLocalNetworkBlocked || localNetworkReported || localNetworkProbeBusy) return
    if (!isLocalNetworkBlockedError(error)) return
    const base = resolveBase(serial)
    if (!base) return
    localNetworkProbeBusy = true
    probeUrlWithCurl(base + '/status', 1500)
      .then((reachable) => {
        if (!reachable) return
        localNetworkReported = true
        try {
          options.onLocalNetworkBlocked({ serial, base, error })
        } catch {
          /* 回调失败不影响服务 */
        }
      })
      .finally(() => {
        localNetworkProbeBusy = false
      })
  }
  const hub = new MrcHub({
    log,
    resolveBase,
    lease,
    participant,
    leaseCheckMs: options.leaseCheckMs,
    graceMs: options.graceMs,
    bgGraceMs: options.bgGraceMs,
    retryMs: options.retryMs,
    retryMaxMs: options.retryMaxMs,
    keepaliveMs: options.keepaliveMs,
    onConnected: options.onConnected,
    onStartError: (serial, error) => reportLocalNetworkBlocked(serial, error),
    createUpstream: options.createUpstream,
  })

  const sockets = new Set()
  let boundPort = 0
  let closed = false
  let started = false

  const stateOf = () => {
    const entries = []
    for (const entry of hub.entries.values()) {
      entries.push({
        serial: entry.serial,
        state: entry.state,
        clients: entry.clients.size,
        active: entry.activeConn
          ? {
              ownerId: entry.activeConn.ownerId,
              role: entry.activeConn.mrcRole,
              presence: entry.activeConn.presence,
            }
          : null,
        lease: lease.peek(entry.serial),
      })
    }
    return {
      ok: true,
      name: MRC_SERVICE_NAME,
      pid: process.pid,
      port: boundPort,
      startedAt,
      entries,
    }
  }

  const server = http.createServer(async (req, res) => {
    let pathname = '/'
    let urlObj = null
    try {
      urlObj = new URL(req.url, 'http://localhost')
      pathname = urlObj.pathname
    } catch {
      pathname = '/'
    }
    if (pathname === '/__rokid-mrc/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true,
        name: MRC_SERVICE_NAME,
        pid: process.pid,
        port: boundPort,
        startedAt,
      })
    }
    if (!authorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'missing or invalid token' } })
    }
    if (pathname === '/__rokid-mrc/state' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, stateOf())
    }
    if (pathname === '/__rokid-mrc/device-status' && (req.method === 'GET' || req.method === 'HEAD')) {
      const serial = deviceStreamKey(urlObj.searchParams.get('serial') || '')
      const base = serial ? resolveBase(serial) : null
      if (!base) {
        return sendJson(res, 404, { ok: false, error: { code: 'no-device-ip', message: '设备没有可用 IP' } })
      }
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 1600)
        if (typeof timer.unref === 'function') timer.unref()
        let response
        try {
          response = await fetch(base + '/status', { signal: controller.signal })
        } finally {
          clearTimeout(timer)
        }
        if (!response.ok) {
          return sendJson(res, 502, {
            ok: false,
            error: { code: 'device-status-http', message: 'status HTTP ' + response.status },
          })
        }
        const status = await response.json().catch(() => ({}))
        return sendJson(res, 200, { ok: true, serial, status })
      } catch (error) {
        const blocked = isLocalNetworkBlockedError(error)
        if (blocked) reportLocalNetworkBlocked(serial, error)
        return sendJson(res, 502, {
          ok: false,
          error: {
            code: blocked ? 'local-network-blocked' : 'device-status-failed',
            message: error instanceof Error ? error.message : String(error),
          },
        })
      }
    }
    if (pathname === '/__rokid-mrc/stop' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const serial = deviceStreamKey(body.serial ? String(body.serial) : '')
      if (!serial) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'serial 必填' } })
      await hub.stop(serial, body.reason ? String(body.reason) : 'user-stop').catch(() => {})
      return sendJson(res, 200, { ok: true, serial })
    }
    if (pathname === '/__rokid-mrc/refresh' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const serial = deviceStreamKey(body.serial ? String(body.serial) : '')
      if (serial) hub.requestKeyframe(serial)
      return sendJson(res, 200, { ok: true, serial })
    }
    return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: 'not found' } })
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  server.on('upgrade', (req, socket, head) => {
    let url
    try {
      url = new URL(req.url, 'http://localhost')
    } catch {
      socket.destroy()
      return
    }
    if (url.pathname !== '/remote/mrc/stream') {
      socket.destroy()
      return
    }
    if (!authorized(req, url)) {
      try {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      } catch {
        /* ignore */
      }
      socket.destroy()
      return
    }
    const rawSerial = url.searchParams.get('serial') || ''
    const serial = deviceStreamKey(rawSerial)
    if (!rawSerial || !serial) {
      const conn = upgradeToWebSocket(req, socket, head, {})
      if (conn) {
        conn.text(JSON.stringify({ type: 'error', message: 'serial 必填' }))
        conn.close(1011, 'no-serial')
      }
      return
    }
    const initialPresence = {
      visible: url.searchParams.get('visible') !== '0',
      focused: url.searchParams.get('focused') !== '0',
      since: Number(url.searchParams.get('since')) || undefined,
      interactAt: Number(url.searchParams.get('interactAt')) || 0,
      clientId: url.searchParams.get('clientId') || undefined,
      app: url.searchParams.get('app') || undefined,
      participant: url.searchParams.get('participant') || undefined,
      pid: Number(url.searchParams.get('pid')) || undefined,
    }
    let conn = null
    conn = upgradeToWebSocket(req, socket, head, {
      onMessage: (data, isText) => {
        if (!isText) return
        try {
          const msg = JSON.parse(data.toString('utf8'))
          if (msg && msg.type === 'refresh') hub.requestKeyframe(serial)
          else if (msg && msg.type === 'presence') hub.updatePresence(serial, conn, msg)
        } catch {
          /* 非 JSON 忽略 */
        }
      },
      onClose: (info) => {
        if (conn) hub.unsubscribe(serial, conn, info ? info.reason || '' : '')
      },
      onError: (error) => log('[mrc-service] stream error: ' + (error && error.message)),
    })
    if (!conn) return
    hub.subscribe(serial, conn, initialPresence)
  })

  let actualHost = host
  let actualPort = configuredPort

  async function listen() {
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      log(`[mrc-service] WARNING: binding non-loopback host ${host}; MRC stream/token will be reachable on the network`)
    }
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(configuredPort, host)
    })
    const address = server.address()
    actualPort = typeof address === 'object' && address ? address.port : configuredPort
    boundPort = actualPort
    actualHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
    const url = `http://${actualHost}:${actualPort}`
    if (options.writeRegistry !== false) {
      writeRegistryFile(registryFile, {
        version: 1,
        name: MRC_SERVICE_NAME,
        url,
        host: actualHost,
        port: actualPort,
        pid: process.pid,
        startedAt,
        token,
      })
    }
    started = true
    return { url, host: actualHost, port: actualPort }
  }

  async function close() {
    if (closed) return
    closed = true
    if (started && options.writeRegistry !== false) {
      try {
        removeRegistryFile(registryFile, process.pid)
      } catch {
        /* ignore */
      }
    }
    try {
      await hub.dispose()
    } catch {
      /* ignore */
    }
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
    }
    sockets.clear()
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  }

  return {
    hub,
    lease,
    server,
    token,
    startedAt,
    listen,
    close,
    get url() {
      return `http://${actualHost}:${actualPort}`
    },
    get port() {
      return actualPort
    },
    state: stateOf,
  }
}
