// Rokid Remote —— 抢占式设备租约（scrcpy + MRC 共用；按资源 key 落盘）
//
// 语义：同一台设备（同一资源 key）的投屏上游只归一个 owner（宿主进程 + 面板窗口）所有。
// - 可见且聚焦的页面请求/上报焦点 → 直接覆盖租约抢占（claim）。
// - 失焦/后台但未隐藏 → 保留租约，不主动让出。
// - 隐藏/断开/owner 失效 → 释放（release）或等待 TTL 过期。
// - owner 定期 renew 续租；租约是文件锁级别的跨进程单例事实源。
//
// 用同步 fs：文件很小，且 Hub 的仲裁需要同步拿到结果才能决定是否起上游/发帧。
// claim/renew/release 用目录锁串行化，避免跨进程 TOCTOU（read 后覆盖/删掉别人新租约）。

import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const DEFAULT_LEASE_TTL_MS = 5_000
const LOCK_WAIT_MS = 500
const LOCK_STALE_MS = 2_000

function safeName(serial) {
  return String(serial || 'default').replace(/[^a-zA-Z0-9._-]/g, '_')
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* 极端环境不支持 Atomics.wait：退化为忙等 */
    const end = Date.now() + ms
    while (Date.now() < end) {
      /* busy */
    }
  }
}

export class DeviceLease {
  constructor(opts = {}) {
    if (!opts.dir && !opts.fileFor) throw new Error('DeviceLease 需要 dir')
    this.dir = opts.dir || ''
    const rawTtl = Number(
      opts.ttlMs ??
        process.env.ROKID_REMOTE_LEASE_TTL_MS ??
        process.env.ROKID_REMOTE_MRC_LEASE_TTL_MS ??
        DEFAULT_LEASE_TTL_MS,
    )
    this.ttlMs = Number.isFinite(rawTtl) ? Math.max(50, rawTtl) : DEFAULT_LEASE_TTL_MS
    this.now = opts.now ?? (() => Date.now())
    this.fileFor = opts.fileFor ?? ((serial) => path.join(this.dir, safeName(serial) + '.json'))
    this.lockWaitMs = Math.max(20, Number(opts.lockWaitMs ?? LOCK_WAIT_MS) || LOCK_WAIT_MS)
    this.lockStaleMs = Math.max(20, Number(opts.lockStaleMs ?? LOCK_STALE_MS) || LOCK_STALE_MS)
  }

  _withLock(serial, fn) {
    const file = this.fileFor(serial)
    const dir = path.dirname(file)
    mkdirSync(dir, { recursive: true })
    const lockFile = file + '.lock'
    const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const deadline = Date.now() + this.lockWaitMs
    let locked = false
    while (Date.now() <= deadline) {
      const tmp = `${lockFile}.tmp-${token}`
      try {
        writeFileSync(tmp, JSON.stringify({ token, pid: process.pid, at: Date.now() }), { mode: 0o600 })
        try {
          // 先写完整内容再原子 link：避免空锁文件/部分写被误判
          linkSync(tmp, lockFile)
          locked = true
          break
        } catch (error) {
          if (!error || error.code !== 'EEXIST') throw error
        }
      } finally {
        try {
          unlinkSync(tmp)
        } catch {
          /* ignore */
        }
      }
      // 检查陈旧锁（持锁进程崩溃）：rename 后核对 token，避免误删刚建立的新锁
      let snapshot = null
      try {
        snapshot = JSON.parse(readFileSync(lockFile, 'utf8'))
      } catch {
        snapshot = null
      }
      if (snapshot && Number.isFinite(Number(snapshot.at)) && Date.now() - Number(snapshot.at) > this.lockStaleMs) {
        const stalePath = `${lockFile}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`
        try {
          renameSync(lockFile, stalePath)
          let moved = null
          try {
            moved = JSON.parse(readFileSync(stalePath, 'utf8'))
          } catch {
            moved = null
          }
          if (snapshot.token && moved && moved.token !== snapshot.token) {
            // 误移了等待期间别人新建的锁：尽量原子恢复
            try {
              linkSync(stalePath, lockFile)
            } catch {
              /* 已有新锁 */
            }
          }
          try {
            unlinkSync(stalePath)
          } catch {
            /* ignore */
          }
        } catch {
          /* 被其它等待者清理 */
        }
        continue
      }
      sleepSync(5)
    }
    if (!locked) throw new Error('device-lease-lock-timeout')
    try {
      return fn()
    } finally {
      let current = null
      try {
        current = JSON.parse(readFileSync(lockFile, 'utf8'))
      } catch {
        current = null
      }
      if (!current || current.token === token) {
        try {
          unlinkSync(lockFile)
        } catch {
          /* ignore */
        }
      }
    }
  }

  _readRaw(serial) {
    try {
      const text = readFileSync(this.fileFor(serial), 'utf8')
      const lease = JSON.parse(text)
      if (!lease || typeof lease !== 'object' || !lease.owner || !lease.owner.id) return null
      return lease
    } catch {
      return null
    }
  }

  /** 读取有效租约；过期视为无主（不删除文件，避免与并发 claim 产生 TOCTOU） */
  read(serial) {
    const lease = this._readRaw(serial)
    if (!lease) return null
    const expiresAt = Number(lease.expiresAt) || 0
    if (expiresAt <= this.now()) return null
    return lease
  }

  /** 抢占/覆盖租约：返回新租约 */
  claim(serial, owner) {
    if (!owner || !owner.id) throw new Error('DeviceLease.claim 需要 owner.id')
    return this._withLock(serial, () => {
      const raw = this._readRaw(serial)
      const existing = raw && Number(raw.expiresAt) > this.now() ? raw : null
      const now = this.now()
      const lease = {
        version: 1,
        serial,
        owner: {
          id: String(owner.id),
          app: owner.app ? String(owner.app) : '',
          pid: Number(owner.pid) || 0,
          clientId: owner.clientId ? String(owner.clientId) : '',
        },
        claimedAt: existing && existing.owner.id === owner.id ? Number(existing.claimedAt) || now : now,
        updatedAt: now,
        expiresAt: now + this.ttlMs,
      }
      this._write(serial, lease)
      return lease
    })
  }

  /** 仅当当前 owner 匹配时续租；短暂过期但仍是同一 owner 也允许续租（进程卡顿自愈） */
  renew(serial, ownerId) {
    return this._withLock(serial, () => {
      const raw = this._readRaw(serial)
      if (!raw || raw.owner.id !== ownerId) return false
      const now = this.now()
      const lease = { ...raw, updatedAt: now, expiresAt: now + this.ttlMs }
      this._write(serial, lease)
      return true
    })
  }

  /** 仅当当前 owner 匹配时释放；返回是否删除 */
  release(serial, ownerId) {
    return this._withLock(serial, () => {
      const raw = this._readRaw(serial)
      if (!raw || raw.owner.id !== ownerId) return false
      return this._unlink(serial)
    })
  }

  /** 调试/测试用：当前有效租约快照 */
  peek(serial) {
    return this.read(serial)
  }

  _write(serial, lease) {
    const file = this.fileFor(serial)
    const dir = path.dirname(file)
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* 目录已存在/权限问题由写入暴露 */
    }
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`
    writeFileSync(tmp, JSON.stringify(lease), { mode: 0o600 })
    try {
      renameSync(tmp, file)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw error
    }
  }

  _unlink(serial) {
    try {
      rmSync(this.fileFor(serial), { force: true })
      return true
    } catch {
      return false
    }
  }
}

export { safeName as leaseFileSafeName }
