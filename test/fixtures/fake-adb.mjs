#!/usr/bin/env node
// 测试用假 adb：实现 scrcpy 会话 + 设备信息查询用到的那几条命令，让整条链路离线可测。
//
// 环境变量：
//   FAKE_ADB_STATE    记录 forward 端口的状态文件
//   FAKE_ADB_SERVER   假 scrcpy server 脚本路径
//   FAKE_ADB_CONTROL  控制通道收到的字节写到哪
//   FAKE_ADB_ARGV     追加记录每次 adb 参数（每行一个 JSON 数组）
//   FAKE_ADB_DEVICES  `adb devices` 输出内容（默认一台 fake-serial）
//   FAKE_ADB_PROPS    `adb shell getprop` 输出内容
//   FAKE_ADB_DISPLAY  `adb shell dumpsys display` 输出内容
//   FAKE_ADB_WM_SIZE  `adb shell wm size` 输出内容

import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const state = process.env.FAKE_ADB_STATE
const serverScript = process.env.FAKE_ADB_SERVER
const controlFile = process.env.FAKE_ADB_CONTROL
const argvFile = process.env.FAKE_ADB_ARGV

if (!state || !serverScript) {
  console.error('fake-adb: 缺少 FAKE_ADB_STATE / FAKE_ADB_SERVER')
  process.exit(2)
}

if (argvFile) appendFileSync(argvFile, JSON.stringify(argv) + '\n')

// 跳过 -s <serial>
let rest = argv
if (rest[0] === '-s') rest = rest.slice(2)

const [command, ...params] = rest
const shellLine = params.join(' ')

const DEFAULT_DEVICES = ['List of devices attached', 'fake-serial\tdevice', ''].join('\n')
const DEFAULT_PROPS = [
  '[ro.boot.serialno]: [FAKE123456]',
  '[ro.product.name]: [fake_device]',
  '[ro.product.model]: [Fake XR Glasses]',
  '[ro.product.manufacturer]: [FakeCorp]',
  '[ro.build.version.release]: [13]',
  '[ro.build.version.sdk]: [33]',
  '',
].join('\n')
const DEFAULT_DISPLAY = [
  'Display Devices:',
  'Display 0:',
  '  mDisplayId=0',
  '  mBaseDisplayInfo=DisplayInfo{"Built-in", real 1920 x 1080, density 320}',
  'Display 2:',
  '  mDisplayId=2',
  '  mBaseDisplayInfo=DisplayInfo{"XR", real 2560 x 1440, density 400}',
  '',
].join('\n')

const ok = (text) => {
  process.stdout.write(text)
  process.exit(0)
}

const main = () => {
  if (command === 'devices') return ok(process.env.FAKE_ADB_DEVICES || DEFAULT_DEVICES)

  if (command === 'connect') {
    return ok(`connected to ${params[0] || ''}\n`)
  }

  if (command === 'push') {
    return ok('1 file pushed\n')
  }

  if (command === 'forward') {
    const target = params.find((item) => item.startsWith('tcp:'))
    const port = target ? Number(target.slice(4)) : null
    writeFileSync(state, JSON.stringify({ port }))
    return ok(`${params[0]}\n`)
  }

  if (command === 'exec-out' && params[0] === 'screencap') {
    // 1×1 PNG
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    )
    process.stdout.write(png)
    process.exit(0)
  }

  if (command === 'shell') {
    if (shellLine.includes('app_process')) {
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
    if (shellLine === 'getprop' || shellLine.startsWith('getprop ')) {
      return ok(process.env.FAKE_ADB_PROPS || DEFAULT_PROPS)
    }
    if (shellLine.includes('dumpsys display')) {
      return ok(process.env.FAKE_ADB_DISPLAY || DEFAULT_DISPLAY)
    }
    if (shellLine.includes('wm size')) {
      return ok(process.env.FAKE_ADB_WM_SIZE || 'Physical size: 1920x1080\n')
    }
  }

  console.error('fake-adb: 未支持的命令 ' + command)
  process.exit(1)
}

main()
