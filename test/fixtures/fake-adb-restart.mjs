#!/usr/bin/env node
// 测试用假 adb：实现 adb server 恢复用到的 start-server 与探针 devices（不再调用 kill-server）。
// FAKE_ADB_ARGV 记录每次调用的参数（每行一个 JSON 数组）。
import { appendFileSync } from 'node:fs'

const argv = process.argv.slice(2)
if (process.env.FAKE_ADB_ARGV) appendFileSync(process.env.FAKE_ADB_ARGV, JSON.stringify(argv) + '\n')

if (argv[0] === 'kill-server') process.stdout.write('* daemon not running; starting now at tcp:5037\n')
if (argv[0] === 'start-server') process.stdout.write('* daemon started successfully\n')
if (argv[0] === 'devices') process.stdout.write('List of devices attached\nfake-serial\tdevice\n')
process.exit(0)
