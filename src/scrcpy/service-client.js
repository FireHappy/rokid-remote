// Rokid Remote —— 独立 scrcpy 服务发现 / 按需拉起 / 宿主代理辅助
//
// 1. ROKID_REMOTE_SCRCPY_SERVICE_URL 直接指定（测试/高级用法）；
// 2. 读取 <配置目录>/scrcpy-service.json 并健康检查，复用已有服务；
// 3. 否则 detached 拉起 standalone/scrcpy-service.js 并等待 registry 出现；
// 4. 失败返回 null → 宿主 fail-open 回退进程内 ScrcpyHub。
// ROKID_REMOTE_SCRCPY_SERVICE=0 彻底关闭独立服务（旧单进程模式）。

import { spawn } from 'node:child_process'
import { existsSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configPath } from '../device.js'
import { appLabel, participantId } from '../mrc/service-client.js'
import {
  checkScrcpyServiceAuth,
  checkScrcpyServiceHealth,
  readRegistryFile,
  scrcpyRegistryPath,
} from './service.js'

let spawnFlight = null

export { appLabel, participantId }

function serviceScriptPath() {
  let file = fileURLToPath(import.meta.url)
  try {
    file = realpathSync(file)
  } catch {
    /* 保留原路径 */
  }
  return path.resolve(path.dirname(file), '../../standalone/scrcpy-service.js')
}

function launchDetached(script, env, log) {
  if (!existsSync(script)) {
    log && log(`[scrcpy-service] service script missing: ${script}`)
    return false
  }
  const bins = []
  if (process.env.ROKID_REMOTE_NODE) bins.push(process.env.ROKID_REMOTE_NODE)
  bins.push('node')
  const exec = process.execPath
  if (exec && !bins.includes(exec) && /node|bun/i.test(path.basename(exec))) bins.push(exec)
  let index = 0
  const tryNext = () => {
    if (index >= bins.length) return
    const bin = bins[index]
    index += 1
    let child
    try {
      child = spawn(bin, [script], { detached: true, stdio: 'ignore', env })
    } catch {
      tryNext()
      return
    }
    child.on('error', () => {
      log && log(`[scrcpy-service] spawn ${bin} failed, trying next`)
      tryNext()
    })
    child.unref()
  }
  tryNext()
  return true
}

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch {
    return false
  }
}

/** 控制用目标（stop/refresh/touch/state）：不依赖健康探测 */
export function scrcpyControlTarget(opts = {}) {
  const envUrl = process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL
  if (envUrl) {
    return { url: String(envUrl).replace(/\/+$/, ''), token: process.env.ROKID_REMOTE_SCRCPY_SERVICE_TOKEN || '' }
  }
  const reg = readRegistryFile(opts.registryFile || scrcpyRegistryPath())
  if (reg && reg.url) return { url: String(reg.url).replace(/\/+$/, ''), token: reg.token || '' }
  return null
}

/** 发现健康可用的独立 scrcpy 服务；返回 { url, port, pid, ... } 或 null */
export async function discoverScrcpyService(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 800
  const envUrl = process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL
  if (envUrl) {
    const url = String(envUrl).replace(/\/+$/, '')
    const token = process.env.ROKID_REMOTE_SCRCPY_SERVICE_TOKEN || ''
    const healthy = await checkScrcpyServiceHealth(url, timeoutMs)
    if (!healthy) return null
    if (!(await checkScrcpyServiceAuth(url, token, timeoutMs))) return null
    return { ...healthy, url, token, external: true, reused: true }
  }
  const file = opts.registryFile || scrcpyRegistryPath()
  const reg = readRegistryFile(file)
  if (!reg) return null
  let healthy = await checkScrcpyServiceHealth(reg.url, timeoutMs)
  if (!healthy) {
    await new Promise((resolve) => setTimeout(resolve, 80))
    healthy = await checkScrcpyServiceHealth(reg.url, timeoutMs)
  }
  if (healthy) {
    // health 公开不鉴权，必须再用 registry token 验证控制面；token 不匹配按不可用 fail-open 回退内嵌 Hub
    if (await checkScrcpyServiceAuth(reg.url, reg.token, timeoutMs)) {
      return { ...reg, ...healthy, reused: true }
    }
    return null
  }
  const again = readRegistryFile(file)
  if (again && again.url === reg.url && !pidAlive(again.pid)) {
    try {
      rmSync(file, { force: true })
    } catch {
      /* ignore */
    }
  }
  return null
}

/**
 * 取得独立 scrcpy 服务，必要时按需拉起 detached 进程。
 * @param {{ log?: (msg:string)=>void, spawn?: boolean, spawnWaitMs?: number, timeoutMs?: number }} [opts]
 */
export async function ensureScrcpyService(opts = {}) {
  if (process.env.ROKID_REMOTE_SCRCPY_SERVICE === '0') return null
  const existing = await discoverScrcpyService(opts)
  if (existing) return existing
  if (opts.spawn === false) return null
  if (process.env.ROKID_REMOTE_SCRCPY_SERVICE_URL) return null
  if (!spawnFlight) {
    spawnFlight = (async () => {
      const env = {
        ...process.env,
        ROKID_REMOTE_CONFIG: process.env.ROKID_REMOTE_CONFIG || configPath(),
        ROKID_REMOTE_APP: process.env.ROKID_REMOTE_APP || appLabel(),
        ROKID_REMOTE_SCRCPY_PARENT_PID: String(process.pid),
      }
      if (!launchDetached(serviceScriptPath(), env, opts.log)) return null
      const deadline = Date.now() + Number(opts.spawnWaitMs ?? 5000)
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        const found = await discoverScrcpyService({ ...opts, timeoutMs: 400 })
        if (found) return { ...found, reused: false }
      }
      opts.log && opts.log('[scrcpy-service] spawn timeout, fallback to embedded hub')
      return null
    })().finally(() => {
      spawnFlight = null
    })
  }
  return spawnFlight
}

export async function stopScrcpyService(serviceUrl, serial = '', reason = 'user-stop', token = '') {
  if (!serviceUrl) return null
  try {
    const res = await fetch(String(serviceUrl).replace(/\/+$/, '') + '/__rokid-scrcpy/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-rokid-scrcpy-token': token } : {}) },
      body: JSON.stringify({ serial: serial || '', reason }),
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export async function refreshScrcpyService(serviceUrl, serial, token = '') {
  if (!serviceUrl || !serial) return null
  try {
    const res = await fetch(String(serviceUrl).replace(/\/+$/, '') + '/__rokid-scrcpy/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-rokid-scrcpy-token': token } : {}) },
      body: JSON.stringify({ serial }),
      signal: AbortSignal.timeout(2500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export async function touchScrcpyService(serviceUrl, serial, message, token = '', ownerId = '') {
  if (!serviceUrl || !serial || !message) return null
  try {
    const res = await fetch(String(serviceUrl).replace(/\/+$/, '') + '/__rokid-scrcpy/touch', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-rokid-scrcpy-token': token } : {}) },
      body: JSON.stringify({ serial, message, ownerId }),
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export async function fetchScrcpyServiceState(serviceUrl, token = '') {
  if (!serviceUrl) return null
  try {
    const res = await fetch(String(serviceUrl).replace(/\/+$/, '') + '/__rokid-scrcpy/state', {
      headers: token ? { 'x-rokid-scrcpy-token': token } : {},
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return null
    const json = await res.json()
    return json && json.ok ? json : null
  } catch {
    return null
  }
}

/** 把面板的 /remote/stream 查询参数补上宿主身份，指向独立服务 WS */
export function buildScrcpyServiceStreamUrl(serviceUrl, panelUrl, ids = {}) {
  const base = String(serviceUrl).replace(/\/+$/, '').replace(/^http/i, 'ws')
  const params = new URLSearchParams(panelUrl.searchParams)
  params.delete('ownerId')
  params.delete('token')
  if (ids.serial) params.set('serial', String(ids.serial))
  params.set('clientId', ids.clientId)
  params.set('app', ids.app || appLabel())
  params.set('participant', ids.participant || participantId())
  params.set('pid', String(ids.pid || process.pid))
  if (ids.token) params.set('token', String(ids.token))
  return base + '/remote/stream?' + params.toString()
}
