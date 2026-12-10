// Rokid Remote —— 独立 Web 版宿主（本机浏览器直开）
//
// 复用 lib/index.js 的全部 /remote/* 路由与 src/（scrcpy / MRC / bridge），
// 只是把 DSH 的 cordis 宿主换成最小 shim：
//   ctx.webServer.register / registerUpgrade → 普通 node:http 路由
//   ctx.effect → 进程退出时统一 dispose
//   ctx.connection.requestRejection → 本机直开不做登录围栏
//
// 用法：node standalone/server.js
//       ROKID_REMOTE_WEB_PORT=45731 ROKID_REMOTE_WEB_HOST=127.0.0.1

import http from 'node:http'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply as applyServer } from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.ROKID_REMOTE_WEB_PORT) || 45731
const host = process.env.ROKID_REMOTE_WEB_HOST || '127.0.0.1'

const routes = []
const upgrades = []
let disposed = false

const ctx = {
  connection: { requestRejection: () => undefined },
  effect(fn) {
    const dispose = fn()
    if (disposed && typeof dispose === 'function') dispose()
    return dispose
  },
  webServer: {
    register(route) {
      routes.push(route)
      return () => {}
    },
    registerUpgrade(route) {
      upgrades.push(route)
      return () => {}
    },
  },
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const staticFiles = {
  '/': path.join(root, 'standalone/index.html'),
  '/standalone/index.html': path.join(root, 'standalone/index.html'),
  '/standalone/app.css': path.join(root, 'standalone/app.css'),
  '/client.js': path.join(root, 'lib/client.js'),
  '/vendor/react.js': path.join(root, 'node_modules/react/umd/react.production.min.js'),
  '/vendor/react-dom.js': path.join(root, 'node_modules/react-dom/umd/react-dom.production.min.js'),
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

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname
  const file = staticFiles[pathname]
  if (file && (req.method === 'GET' || req.method === 'HEAD')) return sendFile(res, file)
  const route = routes.find((item) => item.path === pathname && (item.kind === 'exact' || item.kind === undefined))
  if (route) return void route.handler(req, res)
  res.statusCode = 404
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(JSON.stringify({ ok: false, error: { code: 'not-found', message: 'not found' } }))
})

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url, 'http://localhost').pathname
  const route = upgrades.find((item) => item.path === pathname)
  if (!route) {
    socket.destroy()
    return
  }
  Promise.resolve(route.handler(req, socket, head)).catch(() => socket.destroy())
})

applyServer(ctx)
console.log(`[rokid-remote] standalone web: http://${host}:${port}`)
server.listen(port, host)

function shutdown() {
  disposed = true
  server.close()
  setTimeout(() => process.exit(0), 200).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
