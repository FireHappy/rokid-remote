// 高频控制指令「只送最新」队列。
//
// 背景：bridge 的 requestOnClient 为了回包对齐是串行的；指针类事件按 60Hz 发、
// 单条往返 ~24ms，串行服务速率只有 ~41/s，队列会越积越长（拖得越久越卡、松手还漂）。
// 对「绝对坐标/状态」类指令，中间值没有意义，只保留最新一条即可。
export function createLatestSender(send) {
  let latest = null
  let hasLatest = false
  let busy = false

  const pump = async () => {
    busy = true
    try {
      while (hasLatest) {
        const value = latest
        latest = null
        hasLatest = false
        try {
          await send(value)
        } catch {
          /* 单条失败不阻塞后续；调用方负责记录 */
        }
      }
    } finally {
      busy = false
    }
  }

  return {
    /** 送一条最新值；正在送时只覆盖 pending，不再额外排队 */
    push(value) {
      latest = value
      hasLatest = true
      if (!busy) void pump()
    },
    get idle() {
      return !busy && !hasLatest
    },
  }
}
