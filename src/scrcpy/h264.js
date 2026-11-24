// Rokid Remote —— H264 Annex-B 解析
//
// scrcpy 以 send_frame_meta=false 推裸 H264（Annex-B，start code 00 00 01 分隔），
// 而 WebCodecs 的 VideoDecoder 按 access unit 喂 EncodedVideoChunk，所以这里拆两层：
//   1) AnnexBSplitter：字节流 → NAL（跨 chunk 的半截 NAL 留在缓冲里）
//   2) H264AccessUnitParser：NAL → access unit（H264 里一个 AU = 一组 VCL + 其头）
//
// AU 边界策略（够 scrcpy 用）：遇到新的 VCL NAL、或 AUD/SPS/PPS 时收口上一个 AU。
// 只含 SPS/PPS 而没有 VCL 的"AU"不发出，继续挂在下个 AU 前面——否则解码器会拿到空 chunk。

const NAL_VCL = new Set([1, 5]) // 非 IDR slice / IDR slice
const NAL_SPS = 7
const NAL_PPS = 8
const NAL_AUD = 9
const NAL_IDR = 5

/** 在 buf 里找 00 00 01 起始码，返回首个字节下标；找不到返回 -1 */
export function findStartCode(buf, from = 0) {
  for (let i = from; i + 2 < buf.length; i += 1) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) return i
  }
  return -1
}

/** NAL 载荷起始下标（跳过 start code）；不是合法 NAL 返回 -1 */
export function nalPayloadOffset(nal) {
  const at = findStartCode(nal, 0)
  return at < 0 ? -1 : at + 3
}

/** NAL 类型（H264 头低 5 位）；非法返回 -1 */
export function nalType(nal) {
  const off = nalPayloadOffset(nal)
  return off < 0 ? -1 : nal[off] & 0x1f
}

/**
 * 从 SPS NAL 推出 WebCodecs 的 codec 串（avc1.PPCCLL）。
 * 只取 profile_idc / constraint_flags / level_idc 三个字节，不做完整 SPS 解析。
 */
export function codecStringFromSps(nal) {
  const off = nalPayloadOffset(nal)
  if (off < 0 || (nal[off] & 0x1f) !== NAL_SPS || off + 3 >= nal.length) return null
  const hex = (v) => v.toString(16).toUpperCase().padStart(2, '0')
  return 'avc1.' + hex(nal[off + 1]) + hex(nal[off + 2]) + hex(nal[off + 3])
}

/** 靶标缓冲上限：异常流（没有 start code）时不无限增长 */
const MAX_PENDING = 8 * 1024 * 1024

export class AnnexBSplitter {
  constructor() {
    this.buf = Buffer.alloc(0)
  }

  /** 喂入字节流，返回已完整的 NAL（含 start code；最后一个可能不完整，留在缓冲里） */
  push(chunk) {
    if (!chunk || !chunk.length) return []
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk

    const starts = []
    let at = findStartCode(this.buf, 0)
    while (at !== -1) {
      starts.push(at)
      at = findStartCode(this.buf, at + 3)
    }
    if (starts.length < 2) {
      if (this.buf.length > MAX_PENDING) this.buf = Buffer.alloc(0)
      return []
    }

    const nals = []
    for (let i = 0; i + 1 < starts.length; i += 1) {
      nals.push(this.buf.subarray(starts[i], starts[i + 1]))
    }
    this.buf = this.buf.subarray(starts[starts.length - 1])
    return nals
  }

  /** 流结束时冲掉尾部残留 NAL */
  flush() {
    const rest = this.buf
    this.buf = Buffer.alloc(0)
    return rest.length > 4 ? [rest] : []
  }
}

export class H264AccessUnitParser {
  constructor() {
    this.splitter = new AnnexBSplitter()
    this.parts = []
    this.hasVcl = false
    this.sps = null
    this.pps = null
  }

  /**
   * 喂入字节流。
   * @returns {{units: Buffer[], keyFlags: boolean[], sps: Buffer|null, pps: Buffer|null}}
   *   units 为可直接喂 WebCodecs 的 Annex-B access unit；keyFlags 标记是否 IDR。
   */
  push(chunk) {
    const units = []
    const keyFlags = []
    for (const nal of this.splitter.push(chunk)) {
      const done = this._accept(nal)
      for (const unit of done) {
        units.push(unit.unit)
        keyFlags.push(unit.key)
      }
    }
    return { units, keyFlags, sps: this.sps, pps: this.pps }
  }

  _accept(nal) {
    const type = nalType(nal)
    if (type === NAL_SPS) this.sps = Buffer.from(nal)
    else if (type === NAL_PPS) this.pps = Buffer.from(nal)

    const isVcl = NAL_VCL.has(type)
    const isBoundary = isVcl || type === NAL_AUD || type === NAL_SPS || type === NAL_PPS
    const out = []

    // 上一个 AU 已经有帧数据，遇到边界就收口
    if (this.hasVcl && isBoundary) {
      const unit = this._flush()
      if (unit) out.push(unit)
    }

    this.parts.push(nal)
    if (isVcl) this.hasVcl = true
    return out
  }

  _flush() {
    if (!this.hasVcl || !this.parts.length) return null
    const unit = Buffer.concat(this.parts)
    const key = this.parts.some((nal) => nalType(nal) === NAL_IDR)
    this.parts = []
    this.hasVcl = false
    return { unit, key }
  }

  /** 流结束：把尾部落成最后一个 AU */
  flush() {
    const units = []
    const keyFlags = []
    for (const nal of this.splitter.flush()) {
      const done = this._accept(nal)
      for (const unit of done) {
        units.push(unit.unit)
        keyFlags.push(unit.key)
      }
    }
    const last = this._flush()
    if (last) {
      units.push(last.unit)
      keyFlags.push(last.key)
    }
    return { units, keyFlags, sps: this.sps, pps: this.pps }
  }
}
