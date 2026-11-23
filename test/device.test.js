import test from 'node:test'
import assert from 'node:assert/strict'

import { parseDevices, parseWmSize, toPixels } from '../src/device.js'
import {
  parseDeviceInfo,
  parseDisplays,
  parseGetprop,
  parseSerial,
  isGlassesDisplay,
  pickDisplayId,
} from '../src/device.js'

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

test('parseGetprop 解析 [key]: [value]', () => {
  const props = parseGetprop(
    ['[ro.boot.serialno]: [ABC123]', '[ro.product.model]: [Fake XR]', 'not a prop line', ''].join('\n'),
  )
  assert.equal(props['ro.boot.serialno'], 'ABC123')
  assert.equal(props['ro.product.model'], 'Fake XR')
  assert.equal(Object.keys(props).length, 2)
})

test('parseDeviceInfo 映射 master DeviceModel 字段', () => {
  const info = parseDeviceInfo({
    'ro.boot.serialno': 'ABC123',
    'ro.product.name': 'fake_device',
    'ro.product.model': 'Fake XR Glasses',
    'ro.product.manufacturer': 'FakeCorp',
    'ro.build.version.release': '13',
    'ro.build.version.sdk': '33',
  })
  assert.deepEqual(info, {
    sn: 'ABC123',
    name: 'fake_device',
    model: 'Fake XR Glasses',
    manufacturer: 'FakeCorp',
    android: '13',
    sdk: '33',
  })
  assert.equal(parseDeviceInfo({ 'ro.serialno': 'fallback' }).sn, 'fallback')
})

test('parseDisplays 从 dumpsys display 提取多块 Display', () => {
  const text = [
    'Display Devices:',
    'Display 0:',
    '  mBaseDisplayInfo=DisplayInfo{"Built-in", real 1920 x 1080, density 320}',
    'Display 2:',
    '  mBaseDisplayInfo=DisplayInfo{"XR", real 2560 x 1440, density 400}',
    '',
  ].join('\n')
  assert.deepEqual(parseDisplays(text), [
    { id: 0, width: 1920, height: 1080, name: 'Built-in' },
    { id: 2, width: 2560, height: 1440, name: 'XR' },
  ])
  assert.deepEqual(parseDisplays('garbage'), [])
})

test('parseDisplays 兼容 displayId 行与无空格 x', () => {
  const text = ['displayId 1', ' real 1280x720', ''].join('\n')
  assert.deepEqual(parseDisplays(text), [{ id: 1, width: 1280, height: 720 }])
})

test('pickDisplayId 配置优先（须存在），否则眼镜屏优先', () => {
  const displays = [
    { id: 0, width: 1920, height: 1080, type: 'INTERNAL' },
    { id: 2, width: 3840, height: 1200, type: 'EXTERNAL' },
    { id: 13, width: 1080, height: 1920, type: 'VIRTUAL' },
  ]
  assert.equal(pickDisplayId(displays, 0), 0)
  // 配置的 id 不存在（插拔后失效）时不能盲信，要动态重选
  assert.equal(pickDisplayId(displays, 99), 2)
  assert.equal(pickDisplayId(displays), 2)
  // 眼镜屏没出现时按面积最大兜底
  assert.equal(pickDisplayId(displays.slice(0, 1)), 0)
  assert.equal(pickDisplayId([], 0), null)
})

test('pickDisplayId 按 3840×1200 认眼镜屏（即便没 type）', () => {
  const displays = [
    { id: 0, width: 1920, height: 1080 },
    { id: 5, width: 3840, height: 1200 },
  ]
  assert.equal(pickDisplayId(displays), 5)
})

test('isGlassesDisplay 认 EXTERNAL 或 3840×1200', () => {
  assert.equal(isGlassesDisplay({ type: 'EXTERNAL', width: 100, height: 100 }), true)
  assert.equal(isGlassesDisplay({ width: 3840, height: 1200 }), true)
  assert.equal(isGlassesDisplay({ type: 'INTERNAL', width: 1080, height: 1920 }), false)
  assert.equal(isGlassesDisplay(null), false)
})

test('parseSerial 拆 host:port', () => {
  assert.deepEqual(parseSerial('192.168.4.173:5555'), { ip: '192.168.4.173', port: 5555 })
  assert.deepEqual(parseSerial('fake-serial'), { ip: '', port: null })
})
