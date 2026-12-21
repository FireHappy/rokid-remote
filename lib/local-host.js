// Rokid Remote —— 本机 Web 宿主（node:http）
//
// 把 lib/index.js 的 /remote/* 路由与 WS 升级，以及命令中心的
// /remote/command/* 路由，挂到一个普通 node:http 服务上：
//   - standalone/server.js（独立 Web 版）直接使用
//   - opencode/host.mjs（OpenCode 插件服务端）在 OpenCode 进程内启动
//
// 最小 cordis shim：
//   ctx.webServer.register / registerUpgrade → 路由表
//   ctx.effect(fn) → 记录 dispose，close() 时逆序释放
//   ctx.connection.requestRejection → 本机直开不做登录围栏
//   ctx.tools.register → 空实现（命令中心工具由宿主侧各自注册）

import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as applyServer } from './index.js'
import { apply as applyCommandCenter } from '../plugins/command-center/lib/index.js'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function staticFilesOf(root) {
  return {
    '/': path.join(root, 'standalone/index.html'),
    '/standalone/index.html': path.join(root, 'standalone/index.html'),
    '/standalone/app.css': path.join(root, 'standalone/app.css'),
    '/client.js': path.join(root, 'lib/client.js'),
    '/vendor/react.js': path.join(root, 'node_modules/react/umd/react.production.min.js'),
    '/vendor/react-dom.js': path.join(root, 'node_modules/react-dom/umd/react-dom.production.min.js'),
  }
}

function sendFile(res, file) {
  readFile(file)
    .then((body) => {
      res.statusCode = 200
      res.setHeader('content-type', MIME[path.extname(file)] || 'application/octet-stream')
      res.setHeader('cache-control', 'no-store')
      res.end(body)
    })
    .catch((error) => {
      res.statusCode = 404
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('not found: ' + String(error && error.message ? error.message : error))
    })
}

/**
 * 启动本机 Web 宿主。
 *
 * @param {object} [options]
 * @param {string} [options.host] 监听地址，默认 127.0.0.1
 * @param {number} [options.port] 监听端口，0 表示系统分配
 * @param {string} [options.root] 仓库根目录（静态资源 / client.js / react UMD）
 * @param {boolean} [options.commandCenter] 是否挂载命令中心路由，默认 true
 * @returns {Promise<{url:string, host:string, port:number, close:()=>Promise<void>}>}
 */
export async function startLocalHost(options = {}) {
  const host = options.host || '127.0.0.1'
  const root = options.root || REPO_ROOT
  const port = options.port === undefined ? 45731 : Number(options.port)
  const includeCommandCenter = options.commandCenter !== false

  const routes = []
  const upgrades = []
  const disposers = []
  const sockets = new Set()
  let disposed = false

  const ctx = {
    connection: { requestRejection: () => undefined },
    tools: { register: () => () => {} },
    effect(fn) {
      const dispose = fn()
      let done = false
      const once = () => {
        if (done) return
        done = true
        if (typeof dispose === 'function') {
          try {
            dispose()
          } catch {
            /* dispose 失败不阻塞关闭 */
          }
        }
      }
      if (typeof dispose === 'function' && !disposed) disposers.push(once)
      return once
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {
          const index = routes.indexOf(route)
          if (index >= 0) routes.splice(index, 1)
        }
      },
      registerUpgrade(route) {
        upgrades.push(route)
        return () => {
          const index = upgrades.indexOf(route)
          if (index >= 0) upgrades.splice(index, 1)
        }
      },
    },
  }

  const staticFiles = staticFilesOf(root)
  let boundPort = 0

  const server = http.createServer((req, res) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url, 'http://localhost').pathname
    } catch {
      pathname = '/'
    }
    if (pathname === '/__rokid-host' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify({ ok: true, name: 'rokid-remote-local-host', pid: process.pid, port: boundPort }))
      return
    }
    const file = staticFiles[pathname]
    if (file && (req.method === 'GET' || req.method === 'HEAD')) return sendFile(res, file)
    const route = routes.find((item) => item.path === pathname && (item.kind === 'exact' || item.kind === undefined))
    if (route) {
      try {
        Promise.resolve(route.handler(req, res)).catch((error) => {
          if (!res.headersSent) {
            res.statusCode = 500
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message ? error.message : error) } }))
          } else {
            res.end()
          }
        })
      } catch (error) {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message ? error.message : error) } }))
        }
      }
      return
    }
    res.statusCode = 404
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: false, error: { code: 'not-found', message: 'not found' } }))
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  server.on('upgrade', (req, socket, head) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url, 'http://localhost').pathname
    } catch {
      pathname = '/'
    }
    const route = upgrades.find((item) => item.path === pathname)
    if (!route) {
      socket.destroy()
      return
    }
    Promise.resolve(route.handler(req, socket, head)).catch(() => socket.destroy())
  })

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
    server.listen(port, host)
  })

  try {
    applyServer(ctx)
    if (includeCommandCenter) applyCommandCenter(ctx)
  } catch (error) {
    disposed = true
    try {
      server.close()
    } catch {
      /* ignore */
    }
    throw error
  }

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  boundPort = actualPort
  const actualHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  const url = `http://${actualHost}:${actualPort}`

  async function close() {
    if (disposed) return
    disposed = true
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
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

  return { url, host: actualHost, port: actualPort, close }
}
