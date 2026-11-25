import test from 'node:test'
import assert from 'node:assert/strict'
import { startWsServer, openWsClient } from '../src/ws.js'

test('openWsClient：服务端断开时挂起的 next() 以错误 reject，而不是抛出未捕获异常', async () => {
  const server = await startWsServer({ onText: (text) => text })
  const client = await openWsClient(server.port)

  const pending = client.next(5000)
  await server.close()

  await assert.rejects(pending, /已关闭/)
  assert.throws(() => client.send('x'), /已关闭/)
  await client.close()
})

test('openWsClient：正常收响应后关闭连接不报错', async () => {
  const server = await startWsServer({ onText: (text) => `echo:${text}` })
  const client = await openWsClient(server.port)

  client.send('hello')
  assert.equal(await client.next(2000), 'echo:hello')

  await client.close()
  await server.close()
})
