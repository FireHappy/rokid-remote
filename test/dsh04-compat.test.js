// DSH 0.4 兼容声明与客户端 API 回归：
// - engines.dsh 精确只声明 0.4.0-rc.1 所在的 0.4.x（不覆盖 0.3 / 0.5）
// - dsh.client.inject 的两个 dsh-client 包与 peerDependencies 同步到 0.4.0-rc.1
// - 客户端改用原生 sidebarRightTabs / sidebarRight，不再依赖 better-sidebar
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8')

test('DSH 0.4 清单：engines.dsh、client.inject 与 peerDependencies 一致', () => {
  const pkg = JSON.parse(read('../package.json'))
  assert.equal(pkg.engines && pkg.engines.dsh, '^0.4.0-rc.1')
  assert.deepEqual(pkg.dsh.client.inject, [
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-slots',
  ])
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-client-locale'], '^0.4.0-rc.1')
  assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-client-ui-slots'], '^0.4.0-rc.1')
  // 兼容 DSH 0.4 宿主提供的 React 19；同时保留独立 Web 版使用的 React 18 UMD 依赖范围
  assert.match(pkg.peerDependencies.react, /\^19\.3\.1/)
  assert.match(pkg.peerDependencies.react, /\^18\.2\.0/)
  assert.equal(pkg.peerDependencies['@deepseek-ai/cordis'], '^4.0.5', '^4.0.5 已覆盖宿主 4.3.0，无需放宽主版本')
})

test('DSH 0.4 客户端：使用原生 sidebarRightTabs / sidebarRight，无 better-sidebar 残留', () => {
  const client = read('../lib/client.js')
  assert.match(client, /const inject = \['slots', 'sidebarRight', 'sidebarRightTabs'\]/)
  assert.match(client, /ctx\.sidebarRightTabs\.register\(\{[\s\S]{0,300}id: 'rokid-remote',[\s\S]{0,100}kind: 'rokid-remote'/)
  assert.match(client, /ctx\.sidebarRight\.openTab\('rokid-remote'\)/)
  assert.match(client, /name: 'sidebar\.right\.pane\.tab'/)
  assert.match(client, /name: 'sidebar\.right\.pane\.tab\.title'/)
  assert.match(client, /name: 'conversation\.session\.header\.utilities'/)
  assert.doesNotMatch(client, /betterSidebar|registerTab\(|better\.openTab/)
})

test('DSH 0.4 客户端：页签正文用 useTabInfo 读取可见态并透传面板', () => {
  const client = read('../lib/client.js')
  assert.match(client, /typeof props\.useTabInfo === 'function' \? props\.useTabInfo\(\)/)
  assert.match(client, /const visible = !!\(info && info\.tab && info\.tab\.visible\)/)
})
