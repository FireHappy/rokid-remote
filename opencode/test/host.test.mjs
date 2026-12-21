import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'

import { startLocalHost } from '../../lib/local-host.js'
import { ensureHost, hostRegistryState, shutdownHost } from '../host.mjs'
import { freePort, restoreEnv, setupOfflineEnv, snapshotEnv, writeTestCommands } from './helpers.mjs'

let savedEnv
let env
let host

before(async () => {
  savedEnv = snapshotEnv()
  env = setupOfflineEnv()
  writeTestCommands(process.env.ROKID_REMOTE_COMMAND_FILE)
  host = await startLocalHost({ port: 0, host: '127.0.0.1' })
})

after(async () => {
  await shutdownHost()
  if (host) await host.close()
  env?.cleanup()
  restoreEnv(savedEnv)
})

test('local-host: /__rokid-host 暴露进程身份（pid/name/port）', async () => {
  const info = await (await fetch(host.url + '/__rokid-host')).json()
  assert.equal(info.ok, true)
  assert.equal(info.name, 'rokid-remote-local-host')
  assert.equal(info.pid, process.pid)
  assert.equal(info.port, host.port)
})

test('local-host: 静态面板与 /remote/* 路由可用', async () => {
  const page = await fetch(host.url + '/')
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type') || '', /text\/html/)
  assert.match(await page.text(), /Rokid Remote/)

  const state = await (await fetch(host.url + '/remote/state')).json()
  assert.equal(state.ok, true)
  assert.equal(typeof state.device, 'object')
  assert.equal(state.device.serial, 'fake-serial')
  assert.equal(state.device.connected, true)
  assert.equal(typeof state.bridge, 'object')
})

test('local-host: 命令中心路由已挂载', async () => {
  const data = await (await fetch(host.url + '/remote/command/state')).json()
  assert.equal(data.ok, true)
  assert.equal(data.serial, 'fake-serial')
  assert.equal(data.commands.length, 2)
  assert.ok(data.commands.some((item) => item.id === 'echo-hello-0001'))
})

test('local-host: 404 返回 JSON', async () => {
  const res = await fetch(host.url + '/remote/not-exists')
  assert.equal(res.status, 404)
  const json = await res.json()
  assert.equal(json.ok, false)
  assert.equal(json.error.code, 'not-found')
})

test('local-host: close 释放端口与资源，可重新监听同一端口', async () => {
  const port = await freePort()
  const first = await startLocalHost({ port, host: '127.0.0.1' })
  const res = await fetch(first.url + '/remote/command/state')
  assert.equal(res.status, 200)
  await first.close()
  const second = await startLocalHost({ port, host: '127.0.0.1' })
  const again = await fetch(second.url + '/remote/command/state')
  assert.equal(again.status, 200)
  await second.close()
})

test('ensureHost: 同一进程内共享宿主、引用计数释放后关闭', async () => {
  const port = await freePort()
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  const a = await ensureHost()
  const b = await ensureHost()
  assert.equal(a.url, b.url)
  assert.equal(a.port, port)
  assert.equal(a.reused, false)
  assert.equal(hostRegistryState().refs, 2)

  const state = await (await fetch(a.url + '/remote/state')).json()
  assert.equal(state.ok, true)

  await a.release()
  assert.equal(hostRegistryState().hasEntry, true)
  await b.release()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(hostRegistryState().hasEntry, false)
  await assert.rejects(() => fetch(a.url + '/remote/state'))
})

test('ensureHost: 首选端口已有 Rokid Remote 宿主时复用，不重复启动/不关闭外部宿主', async () => {
  const port = await freePort()
  const external = await startLocalHost({ port, host: '127.0.0.1' })
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  try {
    const shared = await ensureHost()
    assert.equal(shared.url, external.url)
    assert.equal(shared.port, port)
    assert.equal(shared.reused, true)
    await shared.release()
    const res = await fetch(external.url + '/remote/command/state')
    assert.equal(res.status, 200)
  } finally {
    await external.close()
  }
})

test('ensureHost: 并发调用只启动一个宿主', async () => {
  const port = await freePort()
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  const handles = await Promise.all([ensureHost(), ensureHost(), ensureHost(), ensureHost()])
  for (const handle of handles) {
    assert.equal(handle.url, handles[0].url)
    assert.equal(handle.port, port)
  }
  assert.equal(hostRegistryState().refs, 4)
  await Promise.all(handles.map((handle) => handle.release()))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(hostRegistryState().hasEntry, false)
})

test('ensureHost: keepAlive 释放引用后宿主继续存活，shutdownHost 才关闭', async () => {
  const port = await freePort()
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  const handle = await ensureHost({ keepAlive: true })
  await handle.release()
  assert.equal(hostRegistryState().hasEntry, true)
  assert.equal(hostRegistryState().keepAlive, true)
  const state = await (await fetch(handle.url + '/remote/state')).json()
  assert.equal(state.ok, true)
  await shutdownHost()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(hostRegistryState().hasEntry, false)
  await assert.rejects(() => fetch(handle.url + '/remote/state'))
})

test('ensureHost: 首选端口被其它程序占用时顺延端口', async () => {
  const { createServer } = await import('node:net')
  const blocker = createServer((socket) => socket.destroy())
  const port = await freePort()
  await new Promise((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(port, '127.0.0.1', resolve)
  })
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  try {
    const started = await ensureHost()
    assert.notEqual(started.port, port)
    assert.equal(started.reused, false)
    const state = await (await fetch(started.url + '/remote/state')).json()
    assert.equal(state.ok, true)
    await started.release()
  } finally {
    if (typeof blocker.closeAllConnections === 'function') blocker.closeAllConnections()
    await new Promise((resolve) => blocker.close(resolve))
  }
})
