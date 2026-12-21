// Rokid Remote —— OpenCode 服务端：本机 Web 宿主单例管理
//
// 在一个 OpenCode server 进程里，插件可能因多个 location 被 setup 多次，
// 也可能热重载；本机 Web 宿主按进程只保留一份（引用计数 + 可选保活）。
//
// 端口策略：首选 45731；被占用时只复用「同进程」已有宿主（探测 /__rokid-host 的 pid），
// 其它 OpenCode server / 旧进程 / 无关程序的端口不复用也不影响，顺延端口。
// 跨进程复用会让宿主随另一个进程退出而消失，所以不做。

import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REGISTRY_KEY = Symbol.for('opencode-rokid-remote.host')
const DEFAULT_PORT = 45731
const PORT_SPAN = 10

let cachedRoot = ''
let cachedStartLocalHost = null

// OpenCode 支持用软链把本地插件目录挂进 ~/.config/opencode/plugins/；此时 Bun 解析
// import.meta.url 仍指向软链路径，静态相对导入 ../lib/local-host.js 会失败。
// 用 realpath 解析出仓库真实目录后，再动态导入内核宿主。
function repoRoot() {
  if (cachedRoot) return cachedRoot
  let file = fileURLToPath(import.meta.url)
  try {
    file = realpathSync(file)
  } catch {
    /* 保留原路径 */
  }
  cachedRoot = path.resolve(path.dirname(file), '..')
  return cachedRoot
}

async function loadLocalHost() {
  if (cachedStartLocalHost) return cachedStartLocalHost
  const root = repoRoot()
  const file = path.join(root, 'lib/local-host.js')
  let suffix = ''
  try {
    // 插件热重载时 Bun 会按 URL 缓存模块；带上 mtime 让修改过的内核宿主重新加载
    suffix = `?mtime=${statSync(file).mtimeMs}`
  } catch {
    /* 忽略，按默认缓存 */
  }
  const module = await import(pathToFileURL(file).href + suffix)
  cachedStartLocalHost = module.startLocalHost
  return cachedStartLocalHost
}

function registry() {
  const store = globalThis
  if (!store[REGISTRY_KEY]) store[REGISTRY_KEY] = { entry: null, starting: null }
  return store[REGISTRY_KEY]
}

/** 探测地址上是否运行着 Rokid Remote 本机宿主；返回 { pid, name, port } 或 null。 */
async function probeHost(baseUrl, timeoutMs = 1000) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(baseUrl + '/__rokid-host', { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    const json = await res.json()
    if (!json || json.name !== 'rokid-remote-local-host') return null
    return json
  } catch {
    return null
  }
}

async function startWithFallback({ host, preferredPort, root, keepAlive }) {
  const startLocalHost = await loadLocalHost()
  const resolvedRoot = root || repoRoot()
  const candidates = []
  for (let i = 0; i < PORT_SPAN; i += 1) candidates.push(preferredPort + i)
  candidates.push(0)

  for (const port of candidates) {
    if (port !== 0) {
      try {
        const started = await startLocalHost({ host, port, root: resolvedRoot })
        return {
          url: started.url,
          host: started.host,
          port: started.port,
          reused: false,
          keepAlive,
          refs: 0,
          close: started.close,
        }
      } catch (error) {
        if (!error || error.code !== 'EADDRINUSE') throw error
        const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`
        const probed = await probeHost(baseUrl)
        if (probed && probed.pid === process.pid) {
          // 同进程的宿主（另一插件实例/旧模块）：复用，不拥有它的关闭权
          return { url: baseUrl, host, port, reused: true, keepAlive, refs: 0, close: async () => {} }
        }
        // 其它程序或其它 OpenCode server 进程：尝试下一个端口
      }
    } else {
      const started = await startLocalHost({ host, port: 0, root: resolvedRoot })
      return {
        url: started.url,
        host: started.host,
        port: started.port,
        reused: false,
        keepAlive,
        refs: 0,
        close: started.close,
      }
    }
  }
  throw new Error('rokid-remote: no free local port for web host')
}

async function dropStaleEntry(reg) {
  const entry = reg.entry
  if (!entry) return
  const alive = await probeHost(entry.url, 800)
  if (alive && alive.pid === process.pid) return
  reg.entry = null
  try {
    await entry.close()
  } catch {
    /* ignore */
  }
}

async function acquireHost(options) {
  const reg = registry()
  const host = options.host || process.env.ROKID_REMOTE_OPENCODE_HOST || '127.0.0.1'
  const preferredPort =
    Number(options.port || process.env.ROKID_REMOTE_OPENCODE_PORT || process.env.ROKID_REMOTE_WEB_PORT) || DEFAULT_PORT
  const keepAlive = options.keepAlive === true

  if (reg.entry) await dropStaleEntry(reg)
  if (!reg.entry) {
    reg.entry = await startWithFallback({ host, preferredPort, root: options.root, keepAlive })
  }
  if (keepAlive) reg.entry.keepAlive = true
  return reg.entry
}

/**
 * 取得（必要时启动）本机 Web 宿主。每次调用返回的 handle.release() 必须配对调用一次。
 *
 * @param {{ host?: string, port?: number, root?: string, keepAlive?: boolean }} [options]
 */
export async function ensureHost(options = {}) {
  const reg = registry()
  // 单飞：并发 setup（多 location / 热重载）共享同一次探测与启动，避免同时起多个宿主
  if (!reg.starting) {
    reg.starting = acquireHost(options).finally(() => {
      reg.starting = null
    })
  }
  const entry = await reg.starting
  if (options.keepAlive === true) entry.keepAlive = true
  entry.refs += 1

  let released = false
  return {
    url: entry.url,
    host: entry.host,
    port: entry.port,
    reused: entry.reused,
    async release() {
      if (released) return
      released = true
      entry.refs -= 1
      if (entry.refs <= 0 && reg.entry === entry && !entry.keepAlive) {
        reg.entry = null
        await entry.close()
      }
    },
  }
}

/** 关闭并清理进程内的宿主（测试/清理用）。 */
export async function shutdownHost() {
  const reg = registry()
  const entry = reg.entry
  reg.entry = null
  if (entry) {
    try {
      await entry.close()
    } catch {
      /* ignore */
    }
  }
}

/** 仅测试用：查看当前宿主注册状态。 */
export function hostRegistryState() {
  const reg = registry()
  return {
    hasEntry: Boolean(reg.entry),
    starting: Boolean(reg.starting),
    refs: reg.entry ? reg.entry.refs : 0,
    url: reg.entry ? reg.entry.url : '',
    keepAlive: reg.entry ? Boolean(reg.entry.keepAlive) : false,
  }
}
