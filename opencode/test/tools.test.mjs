import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { test, before, after } from 'node:test'

import { startLocalHost } from '../../lib/local-host.js'
import { createRokidTools } from '../tools.mjs'
import { restoreEnv, setupOfflineEnv, snapshotEnv, writeTestCommands } from './helpers.mjs'

let savedEnv
let env
let host
let tools
let remote
let command

before(async () => {
  savedEnv = snapshotEnv()
  env = setupOfflineEnv()
  writeTestCommands(process.env.ROKID_REMOTE_COMMAND_FILE)
  host = await startLocalHost({ port: 0, host: '127.0.0.1' })
  tools = createRokidTools({ baseUrl: host.url })
  remote = tools.find((item) => item.name === 'rokid_remote')
  command = tools.find((item) => item.name === 'rokid_remote_command')
})

after(async () => {
  if (host) await host.close()
  env?.cleanup()
  restoreEnv(savedEnv)
})

test('tools: 工具与 schema 基本形状', () => {
  assert.ok(remote)
  assert.ok(command)
  assert.equal(remote.input.required[0], 'action')
  assert.equal(command.input.required[0], 'action')
  assert.ok(remote.input.properties.action.enum.includes('state'))
  assert.ok(remote.input.properties.action.enum.includes('bridge'))
})

test('rokid_remote state: 返回设备状态 JSON', async () => {
  const result = await remote.execute({ action: 'state' }, {})
  const state = JSON.parse(result.content)
  assert.equal(state.ok, true)
  assert.equal(state.device.serial, 'fake-serial')
  assert.equal(state.device.connected, true)
})

test('rokid_remote screenshot: 保存 PNG 并返回路径', async () => {
  const result = await remote.execute({ action: 'screenshot' }, {})
  const match = result.content.match(/已保存截屏：(.+?)（/)
  assert.ok(match, result.content)
  const file = match[1]
  const info = await stat(file)
  assert.ok(info.size > 10)
  const bytes = await readFile(file)
  assert.equal(bytes[0], 0x89)
  assert.equal(bytes[1], 0x50)
})

test('rokid_remote: 参数校验与未知 action 抛错', async () => {
  await assert.rejects(() => remote.execute({ action: 'tap', x: 1 }, {}), /tap 需要 x 与 y/)
  await assert.rejects(() => remote.execute({ action: 'swipe', from: { x: 0, y: 0 } }, {}), /swipe 需要/)
  await assert.rejects(() => remote.execute({ action: 'connect' }, {}), /connect 需要/)
  await assert.rejects(() => remote.execute({ action: 'nope' }, {}), /未知 action/)
})

test('rokid_remote: HTTP 错误映射成工具错误', async () => {
  await assert.rejects(
    () => remote.execute({ action: 'bridge', tool: 'sdk.state' }, {}),
    /POST \/remote\/bridge/,
  )
})

test('rokid_remote_command list: 列出注册表命令', async () => {
  const result = await command.execute({ action: 'list' }, {})
  assert.match(result.content, /命令注册表：2 条/)
  assert.match(result.content, /echo-hello-0001/)
  assert.match(result.content, /sleep-long-0001/)
  assert.match(result.content, /serial：fake-serial/)
})

test('rokid_remote_command run: 运行并返回输出，status 可续读', async () => {
  const result = await command.execute({ action: 'run', id: 'echo-hello-0001', wait_seconds: 5 }, {})
  assert.match(result.content, /echo hi/)
  assert.match(result.content, /状态：done（exit=0）/)
  const runId = result.content.match(/run_id：(\S+)/)[1]

  const status = await command.execute({ action: 'status', run_id: runId, from: 0 }, {})
  assert.match(status.content, /echo hi/)
  assert.match(status.content, /状态：done/)
})

test('rokid_remote_command run: wait_seconds=0 立即返回 running，可 stop', async () => {
  const started = await command.execute({ action: 'run', id: 'sleep-long-0001', wait_seconds: 0 }, {})
  assert.match(started.content, /状态：running/)
  const runId = started.content.match(/run_id：(\S+)/)[1]

  const stopped = await command.execute({ action: 'stop', run_id: runId }, {})
  assert.match(stopped.content, /已请求停止/)

  const missing = await command.execute({ action: 'stop', run_id: 'no-such-run' }, {})
  assert.match(missing.content, /没有可停止的运行/)
})

test('rokid_remote_command: 缺少必填参数与未知 action 抛错', async () => {
  await assert.rejects(() => command.execute({ action: 'run' }, {}), /run 需要 id/)
  await assert.rejects(() => command.execute({ action: 'status' }, {}), /status 需要 run_id/)
  await assert.rejects(() => command.execute({ action: 'stop' }, {}), /stop 需要 run_id/)
  await assert.rejects(() => command.execute({ action: 'oops' }, {}), /未知 action/)
})
