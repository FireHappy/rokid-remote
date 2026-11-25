#!/usr/bin/env node
/**
 * Rokid Remote 一次性体检：设备状态 / scrcpy 会话 / 桥工具清单。
 *
 * 用法: node probe.mjs <GUI端口|host:port> [--json]
 *   例: node probe.mjs 56217
 *
 * 输出: 设备连接的 serial/display、scrcpy 会话（transport/尺寸/clients/frames）、
 *       桥 sdk.health 的 app/tools；任何一个失败会打印该段的错误原因。
 */
import fs from 'node:fs'
import crypto from 'node:crypto'

const target = (process.argv[2] || '').replace(/^https?:\/\//, '')
if (!target) {
  console.error('用法: node probe.mjs <GUI端口|host:port>')
  process.exit(1)
}
const authority = target.includes(':') ? target : `127.0.0.1:${target}`
const base = `http://${authority}`
const asJson = process.argv.includes('--json')

function cookie() {
  const text = fs.readFileSync(process.env.HOME + '/.dsh/.credentials.yaml', 'utf8')
  const idx = text.indexOf('client-connection/browser-session')
  if (idx < 0) throw new Error('找不到 browser-session credential')
  const m = /secret:\s*([A-Za-z0-9_-]+)/.exec(text.slice(idx, idx + 800))
  if (!m) throw new Error('credential 没有 secret')
  const secret = Buffer.from(m[1], 'base64url')
  const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url')
  const payload = Buffer.from(
    JSON.stringify({ version: 1, authority, issuedAt: Date.now(), expiresAt: Date.now() + 7 * 864e5 }),
  ).toString('base64url')
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url')
  return `${name}=v1.${payload}.${sig}`
}

const headers = { cookie: cookie(), 'content-type': 'application/json' }

async function get(path) {
  const r = await fetch(base + path, { headers })
  const body = await r.text()
  try {
    return { status: r.status, json: JSON.parse(body) }
  } catch {
    return { status: r.status, text: body.slice(0, 200) }
  }
}

async function post(path, payload) {
  const r = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(payload) })
  const body = await r.text()
  try {
    return { status: r.status, json: JSON.parse(body) }
  } catch {
    return { status: r.status, text: body.slice(0, 200) }
  }
}

const out = { authority }
try {
  const state = await get('/remote/state')
  const dev = state.json?.device || {}
  out.device = {
    connected: dev.connected,
    serial: dev.serial,
    displayId: dev.displayId,
    displays: (dev.displays || []).map((d) => `${d.id}:${d.width}x${d.height}${d.name ? `(${d.name})` : ''}`),
    bridge: state.json?.bridge,
  }
} catch (e) {
  out.device = { error: String(e) }
}
try {
  const sc = await get('/remote/scrcpy')
  out.scrcpy = (sc.json?.sessions || []).map((s) => ({
    serial: s.serial,
    scid: s.scid,
    transport: s.transport,
    size: `${s.width}x${s.height}`,
    displayId: s.displayId,
    clients: s.clients,
    frames: s.frames,
    fps: s.uptimeMs ? +(s.frames / (s.uptimeMs / 1000)).toFixed(1) : undefined,
  }))
} catch (e) {
  out.scrcpy = { error: String(e) }
}
try {
  const health = await post('/remote/bridge', { tool: 'sdk.health', args: {} })
  const data = health.json?.data ? JSON.parse(health.json.data) : health.json
  out.bridge = { ok: health.json?.ok, code: health.json?.code, app: data?.app, version: data?.version, tools: data?.tools?.length }
} catch (e) {
  out.bridge = { error: String(e) }
}

if (asJson) {
  console.log(JSON.stringify(out, null, 2))
} else {
  const d = out.device
  console.log(`设备: ${d?.connected ? '在线' : '离线'} ${d?.serial || ''} display=${d?.displayId} bridge=${d?.bridge?.reachable ? 'reachable' : d?.bridge?.error || 'unknown'}`)
  for (const s of out.scrcpy || []) {
    console.log(`会话: ${s.serial} scid=${s.scid} ${s.transport} ${s.size} display=${s.displayId} clients=${s.clients} ${s.fps}fps`)
  }
  if (!(out.scrcpy || []).length) console.log('会话: 无')
  console.log(`桥: ${out.bridge?.ok ? `ok (${out.bridge.tools} tools)` : out.bridge?.code || out.bridge?.error || 'unreachable'}`)
}
