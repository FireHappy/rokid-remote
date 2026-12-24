// Rokid Remote —— 宿主剪贴板桥（/remote/clipboard）测试
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { apply } from '../lib/index.js'
import { freePort } from '../src/scrcpy/session.js'

function request(port, method, routePath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request(
      {
        port,
        host: '127.0.0.1',
        method,
        path: routePath,
        headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
      },
      (res) => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          raw += chunk
        })
        res.on('end', () => {
          let json = null
          try {
            json = JSON.parse(raw)
          } catch {
            json = raw
          }
          resolve({ status: res.statusCode, json })
        })
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('/remote/clipboard：宿主进程写系统剪贴板（webview clipboard 被拒时兜底）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-clipboard-'))
  const outFile = path.join(dir, 'clip.txt')
  const fakeClip = path.join(dir, 'clip-cmd')
  writeFileSync(
    fakeClip,
    `#!/bin/sh\n/bin/cat > "${outFile}"\n`,
  )
  chmodSync(fakeClip, 0o755)
  const saved = {
    cmd: process.env.ROKID_REMOTE_CLIPBOARD_CMD,
    config: process.env.ROKID_REMOTE_CONFIG,
  }
  process.env.ROKID_REMOTE_CLIPBOARD_CMD = fakeClip
  process.env.ROKID_REMOTE_CONFIG = path.join(dir, 'config.json')

  const routes = new Map()
  const disposers = []
  const ctx = {
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      registerUpgrade() {
        return () => {}
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  apply(ctx)
  assert.ok(routes.has('/remote/clipboard'))
  const port = await freePort()
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname
    const handler = routes.get(pathname)
    if (!handler) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    Promise.resolve(handler(req, res)).catch((error) => {
      res.statusCode = 500
      res.end(String(error && error.message))
    })
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  try {
    const sn = '2301082635000162'
    const res = await request(port, 'POST', '/remote/clipboard', { text: sn })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    assert.equal(res.json.length, sn.length)
    assert.equal(readFileSync(outFile, 'utf8'), sn)

    const empty = await request(port, 'POST', '/remote/clipboard', {})
    assert.equal(empty.status, 400)
    assert.equal(empty.json.error.code, 'bad-request')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    if (saved.cmd === undefined) delete process.env.ROKID_REMOTE_CLIPBOARD_CMD
    else process.env.ROKID_REMOTE_CLIPBOARD_CMD = saved.cmd
    if (saved.config === undefined) delete process.env.ROKID_REMOTE_CONFIG
    else process.env.ROKID_REMOTE_CONFIG = saved.config
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
  }
})
