// Rokid Remote —— MRC 播放页同源反代测试（假 MRC 设备 + 真 http）
//
// 覆盖：/remote/mrc/viewer 的 HTML 改写（端点前缀 + EventSource 关闭）、
//       /remote/mrc/viewer/status 与 /remote/mrc/viewer/offer 的透传。

import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { apply } from '../lib/index.js'
import { freePort } from '../src/scrcpy/session.js'

function makeCtx() {
  const routes = new Map()
  const ctx = {
    connection: { requestRejection: () => undefined },
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
      registerUpgrade() {
        return () => undefined
      },
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
  }
  return { ctx, routes }
}

function call(port, method, routePath, body) {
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
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw }))
      },
    )
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

test('MRC 播放页同源反代：HTML 改写 + status/offer 透传', async () => {
  const mrcPort = await freePort()
  const fakeHtml = [
    '<!doctype html><html><head><title>MRC</title></head><body>',
    '<video id="remoteVideo"></video>',
    '<script>',
    'fetch("/status", { cache: "no-store" })',
    'new EventSource("/events?viewerId=x")',
    'fetch("/offer", { method: "POST", body: JSON.stringify({ sdp: 1 }) })',
    '</script></body></html>',
  ].join('\n')

  const fake = http.createServer((req, res) => {
    if (req.url === '/video') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(fakeHtml)
      return
    }
    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ state: 'streaming', width: 1920, height: 1080 }))
      return
    }
    if (req.url === '/offer') {
      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk
      })
      req.on('end', () => {
        let parsed = null
        try {
          parsed = JSON.parse(raw)
        } catch {
          parsed = null
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, echo: parsed }))
      })
      return
    }
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((resolve) => fake.listen(mrcPort, '127.0.0.1', resolve))

  const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
  const tmp = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-viewer-'))
  const fakeAdb = path.join(tmp, 'adb')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const stateFile = path.join(tmp, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ port: null }))
  const envKeys = [
    'ROKID_REMOTE_SERIAL',
    'ROKID_REMOTE_MRC_PORT',
    'ROKID_REMOTE_ADB',
    'ROKID_REMOTE_CONFIG',
    'FAKE_ADB_STATE',
    'FAKE_ADB_SERVER',
    'FAKE_ADB_FORWARDS',
    'FAKE_ADB_DEVICES',
  ]
  const saved = {}
  for (const key of envKeys) saved[key] = process.env[key]
  process.env.ROKID_REMOTE_SERIAL = '127.0.0.1:5555'
  process.env.ROKID_REMOTE_MRC_PORT = String(mrcPort)
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = path.join(tmp, 'config.json')
  process.env.FAKE_ADB_STATE = stateFile
  process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
  process.env.FAKE_ADB_FORWARDS = path.join(tmp, 'forwards.json')
  process.env.FAKE_ADB_DEVICES = ['List of devices attached', '127.0.0.1:5555\tdevice', ''].join('\n')

  try {
    const { ctx, routes } = makeCtx()
    apply(ctx)
    assert.ok(routes.has('/remote/mrc/viewer'), '应注册 /remote/mrc/viewer')
    assert.ok(routes.has('/remote/mrc/viewer/status'), '应注册 /remote/mrc/viewer/status')
    assert.ok(routes.has('/remote/mrc/viewer/offer'), '应注册 /remote/mrc/viewer/offer')

    const port = await freePort()
    const server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://localhost').pathname
      const handler = routes.get(pathname)
      if (!handler) {
        res.statusCode = 404
        res.end('not found')
        return
      }
      handler(req, res)
    })
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))

    try {
      const html = await call(port, 'GET', '/remote/mrc/viewer')
      assert.equal(html.status, 200)
      assert.match(html.headers['content-type'], /text\/html/)
      assert.ok(html.body.includes('fetch("/remote/mrc/viewer/status'), '应改写 status 端点')
      assert.ok(html.body.includes('fetch("/remote/mrc/viewer/offer'), '应改写 offer 端点')
      assert.ok(html.body.includes('window.EventSource=undefined'), '应关闭 SSE')
      assert.ok(html.body.includes('id="remoteVideo"'), '应保留视频元素')
      assert.ok(!html.body.includes('fetch("/status"'), '不应残留原始 status 端点')

      const status = await call(port, 'GET', '/remote/mrc/viewer/status')
      assert.equal(status.status, 200)
      assert.deepEqual(JSON.parse(status.body), { state: 'streaming', width: 1920, height: 1080 })

      const offer = await call(port, 'POST', '/remote/mrc/viewer/offer', { sdp: 'v=0' })
      assert.equal(offer.status, 200)
      assert.deepEqual(JSON.parse(offer.body), { ok: true, echo: { sdp: 'v=0' } })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(tmp, { recursive: true, force: true })
    await new Promise((resolve) => fake.close(resolve))
  }
})
