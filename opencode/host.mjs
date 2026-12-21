// Rokid Remote —— OpenCode 服务端：本机 Web 宿主单例管理
//
// 在一个 OpenCode server 进程里，插件可能因多个 location 被 setup 多次，
// 也可能热重载；本机 Web 宿主只启动一份（引用计数），全部释放后关闭。
// 首选端口被占用时优先探测是否已有 Rokid Remote 宿主可复用；否则顺延端口。

import { realpathSync } from 'node:fs'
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
  const module = await import(pathToFileURL(path.join(root, 'lib/local-host.js')).href)
  cachedStartLocalHost = module.startLocalHost
  return cachedStartLocalHost
}

function registry() {
  const store = globalThis
  if (!store[REGISTRY_KEY]) store[REGISTRY_KEY] = { entry: null, starting: null }
  return store[REGISTRY_KEY]
}

async function probeRokid(baseUrl) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1200)
    if (typeof timer.unref === 'function') timer.unref()
    const res = await fetch(baseUrl + '/remote/state', { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return false
    const json = await res.json()
    return Boolean(json && json.ok === true && json.device && typeof json.device === 'object')
  } catch {
    return false
  }
}

async function startWithFallback({ host, preferredPort, root }) {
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
          refs: 0,
          close: started.close,
        }
      } catch (error) {
        if (!error || error.code !== 'EADDRINUSE') throw error
        const baseUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${port}`
        if (await probeRokid(baseUrl)) {
          return { url: baseUrl, host, port, reused: true, refs: 0, close: async () => {} }
        }
        // 端口被其它程序占用：尝试下一个
      }
    } else {
      const started = await startLocalHost({ host, port: 0, root: resolvedRoot })
      return {
        url: started.url,
        host: started.host,
        port: started.port,
        reused: false,
        refs: 0,
        close: started.close,
      }
    }
  }
  throw new Error('rokid-remote: no free local port for web host')
}

/**
 * 取得（必要时启动）本机 Web 宿主。每次调用返回的 handle.release() 必须配对调用一次。
 *
 * @param {{ host?: string, port?: number, root?: string }} [options]
 */
export async function ensureHost(options = {}) {
  const reg = registry()
  const host = options.host || process.env.ROKID_REMOTE_OPENCODE_HOST || '127.0.0.1'
  const preferredPort =
    Number(options.port || process.env.ROKID_REMOTE_OPENCODE_PORT || process.env.ROKID_REMOTE_WEB_PORT) || DEFAULT_PORT

  if (!reg.entry && !reg.starting) {
    reg.starting = startWithFallback({ host, preferredPort, root: options.root })
      .then((entry) => {
        reg.entry = entry
        reg.starting = null
        return entry
      })
      .catch((error) => {
        reg.starting = null
        throw error
      })
  }
  const entry = reg.entry || (await reg.starting)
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
      if (entry.refs <= 0 && reg.entry === entry) {
        reg.entry = null
        await entry.close()
      }
    },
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
  }
}
