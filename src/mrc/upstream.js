// Rokid Remote —— MRC WebRTC 上游（宿主作为设备眼中唯一的 viewer）
//
// 契约来自 docs/mrc-multiwindow-fanout-design.md §4.1 与 /tmp/mrc-sfu 的 spike：
//   - werift 纯 JS WebRTC，H.264-only（offer 里混入 VP8/VP9 时 MRC 会回 m=video 0）；
//   - 非 trickle：等 iceGatheringState=complete 后把完整 SDP POST 给 /offer；
//   - viewerLease 必须是空串（null 会被序列化 "null" → 409 viewer-superseded）；
//   - reason 用 page-load / manual 才允许 takeover；
//   - expectedMediaGeneration 取最近一次 /status.mediaGeneration（首次 0）；
//   - 收 answer 后 onTrack 订阅 RTP，交给 H264RtpAssembler 还原 Annex-B AU。
//
// 事件：
//   'config' {codec}            — 拿到首个 SPS 时发一次（codec 串用于 WebCodecs）
//   'frame'  {unit,key,ts}      — 每个 access unit（Annex-B，关键帧带 SPS/PPS）
//   'state'  'connecting'|'connected'|'failed'|'closed'
//   'closed' reason             — 上游结束（失败/空闲/主动 stop），由 hub 决定是否重建
//   'error'  Error

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { H264RtpAssembler } from './rtp-h264.js'

const STATUS_TIMEOUT = 1500
const OFFER_TIMEOUT = 8000
const GATHER_TIMEOUT = 3000
const RTP_IDLE_TIMEOUT = 3000
const WATCHDOG_INTERVAL = 1000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 从 /status 里取 mediaGeneration（设备重启/换策略后会变，用于防止陈旧 offer） */
export function mediaGenerationOf(status) {
  const value = status && status.mediaGeneration
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

/** /offer 请求体：viewerLease 必须是空串（见文件头契约） */
export function buildOfferRequest({ sdp, viewerId, expectedMediaGeneration = 0, attemptId = 1, reason = 'manual' }) {
  return {
    sdp,
    viewerId,
    viewerLease: '',
    attemptId,
    reason,
    expectedMediaGeneration,
  }
}

export class MrcUpstream extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.base  设备 MRC 根地址，如 http://192.168.3.102:18080
   * @param {string} [options.viewerId]
   * @param {string} [options.reason]  'manual' | 'page-load'
   * @param {(msg:string)=>void} [options.log]
   * @param {typeof fetch} [options.request] 便于测试注入
   * @param {number} [options.gatherTimeoutMs]
   * @param {number} [options.offerTimeoutMs]
   * @param {number} [options.idleTimeoutMs]
   */
  constructor({
    base,
    viewerId = randomUUID(),
    reason = 'manual',
    log = () => {},
    request = fetch,
    gatherTimeoutMs = GATHER_TIMEOUT,
    offerTimeoutMs = OFFER_TIMEOUT,
    idleTimeoutMs = RTP_IDLE_TIMEOUT,
  }) {
    super()
    this.base = String(base || '').replace(/\/+$/, '')
    this.viewerId = viewerId
    this.reason = reason
    this.log = log
    this.request = request
    this.gatherTimeoutMs = gatherTimeoutMs
    this.offerTimeoutMs = offerTimeoutMs
    this.idleTimeoutMs = idleTimeoutMs

    this.assembler = new H264RtpAssembler()
    this.pc = null
    this.state = 'idle'
    this.stopped = false
    this.attempt = 0
    this.startedAt = 0
    this.lastRtpAt = 0
    this.rtpPackets = 0
    this.rtpBytes = 0
    this.frameCount = 0
    this.watchdog = null
    this.codec = null
    this.receiver = null
    this.remoteSsrc = 0
  }

  get connected() {
    return this.state === 'connected'
  }

  /** 建立上游（幂等：连接已存在时直接返回） */
  async start() {
    if (this.pc) return
    if (!this.base) throw new Error('mrc: missing device base url')
    this.stopped = false
    this._setState('connecting')
    this.startedAt = Date.now()
    this.lastRtpAt = this.startedAt

    let werift
    try {
      werift = await import('werift')
    } catch (error) {
      this._fail(new Error('mrc: werift 依赖缺失（' + (error instanceof Error ? error.message : String(error)) + '）'))
      return
    }
    if (this._abortIfStopped()) return
    const { RTCPeerConnection, useH264 } = werift

    const status = await this._getStatus()
    if (this._abortIfStopped()) return
    const expectedMediaGeneration = mediaGenerationOf(status)
    this.log('[mrc] upstream start ' + this.base + ' generation=' + expectedMediaGeneration)

    const pc = new RTCPeerConnection({ iceServers: [], codecs: { video: [useH264()] } })
    this.pc = pc
    if (this._abortIfStopped()) return
    pc.addTransceiver('video', { direction: 'recvonly' })

    pc.onTrack.subscribe((track) => {
      this.log('[mrc] track ' + (track.codec?.mimeType || track.kind || ''))
      this.receiver = track.receiver || pc.getReceivers()[0] || null
      if (track.ssrc) this.remoteSsrc = track.ssrc
      track.onReceiveRtp.subscribe((packet) => this._onRtp(packet))
    })
    pc.connectionStateChange.subscribe((state) => {
      if (state === 'connected') this._setState('connected')
      else if (state === 'disconnected' || state === 'failed') {
        this._setState('failed')
        this.emit('closed', 'connection-' + state)
      }
    })

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const gatherStart = Date.now()
    while (pc.iceGatheringState !== 'complete' && Date.now() - gatherStart < this.gatherTimeoutMs) {
      await sleep(50)
      if (this._abortIfStopped()) return
    }
    if (this._abortIfStopped()) return

    const attemptId = (this.attempt += 1)
    const response = await this.request(this.base + '/offer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(
        buildOfferRequest({
          sdp: pc.localDescription.sdp,
          viewerId: this.viewerId,
          expectedMediaGeneration,
          attemptId,
          reason: this.reason,
        }),
      ),
      signal: AbortSignal.timeout(this.offerTimeoutMs),
    })
    if (this._abortIfStopped()) return
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || !payload.sdp) {
      throw new Error('mrc: /offer ' + response.status + (payload.errorCode ? ' (' + payload.errorCode + ')' : ''))
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp })
    if (this._abortIfStopped()) return

    this.watchdog = setInterval(() => {
      if (this.stopped) return
      if (this.state === 'connected' && Date.now() - this.lastRtpAt > this.idleTimeoutMs) {
        this.log('[mrc] rtp idle ' + (Date.now() - this.lastRtpAt) + 'ms, closing upstream')
        this.emit('closed', 'rtp-idle')
        this.stop()
      }
    }, WATCHDOG_INTERVAL)
    if (typeof this.watchdog.unref === 'function') this.watchdog.unref()
  }

  async stop() {
    this.stopped = true
    if (this.watchdog) clearInterval(this.watchdog)
    this.watchdog = null
    const pc = this.pc
    this.pc = null
    this._setState('closed')
    if (pc) {
      try {
        await pc.close()
      } catch {
        /* 关到一半就断了 */
      }
    }
  }

  /**
   * start() 的每个 await 之后调用：若期间已被 stop()（bundle 重载 / 窗口隐藏释放 /
   * 面板切源），立即关掉半成品 PC 并返回 true，避免留下僵尸 viewer 继续和新上游抢设备。
   * @returns {boolean} 是否已经中止
   */
  _abortIfStopped() {
    if (!this.stopped) return false
    const pc = this.pc
    this.pc = null
    if (pc) {
      try {
        pc.close()
      } catch {
        /* 已经关了 */
      }
    }
    this._setState('closed')
    return true
  }

  stats() {
    return {
      state: this.state,
      rtp: this.rtpPackets,
      bytes: this.rtpBytes,
      frames: this.frameCount,
      codec: this.codec,
      uptimeMs: this.startedAt ? Date.now() - this.startedAt : 0,
    }
  }

  /**
   * 请求设备侧编码器立即下发 IDR（RTCP PLI）。
   * 面板窗口中途接入时必须从新的关键帧开始解码，否则会用陈旧 IDR 解码后续 P 帧导致花屏。
   * @returns {Promise<boolean>} 是否发出 PLI
   */
  async requestKeyframe() {
    if (this.stopped) return false
    const receiver = this.receiver || (this.pc && this.pc.getReceivers ? this.pc.getReceivers()[0] : null)
    if (!receiver || !this.remoteSsrc) return false
    try {
      await receiver.sendRtcpPLI(this.remoteSsrc)
      return true
    } catch {
      return false
    }
  }

  async _getStatus() {
    const response = await this.request(this.base + '/status', {
      signal: AbortSignal.timeout(STATUS_TIMEOUT),
    })
    if (!response.ok) throw new Error('mrc: /status HTTP ' + response.status)
    return response.json().catch(() => ({}))
  }

  _onRtp(packet) {
    if (this.stopped || !packet || !packet.payload) return
    this.rtpPackets += 1
    this.rtpBytes += packet.payload.length
    this.lastRtpAt = Date.now()
    const header = packet.header || {}
    const aus = this.assembler.push(packet.payload, {
      timestamp: header.timestamp || 0,
      marker: Boolean(header.marker),
    })
    if (!this.codec && this.assembler.codec) {
      this.codec = this.assembler.codec
      this.emit('config', { codec: this.codec })
    }
    for (const au of aus) {
      this.frameCount += 1
      this.emit('frame', au)
    }
  }

  _setState(state) {
    if (this.state === state) return
    this.state = state
    this.emit('state', state)
  }

  _fail(error) {
    this._setState('failed')
    this.emit('error', error)
    this.emit('closed', 'error')
  }
}

/** 便捷入口：按设备 IP 建上游并订阅事件 */
export function createMrcUpstream(base, options = {}) {
  return new MrcUpstream({ base, ...options })
}
