#!/usr/bin/env node
// 测试用假 adb：实现 scrcpy 会话 + 设备信息查询用到的那几条命令，让整条链路离线可测。
//
// 环境变量：
//   FAKE_ADB_STATE    记录 forward 端口的状态文件
//   FAKE_ADB_SERVER   假 scrcpy server 脚本路径
//   FAKE_ADB_CONTROL  控制通道收到的字节写到哪
//   FAKE_ADB_ARGV     追加记录每次 adb 参数（每行一个 JSON 数组）
//   FAKE_ADB_FORWARDS 记录 `adb forward` 建立的转发（JSON 数组，形如 ["tcp:47654"]）
//   FAKE_ADB_DEVICES  `adb devices` 输出内容（默认一台 fake-serial）
//   FAKE_ADB_PROPS    `adb shell getprop` 输出内容
//   FAKE_ADB_DISPLAY  `adb shell dumpsys display` 输出内容
//   FAKE_ADB_WM_SIZE  `adb shell wm size` 输出内容
//   FAKE_ADB_HEAL_COUNTER 记录 `start-server` 调用次数的文件（adb 自愈测试）
//   FAKE_ADB_CONNECT_FAIL_ROUNDS 与 FAKE_ADB_CONNECT_FAIL 配合：仅当 start-server
//                        次数 <= 该值时 connect 失败（模拟第 N 轮后恢复）
//   FAKE_ADB_CONNECT_ERROR            connect 失败时输出的错误原因（默认 Operation timed out）
//   FAKE_ADB_DEVICES_FAIL_UNTIL_STARTS  start-server 次数达到该值前 `devices` 报 daemon 错

import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const state = process.env.FAKE_ADB_STATE
const serverScript = process.env.FAKE_ADB_SERVER
const controlFile = process.env.FAKE_ADB_CONTROL
const argvFile = process.env.FAKE_ADB_ARGV
const healCounter = process.env.FAKE_ADB_HEAL_COUNTER

const readStartServerCount = () => {
  if (!healCounter) return 0
  try {
    return Number(readFileSync(healCounter, 'utf8')) || 0
  } catch {
    return 0
  }
}

const bumpStartServerCount = () => {
  const next = readStartServerCount() + 1
  if (healCounter) writeFileSync(healCounter, String(next))
  return next
}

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
  '[ro.product.name]: [station3]',
  '[ro.product.model]: [RG-station3]',
  '[ro.product.manufacturer]: [Rokid]',
  '[ro.build.version.release]: [16]',
  '[ro.build.version.sdk]: [36]',
  '',
].join('\n')
const DEFAULT_DISPLAY = [
  'Display Devices:',
  '  DisplayDeviceInfo{"内置屏幕": uniqueId="local:0", 1080 x 1920, type INTERNAL}',
  '  DisplayDeviceInfo{"HDMI 屏幕": uniqueId="local:1", 3840 x 1200, type EXTERNAL}',
  'Logical Displays:',
  'Display 0:',
  '  mDisplayId=0',
  '  mBaseDisplayInfo=DisplayInfo{"内置屏幕", real 1080 x 1920, density 320}',
  'Display 2:',
  '  mDisplayId=2',
  '  mBaseDisplayInfo=DisplayInfo{"HDMI 屏幕", real 3840 x 1200, density 400}',
  '',
].join('\n')

const ok = (text) => {
  process.stdout.write(text)
  process.exit(0)
}

const main = () => {
  if (command === 'start-server') {
    bumpStartServerCount()
    return ok('* daemon started successfully\n')
  }

  if (command === 'kill-server') {
    return ok('* daemon not running; starting now at tcp:5037\n')
  }

  if (command === 'devices') {
    const failUntil = Number(process.env.FAKE_ADB_DEVICES_FAIL_UNTIL_STARTS || '')
    if (Number.isInteger(failUntil) && failUntil > 0 && readStartServerCount() < failUntil) {
      console.error("ADB server didn't ACK")
      process.exit(1)
    }
    return ok(process.env.FAKE_ADB_DEVICES || DEFAULT_DEVICES)
  }

  if (command === 'connect') {
    // 真实 adb 连接失败时也可能以 0 退出（如 Operation timed out），用来测 connect() 的输出判断
    if (process.env.FAKE_ADB_CONNECT_FAIL) {
      const failRounds = process.env.FAKE_ADB_CONNECT_FAIL_ROUNDS
      let shouldFail = true
      if (failRounds !== undefined && failRounds !== '' && Number.isFinite(Number(failRounds))) {
        shouldFail = readStartServerCount() <= Number(failRounds)
      }
      if (shouldFail) {
        const reason = process.env.FAKE_ADB_CONNECT_ERROR || 'Operation timed out'
        return ok(`failed to connect to '${params[0] || ''}': ${reason}\n`)
      }
    }
    return ok(`connected to ${params[0] || ''}\n`)
  }

  if (command === 'push') {
    return ok('1 file pushed\n')
  }

  if (command === 'forward') {
    const forwardsFile = process.env.FAKE_ADB_FORWARDS
    const readForwards = () => {
      if (!forwardsFile) return []
      try {
        const list = JSON.parse(readFileSync(forwardsFile, 'utf8'))
        return Array.isArray(list) ? list : []
      } catch {
        return []
      }
    }
    const writeForwards = (list) => {
      if (forwardsFile) writeFileSync(forwardsFile, JSON.stringify(list))
    }

    // `adb forward --list`：输出 `<serial> <local> <remote>`
    if (params[0] === '--list') {
      let list = readForwards()
      if (!list.length) {
        // 兼容旧用例：只用 state 文件记录端口
        try {
          const { port } = JSON.parse(readFileSync(state, 'utf8'))
          if (port) list = [`tcp:${port}`]
        } catch {
          /* 无状态 */
        }
      }
      return ok(list.map((local) => `fake-serial ${local} ${local}\n`).join(''))
    }

    // `adb forward --remove <local>`
    if (params[0] === '--remove') {
      const target = String(params[1] || '')
      writeForwards(readForwards().filter((local) => local !== target))
      try {
        const st = JSON.parse(readFileSync(state, 'utf8'))
        if (st.port && target === `tcp:${st.port}`) writeFileSync(state, JSON.stringify({ port: null }))
      } catch {
        /* 无状态 */
      }
      return ok('')
    }

    const target = params.find((item) => item.startsWith('tcp:'))
    const port = target ? Number(target.slice(4)) : null
    if (target) {
      const kept = readForwards().filter((local) => local.split(':')[0] !== target.split(':')[0])
      writeForwards(kept.concat(target))
    }
    writeFileSync(state, JSON.stringify({ port }))
    return ok('')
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
    // 清理残留 server 的 ps 探测（必须先于 app_process 分支，否则会被当成起流命令）
    if (shellLine.includes("grep 'com.genymobile.scrcpy.Server'")) {
      return ok(
        '4321 sh -c CLASSPATH=/data/local/tmp/scrcpy-server-5.0.1 app_process / com.genymobile.scrcpy.Server 5.0.1 tunnel_forward=false\n',
      )
    }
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
    if (shellLine.startsWith('am broadcast ')) {
      return ok('Broadcast completed: result=0\n')
    }
    if (shellLine.startsWith('mv -f ')) {
      // 推 jar 的原子替换：临时文件 → 最终文件名
      return ok('')
    }
    if (shellLine.startsWith('rm -f ')) {
      // 停会话清理设备端 jar
      return ok('')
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
