import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  CommandCenter,
  insertSerial,
  normalizeCommand,
  placeholdersOf,
  resolveCommand,
  substitute,
} from '../lib/core.js'

function tempStore() {
  return join(mkdtempSync(join(tmpdir(), 'rokid-remote-cmd-')), 'commands.json')
}

test('placeholdersOf 去重并按出现顺序', () => {
  assert.deepEqual(placeholdersOf('adb install -r {apk} && echo {apk} {serial}'), ['apk', 'serial'])
  assert.deepEqual(placeholdersOf('echo plain'), [])
})

test('substitute 替换参数与 serial，缺失参数抛 missing-param', () => {
  assert.equal(substitute('adb shell am start {host} {serial}', { host: '1.2.3.4' }, '99'), `adb shell am start "'1.2.3.4'" "'99'"`)
  assert.throws(
    () => substitute('adb install -r {apk_path}', {}),
    (error) => error.code === 'missing-param' && error.params[0] === 'apk_path',
  )
})

test('insertSerial 只在 adb 且无 -s 时插入', () => {
  assert.equal(insertSerial('adb shell getprop ro.product.model', '1.2.3.4:5555'), "adb -s '1.2.3.4:5555' shell getprop ro.product.model")
  assert.equal(insertSerial('adb -s 9.9.9.9 shell ls', '1.2.3.4:5555'), 'adb -s 9.9.9.9 shell ls')
  assert.equal(insertSerial('echo adb adb', '1.2.3.4:5555'), 'echo adb adb')
  assert.equal(insertSerial('adb shell ls', ''), 'adb shell ls')
})

test('normalizeCommand 补 id、字符串化参数、收敛类型', () => {
  const command = normalizeCommand({ name: ' 抓日志 ', type: 'PYTHON', command: 'logcat {tag}', params: { tag: 1, nil: null } })
  assert.ok(command.id.length >= 8)
  assert.equal(command.name, '抓日志')
  assert.equal(command.type, 'CMD')
  assert.deepEqual(command.params, { tag: '1' })
  assert.equal(command.group, '未分组')
})

test('resolveCommand 合并默认参数并按类型插 serial', () => {
  const command = normalizeCommand({ name: 't', type: 'ADB', command: 'adb shell ls {path}', params: { path: '/sdcard' } })
  assert.equal(resolveCommand(command, {}, 'host:5555'), `adb -s 'host:5555' shell ls "'/sdcard'"`)
  assert.equal(resolveCommand(command, { path: '/tmp' }, ''), `adb shell ls "'/tmp'"`)
})

test('首次加载用种子播种并落盘', () => {
  const file = tempStore()
  const center = new CommandCenter({ file })
  assert.ok(center.list().length >= 20, 'seed should provide the ported commands')
  assert.ok(existsSync(file))
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.commands.length, center.list().length)
  center.dispose()
})

test('坏注册表备份后回退种子', () => {
  const file = tempStore()
  writeFileSync(file, '{not json')
  const center = new CommandCenter({ file })
  assert.ok(center.list().length >= 20)
  assert.ok(existsSync(file))
  center.dispose()
})

test('CRUD 与 serial 持久化', () => {
  const file = tempStore()
  const first = new CommandCenter({ file })
  const saved = first.save({ name: 'ping', type: 'CMD', command: 'echo hi', group: '测试' })
  assert.equal(first.get(saved.id).name, 'ping')
  first.setSerial(' 10.0.0.1:5555 ')
  assert.equal(first.serial, '10.0.0.1:5555')
  const second = new CommandCenter({ file })
  assert.equal(second.get(saved.id).command, 'echo hi')
  assert.equal(second.serial, '10.0.0.1:5555')
  assert.equal(second.remove(saved.id), true)
  assert.equal(second.remove(saved.id), false)
  first.dispose()
  second.dispose()
})

test('运行命令并读到输出与退出码', async () => {
  const center = new CommandCenter({ file: tempStore() })
  const command = center.save({ id: 'run-echo', name: 'echo', type: 'CMD', command: "printf 'alpha\\nbeta\\n'", group: '测试' })
  const run = center.start(command.id)
  const done = await center.wait(run.id, 5000)
  assert.equal(done.status, 'done')
  assert.equal(done.exitCode, 0)
  const data = center.readRun(run.id, 0)
  const text = data.lines.map((line) => line.text).join('\n')
  assert.match(text, /alpha/)
  assert.match(text, /beta/)
  assert.ok(data.next > 0)
  center.dispose()
})

test('缺参数不启动，未知命令报错', async () => {
  const center = new CommandCenter({ file: tempStore() })
  const command = center.save({ name: 'need', type: 'CMD', command: 'echo {what}', params: {} })
  assert.throws(() => center.start(command.id), (error) => error.code === 'missing-param')
  assert.throws(() => center.start('nope'), (error) => error.code === 'unknown-command')
  center.dispose()
})

test('停止长命令', async () => {
  const center = new CommandCenter({ file: tempStore() })
  const command = center.save({ name: 'sleepy', type: 'CMD', command: 'sleep 10', group: '测试' })
  const run = center.start(command.id)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(center.stop(run.id), true)
  const done = await center.wait(run.id, 5000)
  assert.equal(done.status, 'stopped')
  center.dispose()
})
