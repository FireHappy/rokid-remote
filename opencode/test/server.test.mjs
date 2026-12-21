import assert from 'node:assert/strict'
import { test, before, after } from 'node:test'

import plugin from '../server.mjs'
import { hostRegistryState, shutdownHost } from '../host.mjs'
import { freePort, restoreEnv, setupOfflineEnv, snapshotEnv, writeTestCommands } from './helpers.mjs'

let savedEnv
let env

before(() => {
  savedEnv = snapshotEnv()
  process.env.ROKID_REMOTE_OPENCODE_KEEPALIVE = '0'
  env = setupOfflineEnv()
  writeTestCommands(process.env.ROKID_REMOTE_COMMAND_FILE)
})

after(async () => {
  await shutdownHost()
  env?.cleanup()
  restoreEnv(savedEnv)
})

function makeCtx() {
  const added = []
  const state = { disposedTool: false, disposedRpc: false, rpc: null }
  const ctx = {
    tool: {
      async transform(callback) {
        callback({ add: (tool) => added.push(tool) })
        return {
          async dispose() {
            state.disposedTool = true
          },
        }
      },
    },
    rpc: {
      async register(definition, handlers) {
        state.rpc = { definition, handlers }
        return {
          async dispose() {
            state.disposedRpc = true
          },
        }
      },
    },
  }
  return { ctx, added, state }
}

test('server: 默认导出 { id, setup } 结构', () => {
  assert.equal(plugin.id, 'rokid-remote')
  assert.equal(typeof plugin.setup, 'function')
})

test('server: setup 启动宿主、注册工具与 RPC，cleanup 释放', async () => {
  const port = await freePort()
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  const { ctx, added, state } = makeCtx()
  const cleanup = await plugin.setup(ctx)
  try {
    assert.equal(typeof cleanup, 'function')
    assert.deepEqual(added.map((item) => item.name).sort(), ['rokid_remote', 'rokid_remote_command'])
    assert.ok(state.rpc)
    assert.equal(state.rpc.definition.id, 'rokid-remote')

    const status = await state.rpc.handlers.status({}, {})
    assert.equal(status.ok, true)
    assert.equal(status.url, `http://127.0.0.1:${port}`)
    assert.equal(status.port, port)
    assert.equal(status.reused, false)

    const res = await (await fetch(status.url + '/remote/state')).json()
    assert.equal(res.ok, true)

    // 注册的工具可直接执行（经本机宿主）
    const stateTool = added.find((item) => item.name === 'rokid_remote')
    const toolResult = await stateTool.execute({ action: 'state' }, {})
    assert.equal(JSON.parse(toolResult.content).ok, true)
  } finally {
    cleanup()
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(state.disposedTool, true)
  assert.equal(state.disposedRpc, true)
  assert.equal(hostRegistryState().hasEntry, false)
})

test('server: RPC 注册失败时不拖垮工具注册', async () => {
  const port = await freePort()
  process.env.ROKID_REMOTE_OPENCODE_PORT = String(port)
  const added = []
  const ctx = {
    tool: {
      async transform(callback) {
        callback({ add: (tool) => added.push(tool) })
        return { async dispose() {} }
      },
    },
    rpc: {
      async register() {
        throw new Error('duplicate rpc')
      },
    },
  }
  const cleanup = await plugin.setup(ctx)
  try {
    assert.equal(added.length, 2)
  } finally {
    cleanup()
  }
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(hostRegistryState().hasEntry, false)
})
