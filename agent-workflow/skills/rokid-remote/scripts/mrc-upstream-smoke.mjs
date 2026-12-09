// MRC 上游冒烟：宿主作为唯一 viewer 连设备 MRC，8 秒内统计帧/关键帧/codec。
// 用法：node /tmp/mrc-upstream-smoke.mjs [baseUrl] [seconds]
import { MrcUpstream } from '../../../../src/mrc/upstream.js'

const base = process.argv[2] || 'http://192.168.3.102:18080'
const seconds = Number(process.argv[3] || 8)
const up = new MrcUpstream({ base, log: (...a) => console.log('[log]', ...a) })

let frames = 0
let keys = 0
let first = null
let codec = null
up.on('config', (c) => {
  codec = c.codec
  console.log('[config]', c.codec)
})
up.on('frame', (f) => {
  frames += 1
  if (f.key) keys += 1
  if (!first) first = f
})
up.on('state', (s) => console.log('[state]', s))
up.on('error', (e) => console.error('[error]', e.message))
up.on('closed', (r) => console.log('[closed]', r))

await up.start()
console.log('[started] viewerId=' + up.viewerId)
await new Promise((r) => setTimeout(r, seconds * 1000))
const stats = up.stats()
await up.stop()
const ok = stats.frames > 0 && Boolean(codec)
console.log('[result]', JSON.stringify({ ok, frames, keys, codec, firstKey: first?.key, stats }))
process.exit(ok ? 0 : 1)
