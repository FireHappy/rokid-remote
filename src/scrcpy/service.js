// Rokid Remote —— 独立本地 scrcpy 服务
//
// 背景：OpenCode / DSH 等宿主进程各自持有 ScrcpyHub，同一台设备会被多个进程各起一条
// scrcpy server；旧版启动前还会无条件 kill -9 设备上所有 scrcpy server，造成跨宿主互杀、
// 反复断线重连。本服务作为本机唯一 scrcpy gateway 持有 ScrcpyHub（每设备一路上游），
// 面板经宿主 `/remote/stream` 代理接入；配合抢占式租约 active/standby，只有激活窗口收帧解码。
//
// registry：<配置目录>/scrcpy-service.json（0600，含随机鉴权 token），原子写 tmp+rename。

import { randomBytes, timingSafeEqual } from 'node:crypto'
import http from 'node:http'
import path from 'node:path'
import { configPath, deviceStreamKey } from '../device.js'
import { upgradeToWebSocket } from '../ws.js'
import { DEFAULT_LEASE_TTL_MS, DeviceLease } from '../lease.js'
import { readRegistryFile, removeRegistryFile, writeRegistryFile } from '../mrc/service.js'
import { ScrcpyHub } from './hub.js'

export const SCRCPY_SERVICE_NAME = 'rokid-remote-scrcpy-service'
export const DEFAULT_SCRCPY_SERVICE_PORT = 45740

export function scrcpyRuntimeDir() {
  return path.dirname(configPath())
}

export function scrcpyRegistryPath() {
  return path.join(scrcpyRuntimeDir(), 'scrcpy-service.json')
}

export function scrcpyLeaseDir() {
  return path.join(scrcpyRuntimeDir(), 'scrcpy-leases')
}

export function readScrcpyRegistryFile(file = scrcpyRegistryPath()) {
  return readRegistryFile(file)
}

export { readRegistryFile, writeRegistryFile, removeRegistryFile }

/** 探测一个 scrcpy 服务地址是否健康；返回服务信息或 null */
export async function checkScrcpyServiceHealth(url, timeoutMs = 800) {
  if (!url) return null
  const base = String(url).replace(/\/+$/, '')
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(base + '/__rokid-scrcpy/health', { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    const json = await res.json()
    if (!json || json.name !== SCRCPY_SERVICE_NAME || json.ok !== true) return null
    return { ...json, url: base }
  } catch {
    return null
  }
}

/** 带 token 验证控制面可用性 */
export async function checkScrcpyServiceAuth(url, token, timeoutMs = 800) {
  if (!url || !token) return false
  const base = String(url).replace(/\/+$/, '')
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(base + '/__rokid-scrcpy/state', {
      headers: { 'x-rokid-scrcpy-token': String(token) },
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
 * 创建（尚未 listen 的）独立 scrcpy 服务实例。
 * 测试可注入 createSession / resolveDisplayId / port=0 / runtimeDir 隔离。
 */
export async function createScrcpyService(options = {}) {
  const host = options.host || process.env.ROKID_REMOTE_SCRCPY_SERVICE_HOST || '127.0.0.1'
  const configuredPort =
    options.port !== undefined
      ? Number(options.port)
      : Number(process.env.ROKID_REMOTE_SCRCPY_SERVICE_PORT) || DEFAULT_SCRCPY_SERVICE_PORT
  const runtimeDir = options.runtimeDir || scrcpyRuntimeDir()
  const registryFile = options.registryFile || path.join(runtimeDir, 'scrcpy-service.json')
  const log = options.log ?? (() => {})
  const startedAt = Date.now()
  const app = options.app || process.env.ROKID_REMOTE_APP || 'service'
  const participant = options.participant || { id: `service:${process.pid}`, app, pid: process.pid }
  const token = options.token ? String(options.token) : randomBytes(16).toString('hex')
  const tokenMatches = (candidate) => {
    const a = Buffer.from(String(candidate || ''))
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
  }
  const requestToken = (req, url) =>
    (req.headers && req.headers['x-rokid-scrcpy-token']) || (url && url.searchParams.get('token')) || ''
  const authorized = (req, url) => tokenMatches(requestToken(req, url))
  const scrcpyTtl =
    Number(options.leaseTtlMs ?? process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS) > 0
      ? Number(options.leaseTtlMs ?? process.env.ROKID_REMOTE_SCRCPY_LEASE_TTL_MS)
      : Number(process.env.ROKID_REMOTE_LEASE_TTL_MS) > 0
        ? Number(process.env.ROKID_REMOTE_LEASE_TTL_MS)
        : DEFAULT_LEASE_TTL_MS
  const lease =
    options.lease ??
    new DeviceLease({
      dir: options.leaseDir || path.join(runtimeDir, 'scrcpy-leases'),
      ttlMs: scrcpyTtl,
      now: options.now,
    })

  const hub = new ScrcpyHub({
    log,
    keyFor: options.keyFor || ((serial) => deviceStreamKey(serial)),
    resolveDisplayId: options.resolveDisplayId,
    resolveTransport: options.resolveTransport,
    transport: options.transport,
    tcpHost: options.tcpHost,
    adbBin: options.adbBin || process.env.ROKID_REMOTE_ADB,
    serverJar: options.serverJar || process.env.ROKID_REMOTE_SCRCPY_SERVER,
    serverVersion: options.serverVersion || process.env.ROKID_REMOTE_SCRCPY_VERSION,
    maxSize: options.maxSize ?? (Number(process.env.ROKID_REMOTE_MAX_SIZE) || undefined),
    bitRate: options.bitRate ?? (Number(process.env.ROKID_REMOTE_BIT_RATE) || undefined),
    maxFps: options.maxFps ?? (Number(process.env.ROKID_REMOTE_MAX_FPS) || undefined),
    maxClients: options.maxClients ?? (Number(process.env.ROKID_REMOTE_MAX_CLIENTS) || 0),
    crop: options.crop,
    createSession: options.createSession,
    cleanupStale: options.cleanupStale === true,
    lease,
    participant,
    leaseCheckMs: options.leaseCheckMs,
    idleStopMs: options.idleStopMs,
    bgGraceMs: options.bgGraceMs,
    activeArbitration: options.activeArbitration,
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
        key: entry.key,
        clients: entry.clients.size,
        active: entry.activeConn
          ? {
              ownerId: entry.activeConn.ownerId,
              role: entry.activeConn.scrcpyRole,
              presence: entry.activeConn.presence,
            }
          : null,
        lease: lease.peek(entry.key),
        session: entry.session ? entry.session.state : { running: false, serial: entry.serial },
      })
    }
    return {
      ok: true,
      name: SCRCPY_SERVICE_NAME,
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
    if (pathname === '/__rokid-scrcpy/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true,
        name: SCRCPY_SERVICE_NAME,
        pid: process.pid,
        port: boundPort,
        startedAt,
      })
    }
    if (!authorized(req, urlObj)) {
      return sendJson(res, 401, { ok: false, error: { code: 'unauthorized', message: 'missing or invalid token' } })
    }
    if (pathname === '/__rokid-scrcpy/state' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, stateOf())
    }
    if (pathname === '/__rokid-scrcpy/stop' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const raw = body.serial ? String(body.serial) : ''
      if (raw) await hub.stop(raw).catch(() => {})
      else await hub.stop().catch(() => {})
      return sendJson(res, 200, { ok: true, serial: raw || null })
    }
    if (pathname === '/__rokid-scrcpy/refresh' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const raw = body.serial ? String(body.serial) : ''
      const reset = raw ? await hub.reset(raw).catch(() => false) : false
      return sendJson(res, 200, { ok: true, serial: raw || null, reset })
    }
    if (pathname === '/__rokid-scrcpy/touch' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const raw = body.serial ? String(body.serial) : ''
      const message = body.message && typeof body.message === 'object' ? body.message : null
      const ownerId = body.ownerId ? String(body.ownerId) : ''
      if (!raw || !message) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'serial/message 必填' } })
      }
      const result = hub.handleClientMessage(raw, JSON.stringify(message), ownerId || null)
      return sendJson(res, 200, { ok: Boolean(result && result.ok), result })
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
    if (url.pathname !== '/remote/stream') {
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
    if (!rawSerial) {
      const conn = upgradeToWebSocket(req, socket, head, {})
      if (conn) {
        conn.text(JSON.stringify({ type: 'error', message: 'serial 必填' }))
        conn.close(1011, 'no-serial')
      }
      return
    }
    const displayParam = url.searchParams.get('displayId')
    const displayId = displayParam === null ? undefined : Number(displayParam)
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
    const streamOverrides = {
      maxSize: Number(url.searchParams.get('maxSize')) || undefined,
      bitRate: Number(url.searchParams.get('bitRate')) || undefined,
      maxFps: Number(url.searchParams.get('maxFps')) || undefined,
      displayId: Number.isInteger(displayId) && displayId >= 0 ? displayId : undefined,
      sessionKey: url.searchParams.get('session') || '',
      presence: initialPresence,
    }
    let conn = null
    conn = upgradeToWebSocket(req, socket, head, {
      onMessage: (data, isText) => {
        if (!isText) return
        const raw = data.toString('utf8')
        let msg = null
        try {
          msg = JSON.parse(raw)
        } catch {
          msg = null
        }
        if (msg && msg.type === 'presence') {
          hub.updatePresence(rawSerial, conn, msg)
        } else if (msg && msg.type === 'touch') {
          hub.handleClientMessage(rawSerial, raw, conn)
        } else if (msg && msg.type === 'refresh') {
          hub.reset(rawSerial).catch(() => {})
        }
      },
      onClose: (info) => {
        if (conn) hub.removeClient(rawSerial, conn, info && info.reason ? String(info.reason) : '')
      },
      onError: (error) => log('[scrcpy-service] stream error: ' + (error && error.message)),
    })
    if (!conn) return
    Promise.resolve(hub.addClient(rawSerial, conn, streamOverrides)).catch((error) => {
      try {
        conn.text(JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : String(error) }))
        conn.close(1011, 'scrcpy-start-failed')
      } catch {
        /* ignore */
      }
      try {
        hub.removeClient(rawSerial, conn, 'start-failed')
      } catch {
        /* ignore */
      }
    })
  })

  async function listen() {
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
      log(`[scrcpy-service] WARNING: binding non-loopback host ${host}; stream/token reachable on network`)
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
    boundPort = typeof address === 'object' && address ? address.port : configuredPort
    const actualHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
    const url = `http://${actualHost}:${boundPort}`
    if (options.writeRegistry !== false) {
      writeRegistryFile(registryFile, {
        version: 1,
        name: SCRCPY_SERVICE_NAME,
        url,
        host: actualHost,
        port: boundPort,
        pid: process.pid,
        startedAt,
        token,
      })
    }
    started = true
    return { url, host: actualHost, port: boundPort }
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
      const actualHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
      return `http://${actualHost}:${boundPort}`
    },
    get port() {
      return boundPort
    },
    state: stateOf,
  }
}
