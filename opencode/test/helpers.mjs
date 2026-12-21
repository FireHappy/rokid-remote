import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixtures = path.join(repoRoot, 'test', 'fixtures')

export const ENV_KEYS = [
  'ROKID_REMOTE_ADB',
  'ROKID_REMOTE_CONFIG',
  'ROKID_REMOTE_BRIDGE_PORT',
  'ROKID_REMOTE_BRIDGE_REMOTE_PORT',
  'ROKID_REMOTE_BRIDGE_HOST',
  'ROKID_REMOTE_COMMAND_FILE',
  'ROKID_REMOTE_OPENCODE_PORT',
  'ROKID_REMOTE_OPENCODE_KEEPALIVE',
  'ROKID_REMOTE_WEB_PORT',
  'ROKID_REMOTE_SCREENSHOT_DIR',
  'FAKE_ADB_STATE',
  'FAKE_ADB_SERVER',
  'FAKE_ADB_FORWARDS',
  'FAKE_ADB_ARGV',
  'FAKE_ADB_CONTROL',
]

export function snapshotEnv() {
  const saved = {}
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  return saved
}

export function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

/** 离线测试环境：假 adb + 独立 config / 命令注册表 / 截图目录 */
export function setupOfflineEnv() {
  const dir = mkdtempSync(path.join(tmpdir(), 'rokid-opencode-test-'))
  const fakeAdb = path.join(dir, 'adb')
  writeFileSync(
    fakeAdb,
    `#!/bin/sh\nexec "${process.execPath}" "${path.join(fixtures, 'fake-adb.mjs')}" "$@"\n`,
  )
  chmodSync(fakeAdb, 0o755)
  const stateFile = path.join(dir, 'state.json')
  writeFileSync(stateFile, JSON.stringify({ port: null }))
  process.env.ROKID_REMOTE_ADB = fakeAdb
  process.env.ROKID_REMOTE_CONFIG = path.join(dir, 'config.json')
  process.env.ROKID_REMOTE_COMMAND_FILE = path.join(dir, 'commands.json')
  process.env.ROKID_REMOTE_SCREENSHOT_DIR = path.join(dir, 'shots')
  process.env.FAKE_ADB_STATE = stateFile
  process.env.FAKE_ADB_SERVER = path.join(fixtures, 'fake-server.mjs')
  process.env.FAKE_ADB_FORWARDS = path.join(dir, 'forwards.json')
  return {
    dir,
    cleanup() {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    },
  }
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 写一份测试用命令注册表（两条：一条立即完成，一条持续运行） */
export function writeTestCommands(file) {
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      serial: 'fake-serial',
      commands: [
        { id: 'echo-hello-0001', name: 'say hi', type: 'CMD', command: 'echo hi', params: {}, description: 'echo test', group: 'test' },
        { id: 'sleep-long-0001', name: 'sleep', type: 'CMD', command: 'sleep 5; echo done', params: {}, description: 'stop test', group: 'test' },
      ],
    }),
  )
}

export async function waitFor(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('waitFor timeout')
}
