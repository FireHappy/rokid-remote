// Rokid Remote —— 独立 scrcpy 服务进程入口
//
// 用法：node standalone/scrcpy-service.js
// 环境变量：ROKID_REMOTE_CONFIG / ROKID_REMOTE_SCRCPY_SERVICE_PORT（默认 45740）/ ROKID_REMOTE_APP
//
// 由宿主 src/scrcpy/service-client.js 按需 detached 拉起；也可手动常驻运行。
// 监听后写 <配置目录>/scrcpy-service.json；退出时清理。

import { linkSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  readConfigForSession,
  displayList,
  pickDisplayId,
  preferredDisplayId,
} from '../src/device.js'
import {
  DEFAULT_SCRCPY_SERVICE_PORT,
  checkScrcpyServiceHealth,
  createScrcpyService,
  readRegistryFile,
  scrcpyRegistryPath,
  scrcpyRuntimeDir,
} from '../src/scrcpy/service.js'

const log = (msg) => {
  if (process.env.ROKID_REMOTE_SCRCPY_SERVICE_QUIET === '1') return
  console.error(`[rokid-remote] ${msg}`)
}

const lockFile = path.join(scrcpyRuntimeDir(), 'scrcpy-service.lock')

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readLock() {
  try {
    const data = JSON.parse(readFileSync(lockFile, 'utf8'))
    return data && data.pid ? data : null
  } catch {
    return null
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tryCreateLock() {
  const tmp = `${lockFile}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { mode: 0o600 })
  try {
    linkSync(tmp, lockFile)
    return true
  } catch (error) {
    if (error && error.code === 'EEXIST') return false
    throw error
  } finally {
    try {
      unlinkSync(tmp)
    } catch {
      /* ignore */
    }
  }
}

/** 返回 'ok' | 'busy' | 'error' */
async function acquireLock() {
  try {
    mkdirSync(scrcpyRuntimeDir(), { recursive: true, mode: 0o700 })
  } catch {
    return 'error'
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (tryCreateLock()) return 'ok'
    } catch {
      return 'error'
    }
    let st = null
    try {
      st = statSync(lockFile)
    } catch {
      continue
    }
    const lock = readLock()
    if (lock && lock.pid && lock.pid !== process.pid) {
      if (pidAlive(lock.pid)) return 'busy'
      try {
        rmSync(lockFile, { force: true })
      } catch {
        /* ignore */
      }
      continue
    }
    if (st && Date.now() - st.mtimeMs < 2000) {
      await sleep(50)
      continue
    }
    try {
      rmSync(lockFile, { force: true })
    } catch {
      /* ignore */
    }
  }
  return 'error'
}

function releaseLock() {
  try {
    const lock = readLock()
    if (lock && Number(lock.pid) === process.pid) rmSync(lockFile, { force: true })
  } catch {
    /* ignore */
  }
}

const acquired = await acquireLock()
if (acquired === 'busy') {
  log('scrcpy service already running/starting; exit')
  process.exit(0)
}
if (acquired !== 'ok') {
  log('failed to acquire scrcpy service lock; exit')
  process.exit(1)
}

const existingReg = readRegistryFile(scrcpyRegistryPath())
if (existingReg && existingReg.pid !== process.pid) {
  const healthy = await checkScrcpyServiceHealth(existingReg.url, 600)
  if (healthy) {
    log(`scrcpy service already healthy at ${existingReg.url}`)
    releaseLock()
    process.exit(0)
  }
  if (!pidAlive(Number(existingReg.pid))) {
    try {
      rmSync(scrcpyRegistryPath(), { force: true })
    } catch {
      /* ignore */
    }
  }
}

// 与插件入口保持一致：按设备/会话解析目标 Display（动态跟随 + 眼镜屏裁左眼）与传输方式（direct/adb）
const resolveDisplayId = async (serial, sessionKey) => {
  const conf = await readConfigForSession(sessionKey)
  const displays = await displayList(serial)
  return { displays, displayId: pickDisplayId(displays, preferredDisplayId(conf, serial)) }
}
const resolveTransport = async (_serial, sessionKey) => {
  const conf = await readConfigForSession(sessionKey).catch(() => ({}))
  return conf.scrcpyTransport === 'direct' ? 'direct' : 'adb'
}

let service = null
const preferred = Number(process.env.ROKID_REMOTE_SCRCPY_SERVICE_PORT) || DEFAULT_SCRCPY_SERVICE_PORT
const createOptions = { log, resolveDisplayId, resolveTransport }
try {
  service = await createScrcpyService({ ...createOptions, port: preferred })
  await service.listen()
} catch (error) {
  if (error && error.code === 'EADDRINUSE') {
    const reg = readRegistryFile(scrcpyRegistryPath())
    if (reg && (await checkScrcpyServiceHealth(reg.url, 600))) {
      log(`port ${preferred} occupied by healthy scrcpy service at ${reg.url}`)
      releaseLock()
      process.exit(0)
    }
    log(`port ${preferred} busy, falling back to ephemeral port`)
    service = await createScrcpyService({ ...createOptions, port: 0 })
    await service.listen()
  } else {
    releaseLock()
    throw error
  }
}

log(`scrcpy service listening at ${service.url}`)

const parentPid = Number(process.env.ROKID_REMOTE_SCRCPY_PARENT_PID) || 0
if (parentPid > 0) {
  const parentTimer = setInterval(() => {
    if (pidAlive(parentPid)) return
    // 首个拉起服务的宿主退出时，若其它宿主仍有面板在线则继续服务，直到最后一个客户端离开
    let hasClients = false
    try {
      for (const entry of service.hub.entries.values()) {
        if (entry.clients && entry.clients.size > 0) {
          hasClients = true
          break
        }
      }
    } catch {
      hasClients = false
    }
    if (hasClients) return
    log(`parent host pid=${parentPid} gone; exit`)
    shutdown(0).catch(() => process.exit(0))
  }, 2000)
  if (typeof parentTimer.unref === 'function') parentTimer.unref()
}

let closing = false
async function shutdown(code = 0) {
  if (closing) return
  closing = true
  try {
    await service.close()
  } catch {
    /* ignore */
  }
  releaseLock()
  process.exit(code)
}

process.on('SIGINT', () => shutdown(0))
process.on('SIGTERM', () => shutdown(0))
process.on('exit', releaseLock)
