// Rokid Remote —— MRC 上游 H.264 RTP 解包 → Annex-B access unit
//
// MRC 设备端（MrcViewerHttpServer）通过 WebRTC 推 H.264（RFC 6184），宿主要把
// RTP 还原成可直接喂 WebCodecs 的 Annex-B access unit，才能复用面板现有解码管线。
//
// 三层：
//   1) H264RtpDepacketizer：单个 RTP 载荷 → 完整 NAL（FU-A 跨包重组、STAP-A 拆分、
//      single NAL 直通）；输出一律带 4 字节 start code，与 scrcpy 的 Annex-B 对齐。
//   2) H264RtpAssembler：按 RTP 时间戳分组 → 一个 access unit（AU）；
//      marker 位是「本 AU 最后一包」的权威信号，时间戳变化作为兜底。
//   3) 参数集：缓存 SPS(7)/PPS(8)；关键帧（含 NAL type 5）若未自带 SPS，前置缓存
//      的 SPS+PPS——与 src/scrcpy/hub.js 的 needsParams 语义一致，保证丢参后能自愈。

import { codecStringFromSps, nalType } from '../scrcpy/h264.js'

const STAP_A = 24
const FU_A = 28
const NAL_SPS = 7
const NAL_PPS = 8
const NAL_IDR = 5

const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01])

function stapANals(payload) {
  const out = []
  let offset = 1 // 跳过 STAP-A 头
  while (offset + 2 <= payload.length) {
    const size = payload.readUInt16BE(offset)
    offset += 2
    if (size <= 0 || offset + size > payload.length) break
    out.push(Buffer.concat([START_CODE, payload.subarray(offset, offset + size)]))
    offset += size
  }
  return out
}

export class H264RtpDepacketizer {
  constructor() {
    /** 正在重组的 FU-A：{ header, chunks } */
    this.fu = null
  }

  /**
   * 喂入一个 RTP 载荷。
   * @param {Buffer} payload
   * @returns {Buffer[]} 已完整的 NAL（带 start code；FU-A 未收齐时返回空数组）
   */
  push(payload) {
    if (!payload || payload.length < 1) return []
    const type = payload[0] & 0x1f
    if (type === STAP_A) return stapANals(payload)
    if (type === FU_A) return this._fuA(payload)
    if (type >= 1 && type <= 23) return [Buffer.concat([START_CODE, payload])]
    // 其它（STAP-B/MTAP/FU-B 等）MRC 不用，直接丢弃
    return []
  }

  _fuA(payload) {
    if (payload.length < 2) return []
    const indicator = payload[0]
    const fu = payload[1]
    const start = (fu & 0x80) !== 0
    const end = (fu & 0x40) !== 0
    const type = fu & 0x1f
    const body = payload.subarray(2)

    if (start) {
      // 新的分片组：丢弃未完成的旧组（前一组丢包时不再等它）
      this.fu = { header: (indicator & 0xe0) | type, chunks: [body] }
    } else if (this.fu) {
      this.fu.chunks.push(body)
    } else {
      return [] // 没收到起始分片，无法重组
    }

    if (!end || !this.fu) return []
    const nal = Buffer.concat([START_CODE, Buffer.from([this.fu.header]), ...this.fu.chunks])
    this.fu = null
    return [nal]
  }
}

export class H264RtpAssembler {
  constructor() {
    this.depacketizer = new H264RtpDepacketizer()
    /** 当前 AU 的 RTP 时间戳；null = 还没有未收口的数据 */
    this.timestamp = null
    this.nals = []
    this.sps = null
    this.pps = null
  }

  /** 最近缓存的 SPS 推导出的 WebCodecs codec 串；没有 SPS 时返回 null */
  get codec() {
    return this.sps ? codecStringFromSps(this.sps) : null
  }

  /**
   * 喂入一个 RTP 包。
   * @param {Buffer} payload RTP 载荷（不含 RTP 头）
   * @param {{timestamp:number, marker?:boolean}} meta
   * @returns {{unit:Buffer, key:boolean, ts:number}[]} 已收口的 AU（可能一次收口多个）
   */
  push(payload, { timestamp = 0, marker = false } = {}) {
    const out = []
    const ts = timestamp >>> 0
    for (const nal of this.depacketizer.push(payload)) {
      const type = nalType(nal)
      if (type === NAL_SPS) this.sps = Buffer.from(nal)
      else if (type === NAL_PPS) this.pps = Buffer.from(nal)

      if (this.timestamp !== null && ts !== this.timestamp) this._flush(out)
      if (this.timestamp === null) this.timestamp = ts
      this.nals.push(nal)
    }
    if (marker) this._flush(out)
    return out
  }

  _flush(out) {
    if (!this.nals.length) return
    const parts = this.nals
    const ts = this.timestamp === null ? 0 : this.timestamp
    this.nals = []
    this.timestamp = null
    const key = parts.some((nal) => nalType(nal) === NAL_IDR)
    if (key && this.sps && this.pps && !parts.some((nal) => nalType(nal) === NAL_SPS)) {
      parts.unshift(this.sps, this.pps)
    }
    out.push({ unit: Buffer.concat(parts), key, ts })
  }
}
