// Rokid Remote —— scrcpy 控制通道消息编码
//
// 协议来源：scrcpy 3.x control messages（大端）。
//   INJECT_TOUCH_EVENT(2) 结构：
//     u8 event · u8 action · u64 pointerId · i32 x · i32 y ·
//     u16 screenW · u16 screenH · u16 pressure · u32 actionButton · u32 buttons
//   x/y 是视频帧坐标系，screenW/H 传帧尺寸，由 server 端换算到设备坐标。
//
// 只编码需要的那几种：触摸（down/move/up）。滚轮/按键等留给后续，不做猜测实现。

export const MSG_INJECT_TOUCH = 2
export const MSG_INJECT_SCROLL = 3
export const MSG_SET_SCREEN_POWER = 10

export const ACTION_DOWN = 0
export const ACTION_UP = 1
export const ACTION_MOVE = 2

const POINTER_ID_CANCEL = -1n

/** scrcpy 的 pointerId 用 u64；-1 表示鼠标/非触摸设备，补码写入 */
function writePointerId(buf, pointerId) {
  const value = BigInt(pointerId)
  buf.writeBigUInt64BE(BigInt.asUintN(64, value), 2)
}

/**
 * 编码一次触摸事件。
 * @param {{action:number, x:number, y:number, width:number, height:number, pointerId?:number}} ev
 * @returns {Buffer} 32 字节
 */
export function encodeTouch(ev) {
  const { action, x, y, width, height, pointerId = -1 } = ev
  const buf = Buffer.alloc(32)
  buf.writeUInt8(MSG_INJECT_TOUCH, 0)
  buf.writeUInt8(action & 0xff, 1)
  writePointerId(buf, pointerId)
  buf.writeInt32BE(Math.trunc(x), 10)
  buf.writeInt32BE(Math.trunc(y), 14)
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.trunc(width))), 18)
  buf.writeUInt16BE(Math.max(0, Math.min(0xffff, Math.trunc(height))), 20)

  // pressure / actionButton / buttons：抬手时全部归零，其余保持按下态
  const pressed = action === ACTION_UP ? 0 : 1
  buf.writeUInt16BE(pressed ? 0xffff : 0, 22)
  buf.writeUInt32BE(action === ACTION_DOWN ? 1 : 0, 24)
  buf.writeUInt32BE(pressed, 28)
  return buf
}

/** 屏幕电源（true=亮屏） */
export function encodeScreenPower(on) {
  return Buffer.from([MSG_SET_SCREEN_POWER, on ? 1 : 0])
}

/**
 * 把归一化坐标（0..1）换算成帧坐标，越界钳制。
 * 与 device.js 的 toPixels 同义，但这里不抛错——控制通道宁可点边缘也不能崩。
 */
export function toFramePoint(point, width, height) {
  const clamp = (v, max) => Math.max(0, Math.min(max - 1, Math.round(v)))
  const nx = Number(point && point.x) || 0
  const ny = Number(point && point.y) || 0
  return { x: clamp(nx * width, width), y: clamp(ny * height, height) }
}

export { POINTER_ID_CANCEL }
