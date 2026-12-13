// Rokid Remote Command Center —— 服务端（cordis 插件）
//
// 通用命令注册表：开发者从右侧边栏「命令中心」页签管理并运行，agent 通过
// rokid_remote_command 工具运行；两端共享同一份数据、同一条执行路径（lib/core.js）。
//
// 路由（全部走宿主连接认证围栏）：
//   GET  /remote/command/state            → { commands, groups, serial, running, recent }
//   GET  /remote/command/output?id=&from= → { run, lines, next }（轮询增量输出）
//   POST /remote/command/save             { command }
//   POST /remote/command/delete           { id }
//   POST /remote/command/serial           { serial }（ADB 命令自动 -s serial）
//   POST /remote/command/run              { id, params }
//   POST /remote/command/stop             { runId }
//
// 注册表默认落盘 ~/.rokid-remote/commands.json（ROKID_REMOTE_COMMAND_FILE 可覆盖）。
// 命令来自种子（master_autotest 的 ADB/CMD 33 条）或 UI/工具写入；不做任意
// shell 透传，agent 只能运行注册表里已有的命令。

import { CommandCenter } from './core.js'

export const name = 'rokid-remote-command-center'

export const inject = ['webServer', 'connection', 'tools']

const PREFIX = '/remote/command'

function writeJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function writeError(res, status, code, message) {
  writeJson(res, status, { ok: false, error: { code, message } })
}

function queryOf(req) {
  try {
    return new URL(req.url, 'http://localhost').searchParams
  } catch {
    return new URLSearchParams()
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
      if (raw.length > 2_000_000) {
        reject(new Error('body-too-large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('invalid-json'))
      }
    })
    req.on('error', reject)
  })
}

function describeRun(run) {
  return `${run.name}（${run.type}）· ${run.command}`
}

function tail(lines, limit = 200) {
  return lines.slice(Math.max(0, lines.length - limit))
}

/**
 * 注册 rokid_remote_command 工具（普通 JSON-Schema 定义，不依赖 @deepseek-ai/dsh-tools）。
 * 工具只暴露注册表里的命令：list 看清单，run 跑一条，status/stop 跟进。
 */
function makeTool(center) {
  return {
    name: 'rokid_remote_command',
    description:
      '通用命令注册表（ADB/CMD，含 apk 安装、抓日志、截图拉取等团队常用命令）。用 action=list 查看已注册命令与 id/参数；用 action=run + id 运行一条命令，可传 params 覆盖默认 {占位符}；ADB 命令会自动加 -s <当前设备 serial>。run 默认最多等 20 秒并返回输出，未跑完时用 action=status + run_id 继续读输出，或 action=stop 停止。只能运行注册表中已有的命令，不能执行任意 shell。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'run', 'status', 'stop'],
          description: 'list 列出命令；run 运行；status 读运行输出；stop 停止运行。',
        },
        id: { type: 'string', description: '命令 id（run 必填，见 list 输出）' },
        params: {
          type: 'object',
          description: '覆盖命令默认参数的键值对，键对应命令模板里的 {占位符}',
          additionalProperties: { type: 'string' },
        },
        run_id: { type: 'string', description: '运行 id（status/stop 必填）' },
        wait_seconds: { type: 'number', description: 'run 等待输出的秒数，默认 20，0 表示立即返回' },
        from: { type: 'number', description: 'status 输出起始行号（上次返回的 next）' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args = {}) {
      const action = String(args.action || '')
      if (action === 'list') return listText(center)
      if (action === 'run') return await runText(center, args)
      if (action === 'status') return statusText(center, args)
      if (action === 'stop') return stopText(center, args)
      throw new Error(`未知 action：${action}（可选 list / run / status / stop）`)
    },
  }
}

function listText(center) {
  const commands = center.list()
  const lines = [`命令注册表：${commands.length} 条`, `设备 serial：${center.serial || '（未设置，ADB 命令不会自动加 -s）'}`]
  if (commands.length === 0) {
    lines.push('（空注册表）')
    return lines.join('\n')
  }
  for (const command of commands.slice(0, 200)) {
    const params = Object.entries(command.params)
      .map(([key, value]) => `${key}=${value === '' ? '(空)' : value}`)
      .join(', ')
    lines.push('', `- ${command.id} · ${command.name} [${command.type}] · ${command.group}`)
    lines.push(`  命令：${command.command}`)
    if (params) lines.push(`  参数：${params}`)
    if (command.description) lines.push(`  说明：${command.description}`)
  }
  if (commands.length > 200) lines.push('', `（仅显示前 200 条，共 ${commands.length} 条）`)
  return lines.join('\n')
}

async function runText(center, args) {
  if (!args.id) throw new Error('run 需要 id（先用 action=list 查看命令 id）')
  let params = {}
  if (args.params && typeof args.params === 'object' && !Array.isArray(args.params)) {
    params = args.params
  }
  const run = center.start(String(args.id), params)
  const seconds = Number.isFinite(Number(args.wait_seconds)) ? Math.max(0, Math.min(300, Number(args.wait_seconds))) : 20
  const current = seconds > 0 ? await center.wait(run.id, seconds * 1000) : run
  return formatRun(center, current || run, 120)
}

function statusText(center, args) {
  if (!args.run_id) throw new Error('status 需要 run_id（run 的返回里有）')
  const data = center.readRun(String(args.run_id), Number(args.from) || 0)
  if (!data) throw new Error(`未找到运行记录：${args.run_id}（运行记录只在内存里，重启后失效）`)
  return formatRunData(data.run, data.lines, data.next, 300)
}

function stopText(center, args) {
  if (!args.run_id) throw new Error('stop 需要 run_id')
  const ok = center.stop(String(args.run_id))
  return ok ? `已请求停止：${args.run_id}` : `没有可停止的运行：${args.run_id}（可能已结束或不存在）`
}

function formatRun(center, run, limit) {
  const data = center.readRun(run.id, 0)
  return formatRunData(run, data ? data.lines : [], data ? data.next : 0, limit, true)
}

function formatRunData(run, lines, next, limit = 120, full = false) {
  const elapsed = run.endedAt ? ((run.endedAt - run.startedAt) / 1000).toFixed(1) + 's' : '运行中'
  const head = [
    `命令：${run.command}`,
    `状态：${run.status}${run.exitCode === null || run.exitCode === undefined ? '' : `（exit=${run.exitCode}）`} · 用时 ${elapsed}`,
    `run_id：${run.id} · 输出游标 next=${next}`,
  ]
  if (run.status === 'running') head.push('仍在运行：可用 action=status 继续读输出，或 action=stop 停止。')
  const shown = full ? tail(lines, limit) : lines
  if (shown.length === 0) {
    head.push('', '（暂无输出）')
  } else {
    const omitted = lines.length - shown.length
    head.push('', omitted > 0 ? `输出（末 ${shown.length} 行，已省略 ${omitted} 行）：` : '输出：')
    for (const line of shown) head.push(line.text)
  }
  return head.join('\n')
}

export function apply(ctx, config = {}) {
  const debug = (line) => {
    if (process.env.ROKID_REMOTE_DEBUG) console.log('[rokid-remote-command-center]', line)
  }
  const file = config.file || process.env.ROKID_REMOTE_COMMAND_FILE
  const center = new CommandCenter({ file, log: debug })
  if (!file && process.env.ROKID_REMOTE_DEBUG) debug(`registry: ${center.list().length} commands`)

  ctx.effect(
    () => () => {
      center.dispose()
    },
    'rokid-remote-command-center: dispose runs',
  )

  // agent 侧：rokid_remote_command 工具；注册失败（重名/旧宿主）只降级不拖垮插件
  ctx.effect(() => {
    try {
      return ctx.tools.register(makeTool(center))
    } catch (error) {
      console.error('[rokid-remote-command-center] rokid_remote_command registration skipped:', error)
      return () => {}
    }
  }, 'rokid-remote-command-center: rokid_remote_command tool')

  // 同主插件：DSH 0.3 起 connection 不再提供 requestRejection，鉴权由 WebServer 在
  // 路由前完成；旧宿主仍走插件围栏。
  const connection = ctx.connection
  const fence = (req) =>
    typeof connection?.requestRejection === 'function'
      ? connection.requestRejection(req) === undefined
      : true
  const forbidden = (res) => writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'forbidden' } })
  const fail = (res, error) => {
    const code = error && error.code === 'missing-param' ? 'missing-param' : error && error.code === 'unknown-command' ? 'unknown-command' : 'internal'
    writeError(res, code === 'internal' ? 500 : 400, code, error instanceof Error ? error.message : String(error))
  }

  function route(method, path, handler, label) {
    return ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'exact',
          path,
          handler: async (req, res) => {
            try {
              if (!fence(req)) return forbidden(res)
              if (req.method !== method) return writeError(res, 405, 'method-error', `method ${method} only`)
              await handler(req, res)
            } catch (error) {
              fail(res, error)
            }
          },
        }),
      label,
    )
  }

  // GET /remote/command/state
  route(
    'GET',
    `${PREFIX}/state`,
    async (_req, res) => {
      writeJson(res, 200, {
        ok: true,
        serial: center.serial,
        commands: center.list(),
        groups: center.groups(),
        running: center.running(),
        recent: center.recent(),
        file: center.file,
      })
    },
    'rokid-remote-command-center: state',
  )

  // GET /remote/command/output?id=&from=
  route(
    'GET',
    `${PREFIX}/output`,
    async (req, res) => {
      const query = queryOf(req)
      const id = query.get('id')
      if (!id) return writeError(res, 400, 'bad-request', '缺少 id')
      const data = center.readRun(id, Number(query.get('from') || 0))
      if (!data) return writeError(res, 404, 'no-run', `未找到运行记录：${id}`)
      writeJson(res, 200, { ok: true, ...data })
    },
    'rokid-remote-command-center: run output',
  )

  // POST /remote/command/save
  route(
    'POST',
    `${PREFIX}/save`,
    async (req, res) => {
      const body = await readBody(req)
      const input = body.command || body
      if (!input || typeof input !== 'object') return writeError(res, 400, 'bad-request', '缺少 command')
      if (!String(input.name || '').trim() || !String(input.command || '').trim()) {
        return writeError(res, 400, 'bad-request', 'name 与 command 不能为空')
      }
      const command = center.save(input)
      writeJson(res, 200, { ok: true, command })
    },
    'rokid-remote-command-center: save',
  )

  // POST /remote/command/delete
  route(
    'POST',
    `${PREFIX}/delete`,
    async (req, res) => {
      const body = await readBody(req)
      if (!body.id) return writeError(res, 400, 'bad-request', '缺少 id')
      const removed = center.remove(String(body.id))
      if (!removed) return writeError(res, 404, 'no-command', `未找到命令：${body.id}`)
      writeJson(res, 200, { ok: true, id: body.id })
    },
    'rokid-remote-command-center: delete',
  )

  // POST /remote/command/serial
  route(
    'POST',
    `${PREFIX}/serial`,
    async (req, res) => {
      const body = await readBody(req)
      writeJson(res, 200, { ok: true, serial: center.setSerial(body.serial) })
    },
    'rokid-remote-command-center: serial',
  )

  // POST /remote/command/run
  route(
    'POST',
    `${PREFIX}/run`,
    async (req, res) => {
      const body = await readBody(req)
      if (!body.id) return writeError(res, 400, 'bad-request', '缺少 id')
      const params = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {}
      const run = center.start(String(body.id), params)
      writeJson(res, 200, { ok: true, run })
    },
    'rokid-remote-command-center: run',
  )

  // POST /remote/command/stop
  route(
    'POST',
    `${PREFIX}/stop`,
    async (req, res) => {
      const body = await readBody(req)
      if (!body.runId) return writeError(res, 400, 'bad-request', '缺少 runId')
      const stopped = center.stop(String(body.runId))
      writeJson(res, 200, { ok: true, stopped })
    },
    'rokid-remote-command-center: stop',
  )

  debug(describeRun({ name: 'ready', type: 'CMD', command: `${center.list().length} commands` }))
}
