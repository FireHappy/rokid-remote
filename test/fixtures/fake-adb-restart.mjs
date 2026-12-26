#!/usr/bin/env node
// 测试用假 adb：只实现 adbServerRestart 用到的 kill-server / start-server。
// FAKE_ADB_ARGV 记录每次调用的参数（每行一个 JSON 数组）。
import { appendFileSync } from 'node:fs'

const argv = process.argv.slice(2)
if (process.env.FAKE_ADB_ARGV) appendFileSync(process.env.FAKE_ADB_ARGV, JSON.stringify(argv) + '\n')

if (argv[0] === 'kill-server') process.stdout.write('* daemon not running; starting now at tcp:5037\n')
if (argv[0] === 'start-server') process.stdout.write('* daemon started successfully\n')
process.exit(0)
