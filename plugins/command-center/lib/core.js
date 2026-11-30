// Rokid Remote Command Center —— 命令注册表与运行器（纯 Node，无第三方依赖）
//
// 设计目标：一套「通用命令」注册表，开发者从侧栏可视化运行，agent 通过
// rokid_remote_command 工具运行；两边共享同一份数据与同一条执行路径。
//
// 注册表落盘：~/.rokid-remote/commands.json（ROKID_REMOTE_COMMAND_FILE 可覆盖）。
// 命令字段对齐 master_autotest 的 command 模块：
//   { id, name, type: 'ADB'|'CMD', command, params: {k: v}, description, group }
// 模板里的 {k} 在运行时用 params 替换；ADB 类型且未写 -s 时自动插入
// `-s <serial>`（serial 为注册表全局设置，对应 master 的 ip:port）。

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SEED_FILE = fileURLToPath(new URL('../seed/commands.json', import.meta.url))

export const MAX_LINES = 2000
export const MAX_RUNS = 20

export function defaultFile() {
  return process.env.ROKID_REMOTE_COMMAND_FILE || join(homedir(), '.rokid-remote', 'commands.json')
}

export function loadSeed() {
  const raw = JSON.parse(readFileSync(SEED_FILE, 'utf8'))
  const list = Array.isArray(raw) ? raw : raw.commands
  return (list || []).map((item) => normalizeCommand(item))
}

export function normalizeCommand(input) {
  const command = typeof input?.command === 'string' ? input.command : ''
  const params = {}
  if (input?.params && typeof input.params === 'object' && !Array.isArray(input.params)) {
    for (const [key, value] of Object.entries(input.params)) {
      if (value === null || value === undefined) continue
      params[key] = String(value)
    }
  }
  return {
    id: typeof input?.id === 'string' && input.id.length >= 8 ? input.id : randomUUID(),
    name: String(input?.name || '未命名命令').trim().slice(0, 120),
    type: input?.type === 'ADB' ? 'ADB' : 'CMD',
    command: command.slice(0, 20000),
    params,
    description: String(input?.description || '').slice(0, 500),
    group: String(input?.group || '未分组').slice(0, 60),
  }
}

/** 模板里出现的占位符，按出现顺序去重。 */
export function placeholdersOf(command) {
  const seen = new Set()
  const keys = []
  for (const match of String(command || '').matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    if (!seen.has(match[1])) {
      seen.add(match[1])
      keys.push(match[1])
    }
  }
  return keys
}

/** POSIX 单引号转义：把任意值变成 shell 的一个字面 token。 */
export function shellQuote(value) {
  const text = String(value == null ? '' : value)
  if (!text) return "''"
  return "'" + text.replace(/'/g, "'\\''") + "'"
}

/** adb shell 需要二次转义：adb 把参数拼成一行交给设备 shell，必须让设备侧收到带引号的字面量。 */
export function adbShellQuote(value) {
  const inner = shellQuote(value)
  return '"' + inner.replace(/(["\\$`])/g, '\\$1') + '"'
}

/** 参数替换（{k}，含特殊键 {serial}）；缺失参数抛错，避免静默跑错命令。 */
export function substitute(command, params = {}, serial = '') {
  const missing = []
  const template = String(command || '')
  // adb shell 的后续参数会在设备端再经一层 shell：只做本地引号不够，会被设备 shell 重新拆开
  const quote = /^adb\b[\s\S]*?\bshell\b/.test(template) ? adbShellQuote : shellQuote
  const text = template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, key) => {
    if (key === 'serial') return quote(serial)
    const value = params[key]
    if (value === undefined) {
      missing.push(key)
      return ''
    }
    return quote(value)
  })
  if (missing.length > 0) {
    const error = new Error(`缺少命令参数：${missing.join(', ')}`)
    error.code = 'missing-param'
    error.params = missing
    throw error
  }
  return text
}

/** ADB 命令未显式 -s 时，把 -s <serial> 插到 adb 之后（对齐 master CommandRunner）。 */
export function insertSerial(text, serial) {
  const trimmed = String(text || '').trim()
  if (!serial || !trimmed) return trimmed
  const parts = trimmed.split(/\s+/)
  if (parts[0] !== 'adb' || parts.includes('-s')) return trimmed
  parts.splice(1, 0, '-s', shellQuote(serial))
  return parts.join(' ')
}

export function resolveCommand(command, params = {}, serial = '') {
  const merged = { ...(command.params || {}), ...(params || {}) }
  let text = substitute(command.command, merged, serial)
  if (command.type === 'ADB') text = insertSerial(text, serial)
  return text
}

function groupCount(list) {
  return list.reduce((acc, item) => {
    acc[item.group] = (acc[item.group] || 0) + 1
    return acc
  }, {})
}

/** 命令注册表 + 内存中的运行记录（记录不落盘，重启即清）。 */
export class CommandCenter {
  constructor({ file = defaultFile(), log = () => {}, cwd = process.env.HOME } = {}) {
    this.file = file
    this.log = log
    this.cwd = cwd || undefined
    this.runs = new Map()
    this.store = this.#load()
  }

  #load() {
    if (!existsSync(this.file)) {
      const store = { version: 1, serial: '', commands: loadSeed() }
      this.store = store
      this.#persist()
      return store
    }
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      const store = {
        version: 1,
        serial: typeof raw.serial === 'string' ? raw.serial : '',
        commands: (Array.isArray(raw.commands) ? raw.commands : []).map((item) => normalizeCommand(item)),
      }
      return store
    } catch (error) {
      // 坏文件不阻塞插件启动：备份后回退种子数据
      try {
        renameSync(this.file, `${this.file}.broken-${Date.now()}`)
      } catch {
        /* ignore */
      }
      this.log(`registry corrupted, fallback to seed: ${error instanceof Error ? error.message : error}`)
      const store = { version: 1, serial: '', commands: loadSeed() }
      this.store = store
      this.#persist()
      return store
    }
  }

  #persist() {
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 1, serial: this.store.serial, commands: this.store.commands }, null, 2))
    renameSync(tmp, this.file)
  }

  list() {
    return this.store.commands.slice()
  }

  groups() {
    return groupCount(this.list())
  }

  get(id) {
    return this.store.commands.find((item) => item.id === id) || null
  }

  get serial() {
    return this.store.serial
  }

  setSerial(serial) {
    this.store.serial = String(serial || '').trim().slice(0, 120)
    this.#persist()
    return this.store.serial
  }

  save(input) {
    const normalized = normalizeCommand(input)
    const index = this.store.commands.findIndex((item) => item.id === normalized.id)
    if (index >= 0) {
      this.store.commands[index] = normalized
    } else {
      this.store.commands.push(normalized)
    }
    this.#persist()
    return normalized
  }

  remove(id) {
    const index = this.store.commands.findIndex((item) => item.id === id)
    if (index < 0) return false
    this.store.commands.splice(index, 1)
    this.#persist()
    return true
  }

  /** 起一条命令；返回不含输出行的运行摘要。 */
  start(id, params = {}) {
    const command = this.get(id)
    if (!command) {
      const error = new Error(`未找到命令：${id}`)
      error.code = 'unknown-command'
      throw error
    }
    const text = resolveCommand(command, params, this.store.serial)
    if (!text.trim()) {
      const error = new Error('命令为空')
      error.code = 'empty-command'
      throw error
    }
    const run = {
      id: randomUUID(),
      commandId: command.id,
      name: command.name,
      type: command.type,
      command: text,
      status: 'running',
      exitCode: null,
      startedAt: Date.now(),
      endedAt: null,
      seq: 0,
      lines: [],
      partial: { stdout: '', stderr: '' },
      stopRequested: false,
      pid: null,
    }
    this.log(`run ${command.name}: ${text}`)
    let child
    try {
      child = spawn(text, {
        shell: true,
        cwd: this.cwd,
        detached: process.platform !== 'win32',
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      run.status = 'failed'
      run.exitCode = -1
      run.endedAt = Date.now()
      this.#pushLine(run, `启动失败：${error instanceof Error ? error.message : error}`, 'stderr')
      this.#remember(run)
      return this.#publicRun(run)
    }
    run.pid = child.pid || null
    const onData = (stream) => (chunk) => {
      const textChunk = chunk.toString('utf8')
      const parts = (run.partial[stream] + textChunk).split(/\n/)
      run.partial[stream] = parts.pop()
      for (const line of parts) this.#pushLine(run, line, stream)
    }
    child.stdout?.on('data', onData('stdout'))
    child.stderr?.on('data', onData('stderr'))
    child.on('error', (error) => {
      this.#pushLine(run, `进程错误：${error.message}`, 'stderr')
      this.#finish(run, -1, 'failed')
    })
    child.on('close', (code) => {
      for (const stream of ['stdout', 'stderr']) {
        if (run.partial[stream]) {
          this.#pushLine(run, run.partial[stream], stream)
          run.partial[stream] = ''
        }
      }
      this.#finish(run, code ?? -1, run.stopRequested ? 'stopped' : code === 0 ? 'done' : 'failed')
    })
    run.child = child
    this.#remember(run)
    return this.#publicRun(run)
  }

  #pushLine(run, text, stream) {
    run.lines.push({ n: run.seq++, stream, text: text.slice(0, 4000) })
    if (run.lines.length > MAX_LINES) run.lines.splice(0, run.lines.length - MAX_LINES)
  }

  #finish(run, code, status) {
    if (run.status !== 'running') return
    run.status = status
    run.exitCode = code
    run.endedAt = Date.now()
    this.log(`run ${run.name} ${status} exit=${code}`)
  }

  #remember(run) {
    this.runs.set(run.id, run)
    const ended = [...this.runs.values()].filter((item) => item.status !== 'running')
    if (ended.length > MAX_RUNS) {
      ended.sort((a, b) => a.startedAt - b.startedAt)
      for (const item of ended.slice(0, ended.length - MAX_RUNS)) this.runs.delete(item.id)
    }
  }

  #publicRun(run) {
    return {
      id: run.id,
      commandId: run.commandId,
      name: run.name,
      type: run.type,
      command: run.command,
      status: run.status,
      exitCode: run.exitCode,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      pid: run.pid,
    }
  }

  getRun(id) {
    return this.runs.get(id) || null
  }

  /** 取运行摘要与增量输出；from 是行号游标（返回 n >= from 的行）。 */
  readRun(id, from = 0) {
    const run = this.getRun(id)
    if (!run) return null
    const start = Number.isFinite(Number(from)) ? Math.max(0, Number(from)) : 0
    const lines = run.lines.filter((line) => line.n >= start)
    return {
      run: this.#publicRun(run),
      lines,
      next: run.seq,
    }
  }

  /** 等待运行结束（或在超时后返回当前状态）。 */
  wait(id, timeoutMs = 20000) {
    const run = this.getRun(id)
    if (!run) return Promise.resolve(null)
    if (run.status !== 'running') return Promise.resolve(this.#publicRun(run))
    return new Promise((resolve) => {
      const deadline = Date.now() + Math.max(0, timeoutMs)
      const timer = setInterval(() => {
        const current = this.getRun(id)
        if (!current) {
          clearInterval(timer)
          resolve(null)
          return
        }
        if (current.status !== 'running' || Date.now() >= deadline) {
          clearInterval(timer)
          resolve(this.#publicRun(current))
        }
      }, 50)
      timer.unref?.()
    })
  }

  stop(id) {
    const run = this.getRun(id)
    if (!run || run.status !== 'running' || !run.child) return false
    run.stopRequested = true
    const pid = run.child.pid
    try {
      if (process.platform !== 'win32' && pid) {
        process.kill(-pid, 'SIGTERM')
      } else {
        run.child.kill('SIGTERM')
      }
    } catch {
      try {
        run.child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }
    const hardTimer = setTimeout(() => {
      try {
        if (process.platform !== 'win32' && pid) process.kill(-pid, 'SIGKILL')
        else run.child.kill('SIGKILL')
      } catch {
        /* ignore */
      }
    }, 2000)
    hardTimer.unref?.()
    return true
  }

  running() {
    return [...this.runs.values()].filter((run) => run.status === 'running').map((run) => this.#publicRun(run))
  }

  recent() {
    return [...this.runs.values()]
      .filter((run) => run.status !== 'running')
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 10)
      .map((run) => this.#publicRun(run))
  }

  dispose() {
    for (const run of this.runs.values()) {
      if (run.status === 'running') this.stop(run.id)
    }
  }
}
