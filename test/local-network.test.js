// Rokid Remote —— 本地网络权限/curl 探测辅助测试
import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { isLocalNetworkBlockedError, probeUrlWithCurl } from '../src/mrc/local-network.js'

test('local-network: 识别 EHOSTUNREACH/ENETUNREACH（含 cause.code），不误判普通网络错误', () => {
  assert.equal(isLocalNetworkBlockedError(Object.assign(new Error('connect'), { code: 'EHOSTUNREACH' })), true)
  assert.equal(
    isLocalNetworkBlockedError(Object.assign(new Error('fetch failed'), { cause: { code: 'ENETUNREACH' } })),
    true,
  )
  assert.equal(isLocalNetworkBlockedError(new Error('EHOSTUNREACH: no route')), true)
  assert.equal(isLocalNetworkBlockedError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })), false)
  assert.equal(isLocalNetworkBlockedError(null), false)
})

test('local-network: probeUrlWithCurl 可探测本机 HTTP（macOS）', { skip: process.platform !== 'darwin' }, async () => {
  const server = http.createServer((req, res) => {
    if (req.url !== '/status') {
      res.writeHead(404)
      res.end('not found')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ state: 'streaming' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    assert.equal(await probeUrlWithCurl(`http://127.0.0.1:${port}/status`, 1000), true)
    assert.equal(await probeUrlWithCurl(`http://127.0.0.1:${port}/missing`, 1000), false, '-f 对 404 返回失败')
    assert.equal(await probeUrlWithCurl('http://127.0.0.1:1/status', 500), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
