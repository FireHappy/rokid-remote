// Rokid Remote —— 抢占式 MRC 租约单元测试
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { DeviceLease } from '../src/lease.js'

function tempLease(opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-lease-'))
  let now = 1_000_000
  const lease = new DeviceLease({ dir, ttlMs: 1000, now: () => now, ...opts })
  return {
    dir,
    lease,
    advance: (ms) => {
      now += ms
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('lease: claim/read/renew，focused 新 owner 直接覆盖抢占', () => {
  const { lease, cleanup } = tempLease()
  try {
    const serial = '192.168.3.102:5555'
    assert.equal(lease.read(serial), null)

    const a = lease.claim(serial, { id: 'DSH:1:a', app: 'DSH', pid: 1, clientId: 'a' })
    assert.equal(a.owner.id, 'DSH:1:a')
    assert.equal(lease.read(serial).owner.id, 'DSH:1:a')

    // 另一个宿主 focused 抢占：直接覆盖 owner
    const b = lease.claim(serial, { id: 'OpenCode:2:b', app: 'OpenCode', pid: 2, clientId: 'b' })
    assert.equal(b.owner.id, 'OpenCode:2:b')
    assert.equal(lease.read(serial).owner.id, 'OpenCode:2:b')

    // 旧 owner 不能续租/释放新 owner
    assert.equal(lease.renew(serial, 'DSH:1:a'), false)
    assert.equal(lease.release(serial, 'DSH:1:a'), false)
    assert.equal(lease.read(serial).owner.id, 'OpenCode:2:b')

    // 当前 owner 续租延后过期
    assert.equal(lease.renew(serial, 'OpenCode:2:b'), true)
  } finally {
    cleanup()
  }
})

test('lease: TTL 过期视为无主，原 owner 连接仍在可续租自愈，但新 owner 可抢占', () => {
  const { lease, advance, cleanup } = tempLease({ ttlMs: 1000 })
  try {
    const serial = 'serial-ttl'
    lease.claim(serial, { id: 'A:1:x', app: 'A', pid: 1, clientId: 'x' })
    advance(1500)
    assert.equal(lease.read(serial), null, '过期租约读取为 null')
    assert.equal(lease.renew(serial, 'A:1:x'), true, '同 owner 过期后短暂卡顿仍可续租自愈')
    assert.equal(lease.read(serial).owner.id, 'A:1:x', '续租后重新有效')

    advance(900)
    assert.equal(lease.renew(serial, 'A:1:x'), true, '到期前续租成功')
    advance(900)
    assert.equal(lease.read(serial).owner.id, 'A:1:x', '续租后仍未过期')
    assert.equal(lease.renew(serial, 'B:2:y'), false, '非 owner 不能续租')

    // 全新抢占者覆盖
    lease.claim(serial, { id: 'B:2:y', app: 'B', pid: 2, clientId: 'y' })
    assert.equal(lease.read(serial).owner.id, 'B:2:y')
    assert.equal(lease.release(serial, 'B:2:y'), true)
    assert.equal(lease.read(serial), null)
  } finally {
    cleanup()
  }
})

test('lease: serial 含特殊字符映射为安全文件名，不同 serial 不串号', () => {
  const { lease, cleanup } = tempLease()
  try {
    lease.claim('192.168.3.102:5555', { id: 'A:1:x', app: 'A', pid: 1 })
    lease.claim('usb/device#1', { id: 'B:2:y', app: 'B', pid: 2 })
    assert.equal(lease.read('192.168.3.102:5555').owner.id, 'A:1:x')
    assert.equal(lease.read('usb/device#1').owner.id, 'B:2:y')
  } finally {
    cleanup()
  }
})

test('lease: 陈旧锁自动清理；活跃锁等待超时抛错且不会无锁执行', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-mrc-lease-lock-'))
  try {
    const lease = new DeviceLease({ dir, ttlMs: 1000, lockWaitMs: 30, lockStaleMs: 500 })
    const serial = 'serial-lock'
    const lockFile = lease.fileFor(serial) + '.lock'

    // 陈旧锁（崩溃残留）：自动清理后正常 claim
    writeFileSync(lockFile, JSON.stringify({ token: 'dead', pid: 999999, at: Date.now() - 5000 }))
    const claimed = lease.claim(serial, { id: 'A:1:x', app: 'A', pid: 1 })
    assert.equal(claimed.owner.id, 'A:1:x')

    // 活跃锁：等待超时抛错，不执行 claim；解锁后恢复正常
    writeFileSync(lockFile, JSON.stringify({ token: 'live', pid: process.pid, at: Date.now() }))
    assert.throws(() => lease.claim(serial, { id: 'B:2:y', app: 'B', pid: 2 }), /device-lease-lock-timeout/)
    assert.equal(lease.read(serial).owner.id, 'A:1:x', '超时后租约未被篡改')
    unlinkSync(lockFile)
    assert.equal(lease.claim(serial, { id: 'B:2:y', app: 'B', pid: 2 }).owner.id, 'B:2:y')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lease: TTL env 通用名 ROKID_REMOTE_LEASE_TTL_MS 生效，旧 MRC 名兼容，显式 ttlMs 优先', () => {
  const prevGeneric = process.env.ROKID_REMOTE_LEASE_TTL_MS
  const prevOld = process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-lease-env-'))
  try {
    delete process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS
    process.env.ROKID_REMOTE_LEASE_TTL_MS = '4321'
    assert.equal(new DeviceLease({ dir }).ttlMs, 4321, '通用 env 生效')
    assert.equal(new DeviceLease({ dir, ttlMs: 999 }).ttlMs, 999, '显式 ttlMs 优先')

    delete process.env.ROKID_REMOTE_LEASE_TTL_MS
    process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS = '2468'
    assert.equal(new DeviceLease({ dir }).ttlMs, 2468, '旧 MRC env 仍兼容')
  } finally {
    if (prevGeneric === undefined) delete process.env.ROKID_REMOTE_LEASE_TTL_MS
    else process.env.ROKID_REMOTE_LEASE_TTL_MS = prevGeneric
    if (prevOld === undefined) delete process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS
    else process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS = prevOld
    rmSync(dir, { recursive: true, force: true })
  }
})
