// Rokid Remote —— 独立 Web 版宿主（本机浏览器直开）
//
// 复用 lib/local-host.js：lib/index.js 的 /remote/* 路由、命令中心
// /remote/command/* 路由，以及 src/（scrcpy / MRC / bridge）。
//
// 用法：node standalone/server.js
//       ROKID_REMOTE_WEB_PORT=45731 ROKID_REMOTE_WEB_HOST=127.0.0.1

import { startLocalHost } from '../lib/local-host.js'

const port = Number(process.env.ROKID_REMOTE_WEB_PORT) || 45731
const host = process.env.ROKID_REMOTE_WEB_HOST || '127.0.0.1'

const server = await startLocalHost({ host, port })
console.log(`[rokid-remote] standalone web: ${server.url}`)

let closing = false
async function shutdown() {
  if (closing) return
  closing = true
  try {
    await server.close()
  } catch {
    /* ignore */
  }
  setTimeout(() => process.exit(0), 200).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
