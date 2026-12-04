#!/usr/bin/env node
/**
 * Rokid Remote 端到端冒烟：鉴权 → 设备/显示 → 开流 → 帧率/关键帧 → 截屏 → 桥 →（可选）并发重连。
 *
 * 用法:
 *   node smoke.mjs 59176                 # 默认只读体检（复用现有会话，不动当前面板）
 *   node smoke.mjs 59176 --fresh         # 先停掉该设备的会话，从零起流（会打断正在看的画面）
 *   node smoke.mjs 59176 --concurrent    # 两个客户端同时接入，验证「只起一个会话/一个 server」
 *   node smoke.mjs 59176 --seconds=5 --min-fps=40 --json
 *
 * 退出码: 0=全过（skip 不算失败），1=有失败项。
 */
import fs from 'node:fs'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

const argv = process.argv.slice(2)
const positional = argv.filter((a) => !a.startsWith('--'))
const rawTarget = (positional[0] || '127.0.0.1:59176').replace(/^https?:\/\//, '')
const authority = rawTarget.includes(':') ? rawTarget : `127.0.0.1:${rawTarget}`
const flag = (name) => argv.includes('--' + name)
const opt = (name, def) => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='))
  return hit ? hit.slice(name.length + 3) : def
}

const SECONDS = Number(opt('seconds', 5))
const MIN_FPS = Number(opt('min-fps', 40))
const AS_JSON = flag('json')
const FRESH = flag('fresh')
const CONCURRENT = flag('concurrent')

const base = `http://${authority}`

function mintCookie() {
  const text = fs.readFileSync(process.env.HOME + '/.dsh/.credentials.yaml', 'utf8')
  const idx = text.indexOf('client-connection/browser-session')
  if (idx < 0) throw new Error('credentials.yaml 中找不到 client-connection/browser-session')
  const seg = text.slice(idx, idx + 800)
  const m = /secret:\s*([A-Za-z0-9_-]+)/.exec(seg)
  if (!m) throw new Error('该 credential 没有 secret 字段')
  const secret = Buffer.from(m[1], 'base64url')
  const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url')
  const payload = Buffer.from(
    JSON.stringify({ version: 1, authority, issuedAt: Date.now(), expiresAt: Date.now() + 7 * 864e5 }),
  ).toString('base64url')
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url')
  return `${name}=v1.${payload}.${sig}`
}

const results = []
function record(name, status, detail) {
  results.push({ name, status, detail })
  if (!AS_JSON) {
    const tag = status === 'ok' ? '[ok]  ' : status === 'skip' ? '[skip]' : '[FAIL]'
    console.log(`${tag} ${name}${detail ? ' — ' + detail : ''}`)
  }
}
const ok = (n, d) => record(n, 'ok', d)
const skip = (n, d) => record(n, 'skip', d)
const fail = (n, d) => record(n, 'fail', d)

async function getJson(path, timeoutMs = 10000) {
  const res = await fetch(base + path, {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text }
}

async function postJson(path, body, timeoutMs = 10000) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* 非 JSON */
  }
  return { status: res.status, json, text }
}

function openStream({ serial, displayId, socket } = {}) {
  const qs = new URLSearchParams()
  if (serial) qs.set('serial', serial)
  if (displayId !== undefined && displayId !== null) qs.set('displayId', String(displayId))
  qs.set('bitRate', '12000000')
  const ws = new WebSocket(`ws://${authority}/remote/stream?${qs}`, {
    headers: { Cookie: cookie },
  })
  // undici 的 WebSocket 默认把二进制给成 Blob；这里统一拿 ArrayBuffer
  ws.binaryType = 'arraybuffer'
  const st = { ws, t0: Date.now(), config: null, configAt: null, frames: 0, keys: 0, ends: [], errors: [] }
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') {
      let msg
      try {
        msg = JSON.parse(e.data)
      } catch {
        return
      }
      if (msg.type === 'config') {
        st.config = msg
        st.configAt = Date.now() - st.t0
      } else if (msg.type === 'end') {
        st.ends.push(msg.reason)
      }
    } else {
      st.frames += 1
      const buf = Buffer.from(e.data)
      if (buf.length > 0 && buf[0] === 1) st.keys += 1
    }
  }
  ws.onerror = () => st.errors.push('ws-error')
  return st
}

function closeStream(st) {
  try {
    st.ws.close()
  } catch {
    /* 已关闭 */
  }
}

const cookie = mintCookie()
if (!AS_JSON) console.log(`# 冒烟目标 ${base}`)

// 1) 设备与 display
let serial = opt('serial', null)
let displayId = null
try {
  const { json } = await getJson('/remote/state')
  const device = json && json.device
  if (!device || !device.connected) {
    fail('设备在线', 'device.connected=false')
  } else {
    serial = serial || device.serial
    displayId = device.displayId ?? null
    ok('设备在线', `${device.serial} · ${device.model || ''} · displayId=${displayId}`)
  }
} catch (error) {
  fail('设备在线', String(error && error.message))
}

// 2) 会话现状（可选 fresh 重置）
if (FRESH && serial) {
  try {
    await postJson('/remote/scrcpy/stop', { serial })
    await new Promise((r) => setTimeout(r, 1200))
    ok('已重置会话', '--fresh：停掉旧会话后重新起流')
  } catch (error) {
    skip('已重置会话', 'stop 调用失败：' + String(error && error.message))
  }
}

// 3) 开流：配置时间 + 帧率 + 关键帧
let streamA = null
let streamB = null
try {
  streamA = openStream({ serial, displayId })
  if (CONCURRENT) streamB = openStream({ serial, displayId })

  const deadline = Date.now() + 8000
  while (!streamA.config && Date.now() < deadline && streamA.ends.length === 0) {
    await new Promise((r) => setTimeout(r, 50))
  }
  if (!streamA.config) {
    fail('收到 config', streamA.ends.length ? '连接被关闭：' + streamA.ends.join(',') : '8s 内未收到 config')
  } else {
    ok('收到 config', `${streamA.config.width}x${streamA.config.height} · ${streamA.configAt}ms · codec=${streamA.config.codec}`)
  }

  const fpsStart = streamA.frames
  await new Promise((r) => setTimeout(r, SECONDS * 1000))
  const fps = (streamA.frames - fpsStart) / SECONDS
  if (streamA.frames > 0 && fps >= MIN_FPS) {
    ok('视频帧率', `${fps.toFixed(1)}fps（${SECONDS}s，阈值 ${MIN_FPS}）· 关键帧 ${streamA.keys}`)
  } else if (streamA.frames > 0) {
    fail('视频帧率', `${fps.toFixed(1)}fps 低于阈值 ${MIN_FPS}（关键帧 ${streamA.keys}）`)
  } else {
    fail('视频帧率', `0 帧（ends=${streamA.ends.join(',') || '无'}）`)
  }
  if (streamA.keys === 0 && streamA.frames > 0) fail('关键帧', '有帧但没有关键帧（解码器可能起不来）')
  if (streamA.ends.length) fail('直播期间未断开', '收到 end：' + streamA.ends.join(','))

  // 4) 服务端会话状态
  const { json } = await getJson('/remote/scrcpy')
  const session = json && Array.isArray(json.sessions) ? json.sessions.find((s) => !serial || s.serial === serial) : null
  if (session && session.running) {
    ok('服务端会话', `${session.scid} · ${session.transport} · ${session.width}x${session.height} · clients=${session.clients}`)
    if (session.transport === 'direct') ok('直连传输', 'transport=direct')
    else skip('直连传输', `当前 transport=${session.transport}（配置可能为 adb）`)
  } else {
    fail('服务端会话', '没有 running 的会话')
  }
} finally {
  if (streamA) closeStream(streamA)
}

// 5) 并发接入：只允许一个会话 / 一个设备端 server
if (CONCURRENT && streamB) {
  try {
    const fpsStart = streamB.frames
    await new Promise((r) => setTimeout(r, 3000))
    const got = streamB.frames - fpsStart
    if (got > 10) ok('并发客户端出帧', `第二个客户端 3s 内 ${got} 帧`)
    else fail('并发客户端出帧', `第二个客户端 3s 内仅 ${got} 帧`)
    if (streamA && streamB && streamA.ends.length === 0 && streamB.ends.length === 0) {
      ok('并发不互踢', '两个客户端都未被 end/evict')
    } else {
      fail('并发不互踢', `ends A=${streamA ? streamA.ends.join(',') : '-'} B=${streamB.ends.join(',')}`)
    }
    if (serial) {
      try {
        const out = execFileSync('adb', ['-s', serial, 'shell', "ps -A -o PID,ARGS | grep 'com.genymobile.scrcpy.Server' | grep -v grep | wc -l"], {
          encoding: 'utf8',
          timeout: 8000,
        }).trim()
        const n = Number(out)
        if (n === 1) ok('设备端 server 数', '1')
        else fail('设备端 server 数', `${out}（应为 1：并发 ensure 必须复用同一会话）`)
      } catch (error) {
        skip('设备端 server 数', 'adb 查询失败：' + String(error && error.message))
      }
    }
  } finally {
    closeStream(streamB)
  }
}

// 6) 截屏
try {
  const q = serial ? '?serial=' + encodeURIComponent(serial) : ''
  const res = await fetch(base + '/remote/screenshot' + q, {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(15000),
  })
  const buf = Buffer.from(await res.arrayBuffer())
  const png = buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  if (res.ok && png && buf.length > 5000) ok('截屏', `${buf.length} B PNG`)
  else fail('截屏', `HTTP ${res.status} · ${buf.length} B · png=${png}`)
} catch (error) {
  fail('截屏', String(error && error.message))
}

// 7) 桥（app 没开时跳过，不算失败）
try {
  const { json } = await postJson('/remote/bridge', { tool: 'sdk.health', args: {} }, 8000)
  if (json && json.ok) {
    const tools = (json.state && json.state.tools) || (json.data && json.data.tools) || []
    ok('测试桥', `sdk.health ok · tools=${tools.length}`)
  } else if (json && json.code === 'bridge-unreachable') {
    skip('测试桥', '桥不可达（目标 app 未运行/未带桥），跳过')
  } else {
    fail('测试桥', JSON.stringify(json).slice(0, 120))
  }
} catch (error) {
  fail('测试桥', String(error && error.message))
}

const failed = results.filter((r) => r.status === 'fail')
if (AS_JSON) {
  console.log(JSON.stringify({ target: base, ok: failed.length === 0, results }, null, 2))
} else {
  const passed = results.filter((r) => r.status === 'ok').length
  const skipped = results.filter((r) => r.status === 'skip').length
  console.log(`\n# 结果：${passed} 过 / ${failed.length} 败 / ${skipped} 跳过`)
}
process.exit(failed.length === 0 ? 0 : 1)
