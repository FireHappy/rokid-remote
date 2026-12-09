import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MrcUpstream } from '../src/mrc/upstream.js'

test('upstream: start 过程中 stop 会中止，不留下僵尸 viewer', async () => {
  let releaseStatus
  const calls = []
  const request = (url, init) => {
    calls.push(url)
    if (String(url).endsWith('/status')) {
      return new Promise((resolve) => {
        releaseStatus = () => resolve({ ok: true, json: async () => ({ mediaGeneration: 7 }) })
      })
    }
    return Promise.resolve({ ok: true, json: async () => ({ sdp: 'v=0' }) })
  }
  const upstream = new MrcUpstream({ base: 'http://192.0.2.1:18080', request, log: () => {} })
  const starting = upstream.start()
  // 等动态 import('werift') 完成、请求停在 /status 上
  for (let i = 0; i < 60 && !releaseStatus; i += 1) await new Promise((r) => setTimeout(r, 50))
  assert.ok(releaseStatus, 'start 应已到 /status 阶段')
  await upstream.stop()
  releaseStatus()
  await starting
  assert.equal(upstream.pc, null, '中止后不得留下 PeerConnection')
  assert.equal(calls.filter((url) => String(url).endsWith('/offer')).length, 0, 'stop 后不得再发 /offer')
})
