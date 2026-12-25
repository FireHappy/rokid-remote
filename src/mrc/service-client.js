// Rokid Remote —— 独立 MRC 服务发现 / 按需拉起 / 宿主代理辅助
//
// 宿主在收到 /remote/mrc/stream 时调用 ensureMrcService：
//   1. ROKID_REMOTE_MRC_SERVICE_URL 直接指定（测试/高级用法）；
//   2. 读取 <配置目录>/mrc-service.json 并健康检查，复用已有服务；
//   3. 否则 detached 拉起 standalone/mrc-service.js 并等待 registry 出现；
//   4. 失败返回 null → 宿主 fail-open 回退进程内 MrcHub。
// ROKID_REMOTE_MRC_SERVICE=0 彻底关闭独立服务（旧单进程模式）。

import { spawn } from 'node:child_process'
import { existsSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configPath } from '../device.js'
import {
  checkMrcServiceAuth,
  checkMrcServiceHealth,
  mrcRegistryPath,
  readRegistryFile,
} from './service.js'

let spawnFlight = null

/** 当前宿主应用标识（租约 owner 归属）：env 优先，其次 .app 包名 / 进程名推断 */
export function appLabel() {
  const fromEnv = process.env.ROKID_REMOTE_APP
  if (fromEnv) return fromEnv
  const exec = String(process.execPath || '')
  const bundle = exec.match(/\/([^/]+)\.app\/Contents\//)
  if (bundle) return bundle[1]
  const base = path.basename(exec).toLowerCase()
  if (base.includes('opencode')) return 'OpenCode'
  if (base.includes('deepseek')) return 'DeepSeek Harness'
  return 'node'
}

export function participantId() {
  return `${appLabel()}:${process.pid}`
}

function serviceScriptPath() {
  let file = fileURLToPath(import.meta.url)
  try {
    file = realpathSync(file)
  } catch {
    /* 保留原路径 */
  }
  return path.resolve(path.dirname(file), '../../standalone/mrc-service.js')
}

function launchDetached(script, env, log) {
  if (!existsSync(script)) {
    log && log(`[mrc-service] service script missing: ${script}`)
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
      log && log(`[mrc-service] spawn ${bin} failed, trying next`)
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

/** 控制用目标（stop/refresh）：不依赖健康探测，env URL 或 registry 直接返回 */
export function mrcControlTarget(opts = {}) {
  const envUrl = process.env.ROKID_REMOTE_MRC_SERVICE_URL
  if (envUrl) {
    return { url: String(envUrl).replace(/\/+$/, ''), token: process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN || '' }
  }
  const reg = readRegistryFile(opts.registryFile || mrcRegistryPath())
  if (reg && reg.url) return { url: String(reg.url).replace(/\/+$/, ''), token: reg.token || '' }
  return null
}

/** 发现健康可用的独立 MRC 服务；返回 { url, port, pid, ... } 或 null */
export async function discoverMrcService(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 800
  const envUrl = process.env.ROKID_REMOTE_MRC_SERVICE_URL
  if (envUrl) {
    const url = String(envUrl).replace(/\/+$/, '')
    const token = process.env.ROKID_REMOTE_MRC_SERVICE_TOKEN || ''
    const healthy = await checkMrcServiceHealth(url, timeoutMs)
    if (!healthy) return null
    // health 公开不校验 token；再用 token 探测控制面，缺/错 token 直接 fail-open 内嵌 Hub
    if (!(await checkMrcServiceAuth(url, token, timeoutMs))) return null
    return {
      ...healthy,
      url,
      token,
      external: true,
      reused: true,
    }
  }
  const file = opts.registryFile || mrcRegistryPath()
  const reg = readRegistryFile(file)
  if (!reg) return null
  // 健康探测失败先重试一次，避免服务事件循环短暂卡顿误判/误删 registry
  let healthy = await checkMrcServiceHealth(reg.url, timeoutMs)
  if (!healthy) {
    await new Promise((resolve) => setTimeout(resolve, 80))
    healthy = await checkMrcServiceHealth(reg.url, timeoutMs)
  }
  if (healthy) return { ...reg, ...healthy, reused: true }
  // 仅当 registry 指向的进程已死且文件仍指向同一地址时才清理；存活进程卡顿不删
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
 * 取得独立 MRC 服务，必要时按需拉起 detached 进程。
 * @param {{ log?: (msg:string)=>void, spawn?: boolean, spawnWaitMs?: number, timeoutMs?: number }} [opts]
 */
export async function ensureMrcService(opts = {}) {
  if (process.env.ROKID_REMOTE_MRC_SERVICE === '0') return null
  const existing = await discoverMrcService(opts)
  if (existing) return existing
  if (opts.spawn === false) return null
  // 显式指定服务地址但该服务不可用：不偷偷另起服务，直接让宿主 fail-open 回退内嵌 Hub
  if (process.env.ROKID_REMOTE_MRC_SERVICE_URL) return null
  if (!spawnFlight) {
    spawnFlight = (async () => {
      const env = {
        ...process.env,
        ROKID_REMOTE_CONFIG: process.env.ROKID_REMOTE_CONFIG || configPath(),
        ROKID_REMOTE_APP: process.env.ROKID_REMOTE_APP || appLabel(),
        ROKID_REMOTE_MRC_PARENT_PID: String(process.pid),
      }
      if (!launchDetached(serviceScriptPath(), env, opts.log)) return null
      const deadline = Date.now() + Number(opts.spawnWaitMs ?? 5000)
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        const found = await discoverMrcService({ ...opts, timeoutMs: 400 })
        if (found) return { ...found, reused: false }
      }
      opts.log && opts.log('[mrc-service] spawn timeout, fallback to embedded hub')
      return null
    })().finally(() => {
      spawnFlight = null
    })
  }
  return spawnFlight
}

export async function stopMrcService(serviceUrl, serial, reason = 'user-stop', token = '') {
  if (!serviceUrl) return null
  try {
    const res = await fetch(String(serviceUrl).replace(/\/+$/, '') + '/__rokid-mrc/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-rokid-mrc-token': token } : {}) },
      body: JSON.stringify({ serial, reason }),
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

export async function refreshMrcService(serviceUrl, serial, token = '') {
  if (!serviceUrl || !serial) return null
  try {
    const res = await fetch(String(serviceUrl).replace(/\/+$/, '') + '/__rokid-mrc/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-rokid-mrc-token': token } : {}) },
      body: JSON.stringify({ serial }),
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 把面板的 /remote/mrc/stream 查询参数补上宿主身份，指向独立服务 WS */
export function buildServiceStreamUrl(serviceUrl, panelUrl, ids = {}) {
  const base = String(serviceUrl).replace(/\/+$/, '').replace(/^http/i, 'ws')
  const params = new URLSearchParams(panelUrl.searchParams)
  // 不信任面板传入的 ownerId / token；serial 用宿主已解析出的实际值（面板可能省略 serial）
  params.delete('ownerId')
  params.delete('token')
  if (ids.serial) params.set('serial', String(ids.serial))
  params.set('clientId', ids.clientId)
  params.set('app', ids.app || appLabel())
  params.set('participant', ids.participant || participantId())
  params.set('pid', String(ids.pid || process.pid))
  if (ids.token) params.set('token', String(ids.token))
  return base + '/remote/mrc/stream?' + params.toString()
}
