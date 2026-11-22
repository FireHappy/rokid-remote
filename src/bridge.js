// Orbit UXR —— UXR 测试桥（SDK 侧测试模式的本地通道）
//
// 目标链路：插件 → 本机 loopback → adb forward → 目标 app 的 Test Bridge → UXR SDK 测试模式
//   test_mode.enable / disable / reset
//   viewer.set_pose / reset
//   input.move_delta / press / release
//   sdk.state
//
// 桥尚未接入时，所有调用返回 { ok:false, code:'bridge-not-configured' }，
// 由服务端路由原样透传，前端据此显示「待接入」，不阻塞面板其它功能。

const DEFAULT_PORT = 47654

export function bridgeBaseUrl() {
  const port = process.env.ORBIT_BRIDGE_PORT || DEFAULT_PORT
  const host = process.env.ORBIT_BRIDGE_HOST || '127.0.0.1'
  return `http://${host}:${port}`
}

/** 判断是否配置了测试桥（仅环境变量显式开启时） */
export function bridgeConfigured() {
  return Boolean(process.env.ORBIT_BRIDGE_PORT)
}

/**
 * 调用测试桥工具。
 * @param {string} tool 工具名，如 test_mode.enable
 * @param {object} args 参数
 * @param {number} timeoutMs 超时
 */
export async function callBridge(tool, args = {}, timeoutMs = 5000) {
  if (!bridgeConfigured()) {
    return {
      ok: false,
      code: 'bridge-not-configured',
      message: 'UXR Test Bridge 未接入：设置 ORBIT_BRIDGE_PORT（adb forward 本地端口）后可用',
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${bridgeBaseUrl()}/orbit/tool`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool, args }),
      signal: controller.signal,
    })
    const text = await res.text()
    let payload = null
    try {
      payload = text ? JSON.parse(text) : null
    } catch {
      payload = { raw: text }
    }
    return { ok: res.ok, status: res.status, ...(payload || {}) }
  } catch (error) {
    return {
      ok: false,
      code: 'bridge-unreachable',
      message: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
  }
}
