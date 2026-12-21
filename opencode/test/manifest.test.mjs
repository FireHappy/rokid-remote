import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { RokidRpc } from '../rpc.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgDir = path.resolve(here, '..')

test('manifest: package.json 导出服务端、GUI 与 RPC', () => {
  const pkg = JSON.parse(readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'opencode-rokid-remote')
  assert.equal(pkg.exports['.'], './server.mjs')
  assert.equal(pkg.exports['./gui-experimental'], './gui/plugin.toml')
  assert.equal(pkg.exports['./rpc'], './rpc.mjs')
  for (const [key, value] of Object.entries(pkg.exports)) {
    if (key === './package.json') continue
    assert.ok(existsSync(path.resolve(pkgDir, value)), `${key} -> ${value} 不存在`)
  }
})

test('manifest: gui/plugin.toml 字段与能力', () => {
  const toml = readFileSync(path.join(pkgDir, 'gui/plugin.toml'), 'utf8')
  assert.match(toml, /^id = "rokid-remote"$/m)
  assert.match(toml, /^contract = "1\.22"$/m)
  assert.match(toml, /^entry = "init\.js"$/m)
  assert.match(toml, /capabilities = \["embeds", "server-rpc"\]/)
  assert.ok(existsSync(path.join(pkgDir, 'gui/init.js')))
  assert.ok(existsSync(path.join(pkgDir, 'gui/icons/rokid.svg')))
})

test('rpc: 契约定义', () => {
  assert.equal(RokidRpc.id, 'rokid-remote')
  assert.ok(RokidRpc.methods.status)
  assert.deepEqual(RokidRpc.events, {})
})
