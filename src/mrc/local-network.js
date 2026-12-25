// Rokid Remote —— 本地网络权限/连通性探测
//
// macOS 的「本地网络」隐私权限会按“负责进程”生效：命令行拉起的 node / Bun fetch 在
// 权限失效时会直接报 EHOSTUNREACH，而系统自带 /usr/bin/curl 仍可访问同一地址。
// 用 curl 探测可以区分「真断网/设备离线」与「仅当前进程缺少本地网络权限」，
// 后者用于触发 MRC 服务退出/宿主委托/修复流程。

import { execFile } from 'node:child_process'

const NETWORK_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN'])

export function isLocalNetworkBlockedError(error) {
  if (!error) return false
  const cause = error.cause || {}
  if (NETWORK_CODES.has(error.code) || NETWORK_CODES.has(cause.code)) return true
  const text = `${error.message || ''} ${cause.message || ''}`
  return /\b(EHOSTUNREACH|ENETUNREACH|EHOSTDOWN)\b/.test(text)
}

/**
 * 用系统 curl 探测 HTTP 地址是否可达（0 退出且 stdout 非空即视为可达）。
 * 非 macOS 或 curl 不存在时返回 false（不触发权限判断）。
 */
export function probeUrlWithCurl(url, timeoutMs = 1500) {
  if (process.platform !== 'darwin') return Promise.resolve(false)
  if (!url) return Promise.resolve(false)
  const seconds = Math.max(1, Math.ceil(Number(timeoutMs || 1500) / 1000))
  return new Promise((resolve) => {
    let child
    try {
      child = execFile(
        '/usr/bin/curl',
        ['-fsS', '--max-time', String(seconds), String(url)],
        { timeout: Number(timeoutMs || 1500) + 800, maxBuffer: 1024 * 1024 },
        (error, stdout) => {
          resolve(!error && Boolean(String(stdout || '').trim()))
        },
      )
    } catch {
      resolve(false)
      return
    }
    if (child && typeof child.on === 'function') child.on('error', () => resolve(false))
  })
}
