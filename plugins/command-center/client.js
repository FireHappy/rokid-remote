// Rokid Remote Command Center —— 客户端（ModuleLoader chunk）
//
// 挂载：DSH 右侧边栏「命令中心」页签。
//   GET  /remote/command/state      注册表 + 运行摘要
//   GET  /remote/command/output?id= 运行输出增量轮询
//   POST /remote/command/save|delete|serial|run|stop
//
// 约束：纯 h() 手写、无构建步骤、无外部依赖；颜色全部使用 DSH 主题变量。
window.__ModuleLoader__.load({
  id: 'rokid-remote-command-center',
  factory: (require) => {
    'use strict'
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = React

    const API = '/remote/command'
    const POLL_MS = 2500
    const RUN_POLL_MS = 600
    const MAX_CLIENT_LINES = 500

    const C = {
      text: 'var(--dsw-alias-label-primary, #2c3138)',
      sub: 'var(--dsw-alias-label-secondary, #8a919c)',
      faint: 'var(--dsw-alias-label-tertiary, #b3bac4)',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.16))',
      hairline: 'var(--dsw-alias-hairline, rgba(127,127,127,0.10))',
      surface: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05))',
      surface2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.09))',
      accent: 'var(--dsw-alias-brand-primary, #4f8ef7)',
      success: 'var(--dsw-alias-state-success-primary, #3ecf8e)',
      warn: 'var(--dsw-alias-state-warn-primary, #e8a33d)',
      error: 'var(--dsw-alias-state-error-primary, #e5484d)',
      mono: 'var(--dsl-terminal-font, ui-monospace, SFMono-Regular, Menlo, monospace)',
      radius: 'var(--dsl-web-radius, 10px)',
    }

    const TYPE_COLOR = { ADB: '#FF9800', CMD: '#2196F3' }

    const inputStyle = {
      minWidth: 0,
      padding: '5px 8px',
      borderRadius: 7,
      border: '1px solid ' + C.border,
      background: 'transparent',
      color: C.text,
      fontSize: 12,
      outline: 'none',
      boxSizing: 'border-box',
    }

    function buttonStyle(primary) {
      return {
        padding: '4px 10px',
        borderRadius: 7,
        border: '1px solid ' + (primary ? C.accent : C.border),
        background: primary ? C.accent : 'transparent',
        color: primary ? '#fff' : C.text,
        fontSize: 11,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }
    }

    function smallButton(label, onClick, opts = {}) {
      return h(
        'button',
        {
          type: 'button',
          onClick,
          disabled: !!opts.disabled,
          title: opts.title,
          style: {
            ...buttonStyle(!!opts.primary),
            opacity: opts.disabled ? 0.45 : 1,
            cursor: opts.disabled ? 'not-allowed' : 'pointer',
          },
        },
        label,
      )
    }

    function errorText(response, payload) {
      const detail = payload && payload.error && payload.error.message
      if (detail) return detail
      return '请求失败（HTTP ' + response.status + '）'
    }

    async function requestJson(url, options) {
      const response = await fetch(url, {
        credentials: 'same-origin',
        ...(options || {}),
        headers: options && options.body ? { 'content-type': 'application/json' } : undefined,
      })
      const text = await response.text()
      let payload = null
      try {
        payload = text ? JSON.parse(text) : null
      } catch {
        payload = null
      }
      if (!response.ok || !payload || payload.ok === false) {
        throw new Error(errorText(response, payload))
      }
      return payload
    }

    const getJson = (path) => requestJson(API + path)
    const postJson = (path, body) => requestJson(API + path, { method: 'POST', body: JSON.stringify(body) })

    function TypeBadge({ type }) {
      const color = TYPE_COLOR[type] || C.sub
      return h(
        'span',
        {
          style: {
            fontSize: 10,
            lineHeight: '15px',
            padding: '0 6px',
            borderRadius: 5,
            color,
            border: '1px solid ' + color,
            background: color + '18',
          },
        },
        type,
      )
    }

    /** 单条命令卡片：就地编辑参数、运行、停止。 */
    function CommandCard({ command, onEdit, onDelete, onRun, run }) {
      const [params, setParams] = useState({ ...command.params })
      const paramsKey = JSON.stringify(command.params)

      useEffect(() => {
        setParams({ ...command.params })
      }, [command.id, paramsKey])

      const running = !!run && run.status === 'running'
      const paramKeys = Object.keys(params)

      return h(
        'div',
        {
          style: {
            border: '1px solid ' + C.border,
            borderRadius: C.radius,
            background: C.surface,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 7,
            minWidth: 0,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
          h('div', { style: { fontWeight: 600, fontSize: 12.5, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 } }, command.name),
          h(TypeBadge, { type: command.type }),
        ),
        command.description
          ? h('div', { style: { fontSize: 11, color: C.sub, lineHeight: '16px' } }, command.description)
          : null,
        h(
          'code',
          {
            style: {
              fontFamily: C.mono,
              fontSize: 10.5,
              color: C.sub,
              background: C.surface2,
              borderRadius: 6,
              padding: '5px 7px',
              wordBreak: 'break-all',
              maxHeight: 50,
              overflow: 'hidden',
            },
          },
          command.command,
        ),
        paramKeys.length > 0
          ? h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 6 } },
              paramKeys.map((key) =>
                h(
                  'label',
                  { key, style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                  h('span', { style: { fontSize: 10, color: C.faint, fontFamily: C.mono } }, '{' + key + '}'),
                  h('input', {
                    value: params[key] || '',
                    placeholder: '值',
                    onChange: (event) => setParams((prev) => ({ ...prev, [key]: event.target.value })),
                    style: { ...inputStyle, fontSize: 11, padding: '3px 6px' },
                  }),
                ),
              ),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 1 } },
          smallButton(running ? '停止' : '运行', () => {
            if (running) onRun(command, params, true)
            else onRun(command, params, false)
          }, { primary: !running }),
          h('span', { style: { flex: 1 } }),
          smallButton('编辑', () => onEdit(command)),
          smallButton('删除', () => onDelete(command)),
        ),
      )
    }

    /** 运行输出面板：轮询增量，跑完自动停。 */
    function RunOutput({ active, onClose }) {
      const [lines, setLines] = useState([])
      const [run, setRun] = useState(null)
      const [error, setError] = useState('')
      const fromRef = useRef(0)
      const endRef = useRef(null)

      useEffect(() => {
        fromRef.current = 0
        setLines([])
        setRun(null)
        setError('')
        let cancelled = false
        let timer = null

        const tick = async () => {
          try {
            const data = await getJson('/output?id=' + encodeURIComponent(active.runId) + '&from=' + fromRef.current)
            if (cancelled) return
            setRun(data.run)
            fromRef.current = data.next
            if (data.lines && data.lines.length > 0) {
              setLines((prev) => prev.concat(data.lines).slice(-MAX_CLIENT_LINES))
            }
            if (data.run && data.run.status === 'running') {
              timer = setTimeout(tick, RUN_POLL_MS)
            }
          } catch (err) {
            if (!cancelled) setError(err instanceof Error ? err.message : String(err))
          }
        }

        tick()
        return () => {
          cancelled = true
          if (timer) clearTimeout(timer)
        }
      }, [active.runId])

      useEffect(() => {
        if (endRef.current) endRef.current.scrollTop = endRef.current.scrollHeight
      }, [lines.length])

      const status = run ? run.status : '加载中'
      const color = status === 'running' ? C.accent : status === 'done' ? C.success : status === 'stopped' ? C.warn : C.error

      return h(
        'div',
        {
          style: {
            border: '1px solid ' + C.border,
            borderRadius: C.radius,
            background: C.surface,
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            maxHeight: 260,
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', { style: { width: 7, height: 7, borderRadius: '50%', background: color, flex: '0 0 auto' } }),
          h('span', { style: { fontSize: 12, fontWeight: 600, color: C.text, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, active.name),
          h('span', { style: { fontSize: 10.5, color: color } }, status + (run && run.exitCode !== null && run.exitCode !== undefined ? ' · exit=' + run.exitCode : '')),
          smallButton('关闭', onClose),
        ),
        error ? h('div', { style: { fontSize: 11, color: C.error } }, error) : null,
        h(
          'div',
          {
            ref: endRef,
            style: {
              flex: 1,
              overflow: 'auto',
              fontFamily: C.mono,
              fontSize: 10.5,
              lineHeight: '15px',
              color: C.text,
              background: C.surface2,
              borderRadius: 6,
              padding: '6px 8px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
              minHeight: 60,
            },
          },
          lines.length === 0
            ? h('span', { style: { color: C.faint } }, run && run.status === 'running' ? '等待输出…' : '（暂无输出）')
            : lines.map((line) =>
                h(
                  'div',
                  { key: line.n, style: { color: line.stream === 'stderr' ? C.warn : C.text } },
                  line.text || '\u00a0',
                ),
              ),
        ),
      )
    }

    function parseParamsText(text) {
      const params = {}
      for (const rawLine of String(text || '').split('\n')) {
        const line = rawLine.trim()
        if (!line) continue
        const index = line.indexOf('=')
        if (index <= 0) continue
        const key = line.slice(0, index).trim()
        if (!/^[A-Za-z0-9_]+$/.test(key)) continue
        params[key] = line.slice(index + 1).trim()
      }
      return params
    }

    function paramsToText(params) {
      return Object.entries(params || {})
        .map(([key, value]) => key + '=' + value)
        .join('\n')
    }

    /** 新建/编辑对话框。 */
    function CommandEditor({ initial, onCancel, onSaved }) {
      const editing = !!initial && !!initial.id
      const [name, setName] = useState(initial ? initial.name : '')
      const [type, setType] = useState(initial ? initial.type : 'ADB')
      const [group, setGroup] = useState(initial ? initial.group : 'ADB')
      const [description, setDescription] = useState(initial ? initial.description : '')
      const [command, setCommand] = useState(initial ? initial.command : '')
      const [paramsText, setParamsText] = useState(initial ? paramsToText(initial.params) : '')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      const save = async () => {
        if (!name.trim() || !command.trim()) {
          setError('名称与命令不能为空')
          return
        }
        setBusy(true)
        setError('')
        try {
          const payload = await postJson('/save', {
            command: {
              id: initial ? initial.id : undefined,
              name: name.trim(),
              type,
              group: group.trim() || (type === 'ADB' ? 'ADB' : 'CMD'),
              description: description.trim(),
              command: command.trim(),
              params: parseParamsText(paramsText),
            },
          })
          onSaved(payload.command)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      const label = (text) => h('span', { style: { fontSize: 10.5, color: C.sub } }, text)
      const field = (text, control) => h('label', { style: { display: 'flex', flexDirection: 'column', gap: 3 } }, label(text), control)

      return h(
        'div',
        {
          style: {
            position: 'absolute',
            inset: 0,
            background: 'rgba(0,0,0,0.28)',
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'center',
            padding: '18px 10px',
            zIndex: 20,
          },
        },
        h(
          'div',
          {
            style: {
              width: '100%',
              maxWidth: 480,
              maxHeight: '100%',
              overflow: 'auto',
              background: 'var(--dsw-alias-bg-elevated, ' + C.surface + ')',
              border: '1px solid ' + C.border,
              borderRadius: C.radius,
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 9,
              boxShadow: '0 8px 30px rgba(0,0,0,0.18)',
            },
          },
          h('div', { style: { fontSize: 13, fontWeight: 600, color: C.text } }, editing ? '编辑命令' : '新建命令'),
          field('名称', h('input', { value: name, onChange: (e) => setName(e.target.value), style: inputStyle, placeholder: '如：安装 APK' })),
          h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h('div', { style: { flex: '1 1 0', display: 'flex', flexDirection: 'column', gap: 3 } }, label('类型'), h(
              'select',
              { value: type, onChange: (e) => setType(e.target.value), style: inputStyle },
              h('option', { value: 'ADB' }, 'ADB（自动加 -s serial）'),
              h('option', { value: 'CMD' }, 'CMD（本机 shell）'),
            )),
            h('div', { style: { flex: '1 1 0', display: 'flex', flexDirection: 'column', gap: 3 } }, label('分组'), h('input', { value: group, onChange: (e) => setGroup(e.target.value), style: inputStyle, placeholder: '如：ADB / 日志 / 性能' })),
          ),
          field(
            '命令模板（{key} 为参数占位符，ADB 命令无需写 -s）',
            h('textarea', {
              value: command,
              onChange: (e) => setCommand(e.target.value),
              rows: 3,
              style: { ...inputStyle, resize: 'vertical', fontFamily: C.mono, fontSize: 11, lineHeight: '17px' },
              placeholder: 'adb install -r {apk_path}',
            }),
          ),
          field(
            '参数（每行 key=value，可留空）',
            h('textarea', {
              value: paramsText,
              onChange: (e) => setParamsText(e.target.value),
              rows: 3,
              style: { ...inputStyle, resize: 'vertical', fontFamily: C.mono, fontSize: 11, lineHeight: '17px' },
              placeholder: 'apk_path=D:\\build\\app.apk',
            }),
          ),
          field('说明（可选）', h('input', { value: description, onChange: (e) => setDescription(e.target.value), style: inputStyle, placeholder: '给人和 agent 看的用途说明' })),
          error ? h('div', { style: { fontSize: 11, color: C.error } }, error) : null,
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: 6, marginTop: 2 } },
            smallButton('取消', onCancel, { disabled: busy }),
            smallButton(busy ? '保存中…' : '保存', save, { primary: true, disabled: busy }),
          ),
        ),
      )
    }

    function RokidRemoteCommandPanel() {
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [query, setQuery] = useState('')
      const [serialDraft, setSerialDraft] = useState('')
      const [serialDirty, setSerialDirty] = useState(false)
      const [editing, setEditing] = useState(null)
      const [active, setActive] = useState(null)
      const serialInitialized = useRef(false)

      const load = useCallback(async (quiet) => {
        try {
          const payload = await getJson('/state')
          setData(payload)
          setError('')
          if (!serialInitialized.current) {
            serialInitialized.current = true
            setSerialDraft(payload.serial || '')
          }
        } catch (err) {
          if (!quiet) setError(err instanceof Error ? err.message : String(err))
        }
      }, [])

      useEffect(() => {
        load()
        const timer = setInterval(() => load(true), POLL_MS)
        return () => clearInterval(timer)
      }, [load])

      useEffect(() => {
        if (!serialDirty && data) setSerialDraft(data.serial || '')
      }, [data && data.serial])

      const commands = (data && data.commands) || []
      const runningById = useMemo(() => {
        const map = new Map()
        for (const run of (data && data.running) || []) map.set(run.commandId, run)
        for (const run of (data && data.recent) || []) {
          if (!map.has(run.commandId)) map.set(run.commandId, run)
        }
        return map
      }, [data])

      const filtered = useMemo(() => {
        const keyword = query.trim().toLowerCase()
        if (!keyword) return commands
        return commands.filter((command) =>
          [command.name, command.command, command.group, command.description, command.type]
            .filter(Boolean)
            .some((field) => String(field).toLowerCase().includes(keyword)),
        )
      }, [commands, query])

      const grouped = useMemo(() => {
        const map = new Map()
        for (const command of filtered) {
          const key = command.group || '未分组'
          if (!map.has(key)) map.set(key, [])
          map.get(key).push(command)
        }
        return [...map.entries()]
      }, [filtered])

      const saveSerial = async () => {
        try {
          const payload = await postJson('/serial', { serial: serialDraft.trim() })
          setSerialDirty(false)
          setSerialDraft(payload.serial || '')
          await load(true)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }

      const runCommand = async (command, params, stop) => {
        try {
          if (stop) {
            const run = runningById.get(command.id)
            if (run) await postJson('/stop', { runId: run.id })
            return
          }
          const payload = await postJson('/run', { id: command.id, params })
          setActive({ runId: payload.run.id, name: command.name })
          await load(true)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }

      const deleteCommand = async (command) => {
        if (typeof window !== 'undefined' && !window.confirm('删除命令「' + command.name + '」？')) return
        try {
          await postJson('/delete', { id: command.id })
          await load(true)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        }
      }

      const header = h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('span', { style: { fontSize: 13, fontWeight: 700, color: C.text } }, '命令中心'),
        h('span', { style: { fontSize: 10.5, color: C.faint } }, commands.length + ' 条命令'),
        h('span', { style: { flex: 1 } }),
        smallButton('＋ 新建', () => setEditing({}), { primary: true }),
      )

      if (!data) {
        return h(
          'div',
          { style: { padding: 14, color: C.sub, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 8 } },
          error ? h('div', { style: { color: C.error } }, error) : '正在加载命令注册表…',
        )
      }

      return h(
        'div',
        { style: { position: 'relative', height: '100%', display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 10px 6px', boxSizing: 'border-box', color: C.text } },
        header,
        h(
          'div',
          { style: { display: 'flex', gap: 6 } },
          h('input', {
            value: query,
            onChange: (event) => setQuery(event.target.value),
            placeholder: '搜索名称 / 命令 / 分组',
            style: { ...inputStyle, flex: '1 1 auto' },
          }),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 6, alignItems: 'center' } },
          h('span', { style: { fontSize: 10.5, color: C.sub, whiteSpace: 'nowrap' } }, '设备 serial'),
          h('input', {
            value: serialDraft,
            onChange: (event) => {
              setSerialDraft(event.target.value)
              setSerialDirty(true)
            },
            placeholder: '如 192.168.4.173:5555（ADB 命令自动 -s）',
            style: { ...inputStyle, flex: '1 1 auto' },
          }),
          smallButton('保存', saveSerial, { disabled: !serialDirty }),
        ),
        error ? h('div', { style: { fontSize: 11, color: C.error, lineHeight: '16px' } }, error) : null,
        h(
          'div',
          { style: { flex: 1, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 10, paddingRight: 2 } },
          grouped.length === 0
            ? h('div', { style: { color: C.faint, fontSize: 12, padding: 8 } }, query ? '没有匹配的命令' : '注册表为空，点击「＋ 新建」添加')
            : grouped.map(([group, list]) =>
                h(
                  'div',
                  { key: group, style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                    h('span', { style: { fontSize: 11, fontWeight: 600, color: C.sub } }, group),
                    h('span', { style: { fontSize: 10, color: C.faint } }, list.length + ' 条'),
                    h('span', { style: { flex: 1, height: 1, background: C.hairline } }),
                  ),
                  h(
                    'div',
                    { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))', gap: 8 } },
                    list.map((command) =>
                      h(CommandCard, {
                        key: command.id,
                        command,
                        run: runningById.get(command.id) || null,
                        onRun: runCommand,
                        onEdit: setEditing,
                        onDelete: deleteCommand,
                      }),
                    ),
                  ),
                ),
              ),
        ),
        active ? h(RunOutput, { active, onClose: () => setActive(null) }) : null,
        h(
          'div',
          { style: { fontSize: 10, color: C.faint, lineHeight: '15px', borderTop: '1px solid ' + C.hairline, paddingTop: 5 } },
          '命令保存在 ~/.rokid-remote/commands.json；仅运行注册表里的命令，不做任意 shell 透传。agent 通过 rokid_remote_command 工具使用同一份注册表。',
        ),
        editing ? h(CommandEditor, {
          initial: editing,
          onCancel: () => setEditing(null),
          onSaved: async () => {
            setEditing(null)
            await load(true)
          },
        }) : null,
      )
    }

    function RokidRemoteCommandTabTitle() {
      return h('span', { style: { fontWeight: 600 } }, '命令中心')
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.effect(() => {
        const disposers = []
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: 'rokid-remote-command-center',
          inject: (sessionId) => ({ sessionId }),
        }, RokidRemoteCommandPanel)))

        // better-sidebar 接管右侧边栏时宿主原生 tab 槽不渲染，需注册到它的 tab 服务。
        // 未安装 better-sidebar 时该回调永不触发，原生槽位仍生效。
        disposers.push(ctx.inject(['betterSidebar'], (injected) => {
          const better = injected.get('betterSidebar')
          if (!better || typeof better.registerTab !== 'function') return () => {}
          try {
            const end = better.registerTab({
              id: 'rokid-remote-command-center',
              title: '命令中心',
              description: '通用命令注册表：搜索、填参、运行、实时输出',
              single: true,
              component: (tabProps) => {
                const sid = tabProps && tabProps.scope && tabProps.scope.sessionId
                return h(RokidRemoteCommandPanel, { key: 'rokid-remote-command-center:' + (sid || 'default') })
              },
            })
            return () => { try { end() } catch { /* ignore */ } }
          } catch { return () => {} }
        }))
        disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: 'rokid-remote-command-center',
          inject: (sessionId) => ({ sessionId }),
        }, RokidRemoteCommandTabTitle)))
        return () => {
          for (const dispose of disposers) {
            try { dispose() } catch { /* ignore */ }
          }
        }
      })
    }

    exports.inject = inject
    exports.apply = apply
    exports.RokidRemoteCommandPanel = RokidRemoteCommandPanel
    exports.requestJson = requestJson
    return module.exports
  },
})
