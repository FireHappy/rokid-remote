import test from 'node:test'
import assert from 'node:assert/strict'

import { parseBattery, parseDevices, parseWmSize, toPixels } from '../src/device.js'
import {
  parseDeviceInfo,
  parseDisplays,
  usableDisplays,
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

test('usableDisplays 暴露全部有效 display，但排除 scrcpy/MRC 自建虚拟屏', () => {
  const mixed = [
    { id: 0, width: 1080, height: 1920, type: 'INTERNAL' },
    { id: 384, width: 3840, height: 1200, type: 'EXTERNAL' },
    { id: 419, width: 1920, height: 1080, type: 'VIRTUAL' },
    { id: 426, width: 3840, height: 1200, type: 'VIRTUAL' },
  ]
  // 不再按眼镜屏裁剪：内置屏、虚拟屏都保留，供面板显式选择
  assert.deepEqual(usableDisplays(mixed).map((item) => item.id), [0, 384, 419, 426])
  assert.deepEqual(
    usableDisplays([{ id: 0, width: 1080, height: 1920, type: 'INTERNAL' }, { id: 419, width: 1920, height: 1080, type: 'VIRTUAL' }]).map((item) => item.id),
    [0, 419],
  )
  assert.deepEqual(usableDisplays([{ id: 0, width: 1080, height: 1920, type: 'INTERNAL' }]).map((item) => item.id), [0])
  assert.deepEqual(usableDisplays([{ id: 1, width: 3840, height: 1200 }]).map((item) => item.id), [1])
  // 尺寸为 0 的占位屏仍过滤
  assert.deepEqual(usableDisplays([{ id: 9, width: 0, height: 0, type: 'VIRTUAL' }]), [])
  assert.deepEqual(usableDisplays(null), [])
  // 我们自己投屏用的虚拟屏不列出来：否则眼镜尺寸的 3840×1200 会重复出现，
  // 选中后还会形成「自己投自己」的循环；其它虚拟屏（RokidVD）保留
  const withToolingVirtual = [
    { id: 0, width: 1080, height: 1920, type: 'INTERNAL' },
    { id: 25, width: 3840, height: 1200, type: 'VIRTUAL', owner: 'com.rokid.mrc.server', name: 'mrc-display-capture' },
    { id: 26, width: 3840, height: 1200, type: 'VIRTUAL', name: 'scrcpy' },
    { id: 39, width: 480, height: 380, type: 'VIRTUAL', owner: 'com.rokid.vdlauncher', name: 'RokidVD' },
    { id: 60, width: 3840, height: 1200, type: 'EXTERNAL' },
  ]
  assert.deepEqual(usableDisplays(withToolingVirtual).map((item) => item.id), [0, 39, 60])
})

test('parseDisplays 兼容 displayId 行与无空格 x', () => {
  const text = ['displayId 1', ' real 1280x720', ''].join('\n')
  assert.deepEqual(parseDisplays(text), [{ id: 1, width: 1280, height: 720 }])
})

test('isGlassesDisplay 不把虚拟屏当眼镜屏（默认选屏仍落物理屏）', () => {
  assert.equal(isGlassesDisplay({ id: 25, width: 3840, height: 1200, type: 'VIRTUAL' }), false)
  assert.equal(isGlassesDisplay({ id: 41, width: 3840, height: 1200, type: 'EXTERNAL' }), true)
  assert.equal(isGlassesDisplay({ id: 2, width: 3840, height: 1200 }), true)
  // 虚拟屏 id 更小也不影响：默认仍取 EXTERNAL 物理眼镜屏
  assert.equal(
    pickDisplayId([
      { id: 25, width: 3840, height: 1200, type: 'VIRTUAL' },
      { id: 41, width: 3840, height: 1200, type: 'EXTERNAL' },
    ]),
    41,
  )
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

test('deviceState：按字段缓存，页签轮询不会重复跑重命令', async () => {
  const { chmodSync, mkdtempSync, readFileSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { deviceState } = await import('../src/device.js')

  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-device-'))
  const fakeAdb = path.join(dir, 'adb')
  const fakeAdbScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-adb.mjs')
  const fakeServerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-server.mjs')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const argvFile = path.join(dir, 'argv.jsonl')
  writeFileSync(argvFile, '')
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_ARGV: argvFile,
    ROKID_REMOTE_ADB: fakeAdb,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  const calls = () => readFileSync(argvFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  try {
    const cache = new Map()
    // 用固定的假时钟：真机上这一测跑在繁忙机器上可能 >1s，用 Date.now() 会让 devices 缓存提前过期
    const t0 = Date.now()
    const first = await deviceState('fake-serial', { cache, now: t0 })
    assert.equal(first.connected, true)
    const afterFirst = calls().length
    assert.ok(afterFirst >= 4, '首次探测应包含 devices/getprop/wm size/dumpsys')

    // TTL 内再查：直接吃缓存，不再调用 adb
    await deviceState('fake-serial', { cache, now: t0 + 100 })
    assert.equal(calls().length, afterFirst, 'TTL 内不应重复调用 adb')

    // devices TTL 1s 过期、其它字段未过期：只补一次 `adb devices`
    await deviceState('fake-serial', { cache, now: t0 + 5000 })
    const delta = calls().slice(afterFirst)
    assert.equal(delta.length, 1, '只有 devices 需要重查')
    assert.deepEqual(delta[0], ['devices', '-l'])
  } finally {
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('deviceState：getprop 拿到空结果不会缓存 60s，设备恢复后 SN 很快回填', async () => {
  const { chmodSync, mkdtempSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { deviceState } = await import('../src/device.js')

  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-device-info-'))
  const fakeAdb = path.join(dir, 'adb')
  const fakeAdbScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-adb.mjs')
  const fakeServerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-server.mjs')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_ARGV: path.join(dir, 'argv.jsonl'),
    ROKID_REMOTE_ADB: fakeAdb,
  }
  writeFileSync(env.FAKE_ADB_ARGV, '')
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  const props = [
    '[ro.boot.serialno]: [RECOVER123]',
    '[ro.product.name]: [station3]',
    '[ro.product.model]: [RG-station3]',
    '[ro.build.version.release]: [16]',
    '',
  ].join('\n')
  try {
    // 断线边缘：devices 还报 online，getprop 却是空的
    process.env.FAKE_ADB_PROPS = ' '
    const t0 = Date.now()
    const cache = new Map()
    const first = await deviceState('fake-serial', { cache, now: t0 })
    assert.equal(first.connected, true)
    assert.equal(first.info.sn, '', '空 getprop 当次读出空信息')

    // 设备恢复：不能因为「空结果被缓存 60s」还显示 SN —
    process.env.FAKE_ADB_PROPS = props
    const recovered = await deviceState('fake-serial', { cache, now: t0 + 3000 })
    assert.equal(recovered.info.sn, 'RECOVER123', '空 info 不能缓存满 60s')
    assert.equal(recovered.model, 'RG-station3')
  } finally {
    delete process.env.FAKE_ADB_PROPS
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('connect：adb 输出 failed to connect 时判失败且不写配置', async () => {
  const { chmodSync, mkdtempSync, readFileSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { connect } = await import('../src/device.js')

  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-remote-connect-'))
  const fakeAdb = path.join(dir, 'adb')
  const fakeAdbScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-adb.mjs')
  const fakeServerScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-server.mjs')
  writeFileSync(fakeAdb, `#!/bin/sh\nexec "${process.execPath}" "${fakeAdbScript}" "$@"\n`)
  chmodSync(fakeAdb, 0o755)
  const configFile = path.join(dir, 'config.json')
  const before = JSON.stringify(
    { host: '192.168.3.102', port: 5555, serial: '192.168.3.102:5555' },
    null,
    2,
  ) + '\n'
  writeFileSync(configFile, before)
  const env = {
    FAKE_ADB_STATE: path.join(dir, 'state.json'),
    FAKE_ADB_SERVER: fakeServerScript,
    FAKE_ADB_CONNECT_FAIL: '1',
    ROKID_REMOTE_ADB: fakeAdb,
    ROKID_REMOTE_CONFIG: configFile,
  }
  for (const [key, value] of Object.entries(env)) process.env[key] = value
  try {
    const failed = await connect('192.168.3.10:5555')
    assert.equal(failed.ok, false)
    assert.match(failed.output, /failed to connect/)
    assert.equal(readFileSync(configFile, 'utf8'), before, '连接失败不得改写配置')

    delete process.env.FAKE_ADB_CONNECT_FAIL
    const done = await connect('192.168.3.10:5555')
    assert.equal(done.ok, true)
    const conf = JSON.parse(readFileSync(configFile, 'utf8'))
    assert.equal(conf.serial, '192.168.3.10:5555')
    assert.equal(conf.host, '192.168.3.10')
  } finally {
    for (const key of Object.keys(env)) delete process.env[key]
  }
})

test('stripBinaryPrefix：截掉 screencap 的 [Warning] 文本前缀', async () => {
  const { stripBinaryPrefix } = await import('../src/device.js')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const prefixed = Buffer.concat([
    Buffer.from('[Warning] Multiple displays were found, but no display id was specified!\n'),
    png,
  ])
  assert.deepEqual(stripBinaryPrefix(prefixed), png)
  assert.deepEqual(stripBinaryPrefix(png), png)
  assert.deepEqual(stripBinaryPrefix(Buffer.from('garbage')), Buffer.from('garbage'))
})

test('parseBattery 解析 dumpsys battery 电量/充电态', () => {
  const text = [
    'Current Battery Service state:',
    '  AC powered: false',
    '  USB powered: true',
    '  Wireless powered: false',
    '  status: 2',
    '  health: 2',
    '  present: true',
    '  level: 87',
    '  scale: 100',
    '  voltage: 4301',
    '  temperature: 305',
  ].join('\n')
  const battery = parseBattery(text)
  assert.equal(battery.level, 87)
  assert.equal(battery.scale, 100)
  assert.equal(battery.percent, 87)
  assert.equal(battery.status, 2)
  assert.equal(battery.charging, true)
  assert.equal(battery.temperature, 305)
  assert.equal(battery.voltage, 4301)
})

test('parseBattery 无 level 返回 null；scale 缺省按 100', () => {
  assert.equal(parseBattery('Battery Service state: no level'), null)
  const battery = parseBattery('level: 52')
  assert.equal(battery.percent, 52)
  assert.equal(battery.charging, false)
})

test('resolveAdbBin：ROKID_REMOTE_ADB 覆盖优先，且与 adbBin 一致', async () => {
  const { resolveAdbBin, adbBin } = await import('../src/device.js')
  const old = process.env.ROKID_REMOTE_ADB
  process.env.ROKID_REMOTE_ADB = '/tmp/fake-adb'
  try {
    assert.equal(resolveAdbBin(), '/tmp/fake-adb')
    assert.equal(adbBin(), '/tmp/fake-adb')
  } finally {
    if (old === undefined) delete process.env.ROKID_REMOTE_ADB
    else process.env.ROKID_REMOTE_ADB = old
  }
})

test('resolveAdbBin：未覆盖时探测到可执行 adb（绝对路径或 PATH 兜底）', async () => {
  const { resolveAdbBin } = await import('../src/device.js')
  const old = process.env.ROKID_REMOTE_ADB
  delete process.env.ROKID_REMOTE_ADB
  try {
    const bin = resolveAdbBin()
    if (bin === 'adb') return // 仅 PATH 兜底也算通过
    assert.ok(bin.startsWith('/'), '应当是绝对路径: ' + bin)
    assert.ok((await import('node:fs')).existsSync(bin), '应当存在: ' + bin)
  } finally {
    if (old !== undefined) process.env.ROKID_REMOTE_ADB = old
  }
})
