#!/usr/bin/env node
/**
 * 为 DSH Web GUI 生成 browser-session cookie（本机鉴权用）。
 *
 * 用法: node dsh-cookie.mjs [127.0.0.1:<GUI端口>]
 * 输出: 写 /tmp/dsh-cookie.txt（完整 Cookie 值，0600），stdout 只打印长度，避免日志泄漏。
 *      需要值时: curl -H "Cookie: $(cat /tmp/dsh-cookie.txt)"
 *
 * 依赖: ~/.dsh/.credentials.yaml 中含 client-connection/browser-session 的 secret。
 */
import fs from 'node:fs'
import crypto from 'node:crypto'

const authority = process.argv[2] || '127.0.0.1:64324'
const credPath = process.env.HOME + '/.dsh/.credentials.yaml'
const text = fs.readFileSync(credPath, 'utf8')
const idx = text.indexOf('client-connection/browser-session')
if (idx < 0) throw new Error('credentials.yaml 中找不到 client-connection/browser-session')
const seg = text.slice(idx, idx + 800)
const m = /secret:\s*([A-Za-z0-9_-]+)/.exec(seg)
if (!m) throw new Error('该 credential 没有 secret 字段')
const secret = Buffer.from(m[1], 'base64url')
if (secret.length !== 32) throw new Error('secret 长度异常: ' + secret.length)

const name = 'dsh-auth-' + crypto.createHash('sha256').update(authority).digest('base64url')
const payload = Buffer.from(
  JSON.stringify({ version: 1, authority, issuedAt: Date.now(), expiresAt: Date.now() + 7 * 864e5 }),
).toString('base64url')
const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url')
const cookie = `${name}=v1.${payload}.${sig}`

const out = process.env.DSH_COOKIE_FILE || '/tmp/dsh-cookie.txt'
fs.writeFileSync(out, cookie, { mode: 0o600 })
console.log(`authority=${authority} cookieLen=${cookie.length} -> ${out}`)
