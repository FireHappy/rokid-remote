#!/usr/bin/env node
// 测试用假 adb：只实现 probeAdbServer 用到的 devices 探针。
const mode = process.env.FAKE_ADB_PROBE_MODE || 'ok'
if (process.argv[2] === 'devices') {
  if (mode === 'ok') {
    process.stdout.write('List of devices attached\n')
    process.exit(0)
  }
  if (mode === 'daemon') {
    process.stderr.write("ADB server didn't ACK\n")
    process.exit(1)
  }
  if (mode === 'hang') {
    await new Promise((resolve) => setTimeout(resolve, 10000))
    process.stdout.write('List of devices attached\n')
    process.exit(0)
  }
}
process.exit(0)
