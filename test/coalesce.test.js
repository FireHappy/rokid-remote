import test from 'node:test'
import assert from 'node:assert/strict'
import { createLatestSender } from '../lib/coalesce.js'

test('createLatestSender 正在发送时，只保留最新一条，不排队中间值', async () => {
  const calls = []
  let release
  const gate = new Promise((resolve) => (release = resolve))
  const sender = createLatestSender(async (value) => {
    calls.push(value)
    await gate
  })

  sender.push(1)
  sender.push(2)
  sender.push(3)
  // 1 在飞；2、3 合并成 3
  assert.deepEqual(calls, [1])
  assert.equal(sender.idle, false)

  release()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(calls, [1, 3])
  assert.equal(sender.idle, true)
})

test('createLatestSender 单条发送失败不会卡住后续', async () => {
  const calls = []
  let fail = true
  const sender = createLatestSender(async (value) => {
    calls.push(value)
    if (fail) throw new Error('boom')
  })
  sender.push(1)
  await new Promise((resolve) => setTimeout(resolve, 10))
  fail = false
  sender.push(2)
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(calls, [1, 2])
})
