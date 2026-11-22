#!/usr/bin/env node
// 测试用假 adb：只实现 ScrcpySession 用到的那几条命令，让整条会话链路离线可测。
//
// 环境变量：
//   FAKE_ADB_STATE    记录 forward 端口的状态文件
//   FAKE_ADB_SERVER   假 scrcpy server 脚本路径
//   FAKE_ADB_CONTROL  控制通道收到的字节写到哪

import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const state = process.env.FAKE_ADB_STATE
const serverScript = process.env.FAKE_ADB_SERVER
const controlFile = process.env.FAKE_ADB_CONTROL

if (!state || !serverScript) {
  console.error('fake-adb: 缺少 FAKE_ADB_STATE / FAKE_ADB_SERVER')
  process.exit(2)
}

// 跳过 -s <serial>
let rest = argv
if (rest[0] === '-s') rest = rest.slice(2)

const [command, ...params] = rest

const main = () => {
if (command === 'push') {
  process.stdout.write('1 file pushed\n')
  process.exit(0)
}

if (command === 'forward') {
  const target = params.find((item) => item.startsWith('tcp:'))
  const port = target ? Number(target.slice(4)) : null
  writeFileSync(state, JSON.stringify({ port }))
  process.stdout.write(`${params[0]}\n`)
  process.exit(0)
}

if (command === 'shell') {
  const { port } = JSON.parse(readFileSync(state, 'utf8'))
  if (!port) {
    console.error('fake-adb: forward 未记录端口')
    process.exit(3)
  }
  const child = spawn(process.execPath, [serverScript, String(port), controlFile || ''], {
    stdio: 'inherit',
    detached: false,
  })
  const shutdown = () => {
    try {
      child.kill('SIGTERM')
    } catch {
      /* 已退出 */
    }
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
  child.on('exit', (code) => process.exit(code === null ? 0 : code))
  return
}

console.error('fake-adb: 未支持的命令 ' + command)
process.exit(1)
}

main()
