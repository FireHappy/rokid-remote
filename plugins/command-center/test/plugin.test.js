import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'

function makeCtx() {
  const routes = new Map()
  const tools = new Map()
  const disposers = []
  let reject = false
  return {
    routes,
    tools,
    disposers,
    setReject(value) {
      reject = value
    },
    ctx: {
      connection: { requestRejection: () => (reject ? { status: 403 } : undefined) },
      webServer: {
        register(spec) {
          routes.set(spec.path, spec.handler)
          return () => routes.delete(spec.path)
        },
        registerUpgrade() {
          return () => {}
        },
      },
      tools: {
        register(tool) {
          tools.set(tool.name, tool)
          return () => tools.delete(tool.name)
        },
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
    },
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

test('路由 + 工具全链路', async () => {
  const harness = makeCtx()
  const file = join(mkdtempSync(join(tmpdir(), 'rokid-remote-cmd-plugin-')), 'commands.json')
  apply(harness.ctx, { file })

  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    const handler = harness.routes.get(path)
    if (!handler) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    handler(req, res)
  })
  const base = await listen(server)

  try {
    // 注册表播种 + 状态
    let response = await fetch(base + '/remote/command/state')
    let payload = await response.json()
    assert.equal(payload.ok, true)
    assert.ok(payload.commands.length >= 20)
    assert.equal(payload.serial, '')

    // 认证围栏
    harness.setReject(true)
    response = await fetch(base + '/remote/command/state')
    assert.equal(response.status, 403)
    harness.setReject(false)

    // 新建命令
    response = await fetch(base + '/remote/command/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        command: { id: 'dev-echo', name: '回显测试', type: 'CMD', command: "printf 'hello\\nworld\\n'", group: '测试', params: {} },
      }),
    })
    payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.command.id, 'dev-echo')

    // 运行 + 轮询输出
    response = await fetch(base + '/remote/command/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dev-echo' }),
    })
    payload = await response.json()
    assert.equal(payload.ok, true)
    const runId = payload.run.id
    assert.ok(runId)

    let runPayload = null
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const poll = await fetch(base + '/remote/command/output?id=' + encodeURIComponent(runId) + '&from=0')
      runPayload = await poll.json()
      if (runPayload.run.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.equal(runPayload.run.status, 'done')
    assert.match(runPayload.lines.map((line) => line.text).join('\n'), /hello/)
    assert.ok(runPayload.next >= 2)

    // serial 写回
    response = await fetch(base + '/remote/command/serial', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ serial: '10.0.0.8:5555' }),
    })
    payload = await response.json()
    assert.equal(payload.serial, '10.0.0.8:5555')
    response = await fetch(base + '/remote/command/state')
    assert.equal((await response.json()).serial, '10.0.0.8:5555')

    // agent 工具：list / run / status
    const tool = harness.tools.get('rokid_remote_command')
    assert.ok(tool)
    const list = await tool.execute({ action: 'list' })
    assert.match(list, /回显测试/)
    const runText = await tool.execute({ action: 'run', id: 'dev-echo', wait_seconds: 5 })
    assert.match(runText, /状态：done/)
    assert.match(runText, /hello/)
    const statusText = await tool.execute({ action: 'status', run_id: runId, from: 0 })
    assert.match(statusText, /hello/)
    await assert.rejects(() => tool.execute({ action: 'run', id: 'missing' }), /未找到命令/)

    // 删除
    response = await fetch(base + '/remote/command/delete', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'dev-echo' }),
    })
    assert.equal((await response.json()).ok, true)
    response = await fetch(base + '/remote/command/state')
    const after = await response.json()
    assert.equal(after.commands.some((command) => command.id === 'dev-echo'), false)
  } finally {
    for (const dispose of harness.disposers.reverse()) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => server.close(resolve))
  }
})
