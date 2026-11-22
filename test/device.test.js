import test from 'node:test'
import assert from 'node:assert/strict'

import { parseDevices, parseWmSize, toPixels } from '../src/device.js'

test('parseDevices 忽略表头与空行', () => {
  const text = [
    'List of devices attached',
    '192.168.4.173:5555\tdevice',
    '',
    'emulator-5554\toffline',
    '* daemon started successfully *',
  ].join('\n')
  assert.deepEqual(parseDevices(text), [
    { serial: '192.168.4.173:5555', state: 'device' },
    { serial: 'emulator-5554', state: 'offline' },
  ])
})

test('parseWmSize 优先 Override，回退 Physical', () => {
  assert.deepEqual(parseWmSize('Physical size: 1920x1080'), { width: 1920, height: 1080 })
  assert.deepEqual(
    parseWmSize('Physical size: 1920x1080\nOverride size: 1280x720'),
    { width: 1280, height: 720 },
  )
  assert.equal(parseWmSize('garbage'), null)
})

test('toPixels 归一化坐标按屏幕尺寸放大并钳制', () => {
  const size = { width: 1000, height: 500 }
  assert.deepEqual(toPixels({ x: 0.5, y: 0.5 }, size), { x: 500, y: 250 })
  assert.deepEqual(toPixels({ x: 0, y: 0 }, size), { x: 0, y: 0 })
  assert.deepEqual(toPixels({ x: 1, y: 1 }, size), { x: 999, y: 499 })
  assert.deepEqual(toPixels({ x: -1, y: 2 }, size), { x: 0, y: 499 })
})

test('toPixels 支持绝对像素输入', () => {
  const size = { width: 1000, height: 500 }
  assert.deepEqual(toPixels({ x: 320, y: 240, normalized: false }, size), { x: 320, y: 240 })
})

test('toPixels 缺少尺寸时抛错', () => {
  assert.throws(() => toPixels({ x: 0.5, y: 0.5 }, null), /size-required/)
})
