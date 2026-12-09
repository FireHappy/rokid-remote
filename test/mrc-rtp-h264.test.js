// Rokid Remote —— MRC 上游 RTP 解包单元测试
//
// 覆盖：
//   depacketizer：single NAL / FU-A 跨包重组（丢片、孤立续片）/ STAP-A
//   assembler：按 RTP 时间戳与 marker 切 AU、关键帧补 SPS/PPS、codec 串推导
//   /offer 契约：viewerLease 必须空串、mediaGeneration 解析

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { H264RtpAssembler, H264RtpDepacketizer } from '../src/mrc/rtp-h264.js'
import { buildOfferRequest, mediaGenerationOf } from '../src/mrc/upstream.js'

const START = Buffer.from([0x00, 0x00, 0x00, 0x01])

function nal(type, payload) {
  return Buffer.from([type, ...payload])
}

const SPS = nal(0x67, [0x42, 0x00, 0x0f, 0xe5, 0x96]) // profile/constraint/level
const PPS = nal(0x68, [0xce, 0x3c, 0x80])
const IDR = nal(0x65, [0x88, 0x84, 0x00, 0x21])
const SLICE = nal(0x41, [0x9a, 0x18, 0x1c, 0x00])

/** 单 NAL 包：RTP 载荷 = 原始 NAL */
const single = (payload) => payload

test('单 NAL 包原样还原（带 4 字节 start code）', () => {
  const depack = new H264RtpDepacketizer()
  const nals = depack.push(single(SLICE))
  assert.equal(nals.length, 1)
  assert.deepEqual(nals[0], Buffer.concat([START, SLICE]))
})

test('FU-A 跨包重组为完整 NAL', () => {
  const depack = new H264RtpDepacketizer()
  const body = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06])
  // 分三片：start / middle / end
  assert.deepEqual(depack.push(Buffer.from([0x7c, 0x85, ...body.subarray(0, 2)])), [])
  assert.deepEqual(depack.push(Buffer.from([0x7c, 0x05, ...body.subarray(2, 4)])), [])
  const out = depack.push(Buffer.from([0x7c, 0x45, ...body.subarray(4)]))
  assert.equal(out.length, 1)
  // 重组后的 NAL 头 = 指示字节高 3 位 (NRI) | FU type（此处 5=IDR）
  assert.deepEqual(out[0], Buffer.concat([START, Buffer.from([0x65]), body]))
})

test('FU-A 没有起始分片时丢弃续片', () => {
  const depack = new H264RtpDepacketizer()
  assert.deepEqual(depack.push(Buffer.from([0x7c, 0x05, 0xaa])), [])
})

test('FU-A 新起始分片丢弃未完成的旧组', () => {
  const depack = new H264RtpDepacketizer()
  depack.push(Buffer.from([0x7c, 0x85, 0x01]))
  depack.push(Buffer.from([0x7c, 0x85, 0x02])) // 新起始
  const out = depack.push(Buffer.from([0x7c, 0x45, 0x03]))
  assert.equal(out.length, 1)
  assert.deepEqual(out[0], Buffer.concat([START, Buffer.from([0x65]), Buffer.from([0x02, 0x03])]))
})

test('STAP-A 拆出多个 NAL', () => {
  const depack = new H264RtpDepacketizer()
  const payload = Buffer.concat([
    Buffer.from([0x78]), // type 24, NRI 3
    Buffer.from([0x00, SPS.length]), SPS,
    Buffer.from([0x00, PPS.length]), PPS,
  ])
  const nals = depack.push(payload)
  assert.equal(nals.length, 2)
  assert.deepEqual(nals[0], Buffer.concat([START, SPS]))
  assert.deepEqual(nals[1], Buffer.concat([START, PPS]))
})

test('assembler：同一时间戳多包 + marker 合成一个 AU 并标关键帧', () => {
  const asm = new H264RtpAssembler()
  assert.deepEqual(asm.push(single(SPS), { timestamp: 100 }), [])
  assert.deepEqual(asm.push(single(PPS), { timestamp: 100 }), [])
  assert.deepEqual(asm.push(single(IDR), { timestamp: 100 }), [])
  const aus = asm.push(single(SLICE), { timestamp: 100, marker: true })
  assert.equal(aus.length, 1)
  assert.equal(aus[0].key, true)
  assert.equal(aus[0].ts, 100)
  // AU 里 SPS/PPS 在前，且只有一个 SPS
  const unit = aus[0].unit
  assert.equal(unit.indexOf(Buffer.concat([START, SPS])), 0)
})

test('assembler：时间戳变化时收口上一 AU', () => {
  const asm = new H264RtpAssembler()
  asm.push(single(IDR), { timestamp: 1 })
  assert.deepEqual(asm.push(single(IDR), { timestamp: 2 }), [
    { unit: Buffer.concat([START, IDR]), key: true, ts: 1 },
  ])
  assert.equal(asm.push(single(IDR), { timestamp: 2, marker: true }).length, 1)
})

test('assembler：关键帧未自带 SPS 时前置缓存的 SPS+PPS', () => {
  const asm = new H264RtpAssembler()
  asm.push(single(SPS), { timestamp: 1, marker: true })
  asm.push(single(PPS), { timestamp: 2, marker: true })
  const aus = asm.push(single(IDR), { timestamp: 3, marker: true })
  assert.equal(aus.length, 1)
  assert.equal(aus[0].key, true)
  assert.deepEqual(
    aus[0].unit,
    Buffer.concat([START, SPS, START, PPS, START, IDR]),
  )
})

test('assembler：非关键帧不补参数集，codec 由 SPS 推导', () => {
  const asm = new H264RtpAssembler()
  asm.push(single(SPS), { timestamp: 1, marker: true })
  assert.equal(asm.codec, 'avc1.42000F')
  const aus = asm.push(single(SLICE), { timestamp: 2, marker: true })
  assert.equal(aus[0].key, false)
  assert.deepEqual(aus[0].unit, Buffer.concat([START, SLICE]))
})

test('/offer 契约：viewerLease 是空串且带 expectedMediaGeneration', () => {
  const body = buildOfferRequest({ sdp: 'v=0', viewerId: 'v1', expectedMediaGeneration: 7, attemptId: 3 })
  assert.deepEqual(body, {
    sdp: 'v=0',
    viewerId: 'v1',
    viewerLease: '',
    attemptId: 3,
    reason: 'manual',
    expectedMediaGeneration: 7,
  })
  assert.equal(JSON.stringify({ viewerLease: body.viewerLease }).includes('null'), false)
})

test('mediaGenerationOf 容错', () => {
  assert.equal(mediaGenerationOf({ mediaGeneration: 12 }), 12)
  assert.equal(mediaGenerationOf({ mediaGeneration: '5' }), 5)
  assert.equal(mediaGenerationOf({}), 0)
  assert.equal(mediaGenerationOf(null), 0)
})
