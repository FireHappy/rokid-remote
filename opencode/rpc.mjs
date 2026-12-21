// Rokid Remote —— OpenCode 插件 RPC 契约
//
// 服务端部分注册实现，Desktop GUI 面板通过 Server.RpcAsync('rokid-remote', 'status', {})
// 取得本机 Web 宿主地址。

export const RPC_ID = 'rokid-remote'

export const RokidRpc = {
  id: RPC_ID,
  methods: {
    status: {
      input: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          url: { type: 'string' },
          port: { type: 'number' },
          reused: { type: 'boolean' },
        },
        required: ['ok', 'url', 'port', 'reused'],
        additionalProperties: false,
      },
    },
  },
  events: {},
}
