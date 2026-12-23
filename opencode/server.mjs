// Rokid Remote —— OpenCode 插件服务端入口
//
// 职责：
//   1. 在 OpenCode server 进程内启动本机 Web 宿主（复用 lib/local-host.js：
//      /remote/* 投屏/设备/桥 路由 + /remote/command/* 命令中心路由 + 静态面板）
//   2. 注册 agent 工具：rokid_remote（设备控制/投屏/桥）与 rokid_remote_command（命令注册表）
//   3. 注册 RPC：rokid-remote.status（Desktop GUI 面板用它拿到宿主 URL 并内嵌）
//
// 注意：本文件不使用 bare import（@opencode/plugin），直接导出 { id, setup }，
// 与 Plugin.define 的返回结构一致，避免依赖插件目录 node_modules。

import { ensureHost } from './host.mjs'
import { createRokidTools } from './tools.mjs'
import { RPC_ID, RokidRpc } from './rpc.mjs'

export const id = 'rokid-remote'

// 跨宿主 MRC 抢占式租约的 owner 归属：OpenCode 面板与 DSH 面板用 app 名区分。
// 在 ensureHost/setup 之前落环境，独立服务进程继承同一个 ROKID_REMOTE_APP。
process.env.ROKID_REMOTE_APP ||= 'OpenCode'

export default {
  id,
  async setup(ctx) {
    // 宿主按 OpenCode server 进程保活：插件热重载 / location 卸载不关宿主，
    // 避免投屏会话和面板后端随插件重载被重置；进程退出时自动回收。
    const keepAlive = process.env.ROKID_REMOTE_OPENCODE_KEEPALIVE !== '0'
    const host = await ensureHost({ keepAlive })
    let toolRegistration
    let rpcRegistration

    try {
      const tools = createRokidTools({ baseUrl: host.url })
      if (ctx.tool && typeof ctx.tool.transform === 'function') {
        toolRegistration = await ctx.tool.transform((editor) => {
          for (const tool of tools) editor.add(tool)
        })
      }
    } catch (error) {
      await host.release()
      throw error
    }

    try {
      if (ctx.rpc && typeof ctx.rpc.register === 'function') {
        rpcRegistration = await ctx.rpc.register(RokidRpc, {
          status: async () => ({
            ok: true,
            url: host.url,
            port: host.port,
            reused: Boolean(host.reused),
          }),
        })
      }
    } catch (error) {
      // 多 location 各自 setup 时同一 RPC id 可能已注册：保留已有实现即可
      if (process.env.ROKID_REMOTE_DEBUG) {
        console.error(`[opencode-rokid-remote] rpc ${RPC_ID} registration skipped:`, error)
      }
    }

    return () => {
      const jobs = []
      if (toolRegistration && typeof toolRegistration.dispose === 'function') {
        jobs.push(Promise.resolve().then(() => toolRegistration.dispose()))
      }
      if (rpcRegistration && typeof rpcRegistration.dispose === 'function') {
        jobs.push(Promise.resolve().then(() => rpcRegistration.dispose()))
      }
      jobs.push(Promise.resolve(host.release()))
      Promise.allSettled(jobs).catch(() => {})
    }
  },
}
