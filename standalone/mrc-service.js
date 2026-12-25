// Rokid Remote —— 独立 MRC 服务进程入口
//
// 用法：node standalone/mrc-service.js
// 环境变量：ROKID_REMOTE_CONFIG / ROKID_REMOTE_MRC_PORT /
//          ROKID_REMOTE_MRC_SERVICE_PORT（默认 45739）/ ROKID_REMOTE_APP
//
// 由宿主 src/mrc/service-client.js 按需 detached 拉起；也可手动常驻运行。
// 监听后写 <配置目录>/mrc-service.json；退出时清理。

import { linkSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  DEFAULT_MRC_SERVICE_PORT,
  checkMrcServiceHealth,
  createMrcService,
  mrcRegistryPath,
  mrcRuntimeDir,
  readRegistryFile,
} from '../src/mrc/service.js'

const log = (msg) => {
  if (process.env.ROKID_REMOTE_MRC_SERVICE_QUIET === '1') return
  console.error(`[rokid-remote] ${msg}`)
}

const lockFile = path.join(mrcRuntimeDir(), 'mrc-service.lock')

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
    // 先写完整内容再 link 到 lockFile：link 原子失败 EEXIST，不会出现「空锁文件被误判陈旧」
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
    mkdirSync(mrcRuntimeDir(), { recursive: true, mode: 0o700 })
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
      // 持锁进程仍存活：说明已有服务在启动/运行，直接退出，不抢锁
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
  log('MRC service already running/starting; exit')
  process.exit(0)
}
if (acquired !== 'ok') {
  log('failed to acquire MRC service lock; exit')
  process.exit(1)
}

// 已有健康服务（例如上次进程残留 registry）：不重复起
const existingReg = readRegistryFile()
if (existingReg && existingReg.pid !== process.pid) {
  const healthy = await checkMrcServiceHealth(existingReg.url, 600)
  if (healthy) {
    log(`MRC service already healthy at ${existingReg.url}`)
    releaseLock()
    process.exit(0)
  }
  // 仅当 registry 指向死进程时清理陈旧文件
  if (!pidAlive(Number(existingReg.pid))) {
    try {
      rmSync(mrcRegistryPath(), { force: true })
    } catch {
      /* ignore */
    }
  }
}

let service = null
const preferred = Number(process.env.ROKID_REMOTE_MRC_SERVICE_PORT) || DEFAULT_MRC_SERVICE_PORT
const createOptions = {
  log,
  onLocalNetworkBlocked: ({ serial }) => {
    log(`local network permission blocked for ${serial}; exit for host failover`)
    shutdown(0).catch(() => process.exit(0))
  },
}
try {
  service = await createMrcService({ ...createOptions, port: preferred })
  await service.listen()
} catch (error) {
  if (error && error.code === 'EADDRINUSE') {
    const reg = readRegistryFile()
    if (reg && (await checkMrcServiceHealth(reg.url, 600))) {
      log(`port ${preferred} occupied by healthy MRC service at ${reg.url}`)
      releaseLock()
      process.exit(0)
    }
    log(`port ${preferred} busy, falling back to ephemeral port`)
    service = await createMrcService({ ...createOptions, port: 0 })
    await service.listen()
  } else {
    releaseLock()
    throw error
  }
}

log(`MRC service listening at ${service.url}`)

// 宿主进程退出后不再保留孤立的 MRC 服务：旧进程的 macOS 本地网络权限会随宿主/App 失效，
// 退出后由仍在运行的宿主重新拉起一个绑定当前权限上下文的新服务。
const parentPid = Number(process.env.ROKID_REMOTE_MRC_PARENT_PID) || 0
if (parentPid > 0) {
  const parentTimer = setInterval(() => {
    if (!pidAlive(parentPid)) {
      log(`parent host pid=${parentPid} gone; exit`)
      shutdown(0).catch(() => process.exit(0))
    }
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
