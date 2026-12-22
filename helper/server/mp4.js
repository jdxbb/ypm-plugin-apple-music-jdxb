/**
 * 最小 fMP4 解析器(流式方案 P1)。
 *
 * 结构标准对齐 ISO/IEC 14496-12 + amdl(mp4ff itouakirai fork)参考实现,
 * 全部结论均用 Apple 真实流数据核实:
 *
 * - init 段:ftyp + moov;stsd 里是 **enca**(加密音频入口):
 *   28B 基头 + alac box(24B cookie)+ sinf(frma 真实编码 / schm "cbcs" / schi{tenc})
 * - 片段 moof:traf 内 tfhd(flags 0x020018:default-base-is-moof +
 *   default-sample-duration=4096 + default-sample-size)、tfdt、
 *   trun(flags 0x201:data-offset + 逐样本 size;ALAC 样本变长)、
 *   senc(flags=2:逐样本子样本区间 [count, {clear, protected}...],
 *   IV 对 temari 解密路径无关——状态机自处理)
 * - tenc:default_crypt_byte_block=1、default_skip_byte_block=0
 *   → 每个 protected 子样本全量加密,16 字节对齐,尾部对齐外直通
 */
'use strict'

// ---------------------------------------------------------------------------
// Box 遍历
// ---------------------------------------------------------------------------

function walkBoxes(buf, cb) {
  let off = 0
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off)
    let header = 8
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(off + 8))
      header = 16
    } else if (size === 0) {
      size = buf.length - off
    }
    if (size < header || off + size > buf.length) break
    const type = buf.toString('ascii', off + 4, off + 8)
    cb(type, buf.subarray(off + header, off + size), size, header)
    off += size
  }
}

function findBox(buf, type) {
  let found = null
  walkBoxes(buf, (t, payload, size) => {
    if (t === type && !found) found = { size, payload }
  })
  return found
}

// ---------------------------------------------------------------------------
// init 段解析
// ---------------------------------------------------------------------------

function parseSinf(sinfPayload) {
  const result = { frma: '', schemeType: '', tenc: null }
  walkBoxes(sinfPayload, (type, payload) => {
    if (type === 'frma') result.frma = payload.toString('ascii')
    else if (type === 'schm') result.schemeType = payload.toString('ascii', 4, 8)
    else if (type === 'schi') {
      const tenc = findBox(payload, 'tenc')
      if (tenc) result.tenc = parseTenc(tenc.payload)
    }
  })
  return result
}

function parseTenc(p) {
  // version(1)+flags(3) | reserved(1) | [version0: reserved(1) | version1+: crypt(4b)+skip(4b)]
  // default_IsProtected(1) | default_Per_Sample_IV_Size(1) | default_KID(16)
  // [IsProtected&&IVSize==0: constant_IV_size(1) + constant_IV]
  const version = p.readUInt8(0)
  let off = 4
  off += 1 // reserved
  let cryptByteBlock = 0
  let skipByteBlock = 0
  if (version === 0) {
    off += 1 // 额外 reserved
  } else {
    const infoByte = p.readUInt8(off)
    cryptByteBlock = infoByte >> 4
    skipByteBlock = infoByte & 0x0f
    off += 1
  }
  const isProtected = p.readUInt8(off)
  off += 1
  const perSampleIVSize = p.readUInt8(off)
  off += 1
  const defaultKID = Buffer.from(p.subarray(off, off + 16))
  off += 16
  let constantIV = null
  if (isProtected === 1 && perSampleIVSize === 0) {
    const ivSize = p.readUInt8(off)
    off += 1
    if (ivSize > 0) constantIV = Buffer.from(p.subarray(off, off + ivSize))
  }
  return {
    version,
    isProtected,
    perSampleIVSize,
    cryptByteBlock,
    skipByteBlock,
    defaultKID,
    constantIV
  }
}

/** 从 enca 入口提取 alac cookie(或 mp4a esds)——muxer 重建 stsd 用 */
function extractCodecConfig(sampleEntry) {
  // enca 基头 36B;box 从 36 开始顺序扫
  let off = 36
  const configs = {}
  while (off + 8 <= sampleEntry.length) {
    const size = sampleEntry.readUInt32BE(off)
    const type = sampleEntry.toString('ascii', off + 4, off + 8)
    if (size < 8 || off + size > sampleEntry.length) break
    if (type === 'alac' || type === 'esds') {
      configs[type] = Buffer.from(sampleEntry.subarray(off, off + size))
    }
    off += size
  }
  return configs
}

/**
 * 解析 init 段:
 * { ftyp, moov, codec('alac'|'aac'|unknown), entryType('enca'),
 *   sampleEntry(原始 enca 入口), codecConfigs({alac|esds: box}),
 *   sinf({frma, schemeType, tenc}), trex, trackId }
 */
function parseInit(initBuf) {
  const ftypBox = findBox(initBuf, 'ftyp')
  const moovBox = findBox(initBuf, 'moov')
  if (!ftypBox || !moovBox) throw new Error('MP4_BAD_INIT')

  const trak = findBox(moovBox.payload, 'trak')
  if (!trak) throw new Error('MP4_NO_TRAK')
  const mdia = findBox(trak.payload, 'mdia')
  const minf = findBox(mdia.payload, 'minf')
  const stbl = findBox(minf.payload, 'stbl')
  const stsd = findBox(stbl.payload, 'stsd')

  const entryCount = stsd.payload.readUInt32BE(4)
  if (entryCount < 1) throw new Error('MP4_NO_SAMPLE_ENTRY')
  let off = 8
  const entrySize = stsd.payload.readUInt32BE(off)
  const entryType = stsd.payload.toString('ascii', off + 4, off + 8)
  const sampleEntry = Buffer.from(stsd.payload.subarray(off, off + entrySize))

  let codec = entryType === 'alac' ? 'alac' : entryType === 'mp4a' ? 'aac' : 'unknown'
  let sinf = null
  if (entryType === 'enca') {
    // enca = 28B AudioSampleEntry 基头 + 8B 保留 = 36B,随后是 box(alac/sinf)
    let sinfBox = null
    walkBoxes(sampleEntry.subarray(36), (type, payload, size) => {
      if (type === 'sinf' && !sinfBox) sinfBox = { size, payload }
    })
    if (sinfBox) {
      sinf = parseSinf(sinfBox.payload)
      if (sinf.frma === 'alac') codec = 'alac'
      else if (sinf.frma === 'mp4a') codec = 'aac'
    }
  }

  const mvex = findBox(moovBox.payload, 'mvex')
  const trexBox = mvex ? findBox(mvex.payload, 'trex') : null
  const trex = trexBox
    ? {
        trackId: trexBox.payload.readUInt32BE(4),
        defaultSampleDescriptionIndex: trexBox.payload.readUInt32BE(8),
        defaultSampleDuration: trexBox.payload.readUInt32BE(12),
        defaultSampleSize: trexBox.payload.readUInt32BE(16),
        defaultSampleFlags: trexBox.payload.readUInt32BE(20)
      }
    : { trackId: 0, defaultSampleDuration: 0, defaultSampleSize: 0, defaultSampleFlags: 0 }

  const tkhd = findBox(trak.payload, 'tkhd')
  const trackId = tkhd ? tkhd.payload.readUInt32BE(12) : 0

  // 时间标尺(mdhd timescale;Apple ALAC 流 = 采样率 44100)
  const mdhd = findBox(mdia.payload, 'mdhd')
  let timescale = 0
  if (mdhd) {
    const version = mdhd.payload.readUInt8(0)
    timescale = mdhd.payload.readUInt32BE(version === 1 ? 20 : 12)
  }

  // enca 基头的声道数/采样率(重建 alac 入口用)
  let channels = 0
  let sampleRate = 0
  let bitsPerSample = 16
  if (entryType === 'enca' && sampleEntry.length >= 36) {
    channels = sampleEntry.readUInt16BE(24)
    bitsPerSample = sampleEntry.readUInt16BE(26)
    sampleRate = Math.round(sampleEntry.readUInt32BE(32) / 65536)
  }

  // ftyp 需要完整 box(含 8B 头),muxer 直接原样使用
  const ftypFull = Buffer.alloc(8 + ftypBox.payload.length)
  ftypFull.writeUInt32BE(ftypFull.length, 0)
  ftypFull.write('ftyp', 4, 'ascii')
  ftypBox.payload.copy(ftypFull, 8)

  return {
    ftyp: ftypFull,
    moov: Buffer.from(moovBox.payload),
    codec,
    entryType,
    sampleEntry,
    codecConfigs: extractCodecConfig(sampleEntry),
    sinf,
    trex,
    trackId,
    timescale,
    channels,
    sampleRate,
    // Apple 真实 init 的 alac 配置布局(实测 2026-12-22,与标准 ALACSpecificConfig
    // 不同):盒偏移 [12..16)=frameLength,[17]=bitDepth(16/24)。
    alacFrameLength: (() => {
      const box = extractCodecConfig(sampleEntry).alac
      return box && box.length >= 16 ? box.readUInt32BE(12) : 0
    })(),
    alacBitDepth: (() => {
      const box = extractCodecConfig(sampleEntry).alac
      return box && box.length >= 18 ? box[17] : 0
    })(),
    bitsPerSample
  }
}

// ---------------------------------------------------------------------------
// moof(traf)解析
// ---------------------------------------------------------------------------

function readTrunEntries(trunPayload) {
  const flags = trunPayload.readUInt32BE(0)
  const sampleCount = trunPayload.readUInt32BE(4)
  let off = 8
  let dataOffset = -1
  let firstSampleFlags = 0

  if (flags & 0x000001) {
    dataOffset = trunPayload.readInt32BE(off)
    off += 4
  }
  if (flags & 0x000004) {
    firstSampleFlags = trunPayload.readUInt32BE(off)
    off += 4
  }

  const hasDuration = !!(flags & 0x000100)
  const hasSize = !!(flags & 0x000200)
  const hasFlags = !!(flags & 0x000400)
  const hasCto = !!(flags & 0x000800)

  const entries = []
  for (let i = 0; i < sampleCount; i++) {
    const entry = { duration: 0, size: 0, flags: 0, cto: 0 }
    if (hasDuration) {
      entry.duration = trunPayload.readUInt32BE(off)
      off += 4
    }
    if (hasSize) {
      entry.size = trunPayload.readUInt32BE(off)
      off += 4
    }
    if (hasFlags) {
      entry.flags = trunPayload.readUInt32BE(off)
      off += 4
    }
    if (hasCto) {
      entry.cto = trunPayload.readInt32BE(off)
      off += 4
    }
    entries.push(entry)
  }
  return { flags, sampleCount, dataOffset, firstSampleFlags, entries }
}

/** 解析 senc:flags=2 时逐样本子样本区间;IV 对 temari 路径无用,保留原始供参考 */
function parseSenc(payload) {
  const flags = payload.readUInt32BE(0)
  const sampleCount = payload.readUInt32BE(4)
  const subSamples = []
  let off = 8
  for (let i = 0; i < sampleCount; i++) {
    if (flags & 0x000002) {
      const n = payload.readUInt16BE(off)
      off += 2
      const patterns = []
      for (let j = 0; j < n; j++) {
        patterns.push({
          clear: payload.readUInt16BE(off),
          protected: payload.readUInt32BE(off + 2)
        })
        off += 6
      }
      subSamples.push(patterns)
    } else {
      // 无子样本信息:IV(若 perSampleIVSize>0)+ 无模式
      off += 0 // IV 大小由外部给定,这里不读(路径用不到)
      subSamples.push([])
    }
  }
  return { flags, sampleCount, subSamples }
}

/**
 * 解析一个片段的 moof 缓冲区:
 * { trackId, baseMediaDecodeTime, defaultSampleDuration, defaultSampleSize,
 *   truns: [{sampleCount, dataOffset, entries}], senc }
 */
function parseMoof(moofBuf) {
  const moof = findBox(moofBuf, 'moof')
  const traf = findBox(moof ? moof.payload : moofBuf, 'traf')
  if (!traf) throw new Error('MP4_NO_TRAF')

  const tfhd = findBox(traf.payload, 'tfhd')
  const tfhdFlags = tfhd.payload.readUInt32BE(0)
  const trackId = tfhd.payload.readUInt32BE(4)
  let off = 8
  let baseDataOffset = 0
  if (tfhdFlags & 0x000001) {
    baseDataOffset = Number(tfhd.payload.readBigUInt64BE(off))
    off += 8
  }
  // 0x000002 = sample-description-index-present(4B;易与 base-data-offset 混淆)
  if (tfhdFlags & 0x000002) {
    off += 4
  }
  let defaultSampleDuration = 0
  if (tfhdFlags & 0x000008) {
    defaultSampleDuration = tfhd.payload.readUInt32BE(off)
    off += 4
  }
  let defaultSampleSize = 0
  if (tfhdFlags & 0x000010) {
    defaultSampleSize = tfhd.payload.readUInt32BE(off)
    off += 4
  }
  let defaultSampleFlags = 0
  if (tfhdFlags & 0x000020) {
    defaultSampleFlags = tfhd.payload.readUInt32BE(off)
    off += 4
  }

  const tfdt = findBox(traf.payload, 'tfdt')
  let baseMediaDecodeTime = 0
  if (tfdt) {
    const version = tfdt.payload.readUInt8(0)
    if (version === 1) baseMediaDecodeTime = Number(tfdt.payload.readBigUInt64BE(4))
    else baseMediaDecodeTime = tfdt.payload.readUInt32BE(4)
  }

  const truns = []
  walkBoxes(traf.payload, (type, payload) => {
    if (type === 'trun') truns.push(readTrunEntries(payload))
  })

  const sencBox = findBox(traf.payload, 'senc') || findBox(traf.payload, 'uuid')
  const senc = sencBox ? parseSenc(sencBox.payload) : null

  return {
    trackId,
    baseDataOffset,
    baseMediaDecodeTime,
    defaultSampleDuration,
    defaultSampleSize,
    defaultSampleFlags,
    truns,
    senc
  }
}

/**
 * 从 moof 计划构建样本表:
 * samples: [{ size, duration, dataOffset(相对 mdat payload 起点), subSamples }]
 */
function buildSamplePlan(moof) {
  const samples = []
  const sizes = []
  const sampleCount = moof.truns.reduce((s, t) => s + t.sampleCount, 0)
  const defaultSize = moof.defaultSampleSize
  const defaultDuration = moof.defaultSampleDuration

  let offset = 0
  for (const trun of moof.truns) {
    for (let i = 0; i < trun.sampleCount; i++) {
      const e = trun.entries[i] || {}
      const size = e.size || defaultSize || 0
      const duration = e.duration || defaultDuration || 0
      samples.push({ size, duration, offset, subSamples: [] })
      sizes.push(size)
      offset += size
    }
  }
  // 子样本模式按样本顺序挂载(senc 顺序与 trun 一致)
  if (moof.senc && moof.senc.subSamples.length === sampleCount) {
    samples.forEach((s, i) => {
      s.subSamples = moof.senc.subSamples[i] || []
    })
  }
  return { samples, totalBytes: offset }
}

function summarizeMoof(moof) {
  let samples = 0
  let duration = 0
  for (const trun of moof.truns) {
    samples += trun.sampleCount
    for (const e of trun.entries) duration += e.duration || moof.defaultSampleDuration || 0
  }
  return { samples, duration }
}

module.exports = {
  walkBoxes,
  findBox,
  parseInit,
  parseMoof,
  parseSenc,
  buildSamplePlan,
  summarizeMoof,
  box,
  fullBox,
  buildAlacSampleEntry,
  buildMp4aSampleEntry,
  buildSampleEntry,
  buildMoov,
  buildMp4Head
}

// ---------------------------------------------------------------------------
// 渐进式 MP4 muxer(P3):从 init 信息 + 全曲样本表构建可流式播放的标准 MP4
// ---------------------------------------------------------------------------

function box(type, ...payloads) {
  const body = Buffer.concat(payloads)
  const buf = Buffer.alloc(8 + body.length)
  buf.writeUInt32BE(buf.length, 0)
  buf.write(type, 4, 'ascii')
  body.copy(buf, 8)
  return buf
}

function fullBox(type, version, flags, ...payloads) {
  const body = Buffer.concat(payloads)
  const buf = Buffer.alloc(12 + body.length)
  buf.writeUInt32BE(buf.length, 0)
  buf.write(type, 4, 'ascii')
  buf.writeUInt8(version, 8)
  buf.writeUIntBE(flags, 9, 3)
  body.copy(buf, 12)
  return buf
}

function u16(v) {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(v)
  return b
}
function u32(v) {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v)
  return b
}

/** 从 enca 基头 + alac cookie 重建明文 'alac' 音频入口(28B 基头 + cookie box) */
function buildAlacSampleEntry(initInfo) {
  const base = Buffer.from(initInfo.sampleEntry.subarray(8, 36)) // enca 的 28B 基头
  const cookie = initInfo.codecConfigs.alac
  if (!cookie) throw new Error('MP4_NO_ALAC_COOKIE')
  return box('alac', base, cookie)
}

/** 从 enca 基头 + esds 重建明文 'mp4a' 音频入口 */
function buildMp4aSampleEntry(initInfo) {
  const base = Buffer.from(initInfo.sampleEntry.subarray(8, 36)) // enca 的 28B 基头
  const esds = initInfo.codecConfigs.esds
  if (!esds) throw new Error('MP4_NO_ESDS')
  return box('mp4a', base, esds)
}

/** 按 codec 选择明文音频入口 */
function buildSampleEntry(initInfo) {
  if (initInfo.codec === 'aac') return buildMp4aSampleEntry(initInfo)
  return buildAlacSampleEntry(initInfo)
}

/**
 * 构建完整 moov。
 * @param initInfo parseInit 结果
 * @param samples [{size, duration}](全曲顺序)
 * @param mdatPayloadOffset mdat 载荷在文件中的绝对偏移(用于 stco)
 */
function buildMoov(initInfo, samples, mdatPayloadOffset) {
  const timescale = initInfo.timescale || initInfo.sampleRate || 44100
  const totalDuration = samples.reduce((s, x) => s + (x.duration || 0), 0)

  // stbl
  const stsd = fullBox('stsd', 0, 0, u32(1), buildSampleEntry(initInfo))
  // stts 行程压缩:Apple ALAC 流恒帧长,但末帧可短(合成夹具/个别母带),
  // 单条记录会把总时长算错——逐样本聚合并段
  const sttsEntries = []
  for (const smp of samples) {
    const d = smp.duration || 0
    const last = sttsEntries[sttsEntries.length - 1]
    if (last && last[1] === d) last[0]++
    else sttsEntries.push([1, d])
  }
  const stts = fullBox(
    'stts', 0, 0, u32(sttsEntries.length),
    Buffer.concat(sttsEntries.map(([n, d]) => Buffer.concat([u32(n), u32(d)])))
  )
  const stsc = fullBox('stsc', 0, 0, u32(1), u32(1), u32(samples.length), u32(1))
  const stsz = fullBox(
    'stsz',
    0,
    0,
    u32(0),
    u32(samples.length),
    Buffer.concat(samples.map((s) => u32(s.size)))
  )
  const stco = fullBox('stco', 0, 0, u32(1), u32(mdatPayloadOffset))
  const stbl = box('stbl', stsd, stts, stsc, stsz, stco)

  // dinf/dref(自包含)
  const dref = fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))
  const dinf = box('dinf', dref)
  const smhd = fullBox('smhd', 0, 0, u16(0), u16(0))
  const minf = box('minf', smhd, dinf, stbl)

  // mdhd/hdlr
  const mdhd = fullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(timescale),
    u32(totalDuration),
    u16(0x55c4), // 'und' 语言码
    u16(0)
  )
  const hdlr = fullBox('hdlr', 0, 0, u32(0), Buffer.from('soun'), Buffer.alloc(12), Buffer.from([0]))
  const mdia = box('mdia', mdhd, hdlr, minf)

  // tkhd(flags 7:启用 + 尺寸在场)
  const tkhd = fullBox(
    'tkhd',
    0,
    7,
    u32(0),
    u32(0),
    u32(initInfo.trackId || 1),
    u32(0),
    u32(totalDuration),
    Buffer.alloc(8),
    u16(0),
    u16(0),
    u16(0x0100),
    u16(0),
    Buffer.alloc(36),
    u32(0),
    u32(0)
  )
  const trak = box('trak', tkhd, mdia)

  // mvhd
  const mvhd = fullBox(
    'mvhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(timescale),
    u32(totalDuration),
    u32(0x00010000), // rate 1.0
    u16(0x0100), // volume 1.0
    u16(0),
    Buffer.alloc(8),
    Buffer.alloc(36), // 单位矩阵
    Buffer.alloc(24),
    u32(2) // next track id
  )

  return box('moov', mvhd, trak)
}

/**
 * 构建完整 MP4 头部(ftyp + moov + mdat 头)。
 * @returns { head: Buffer, mdatPayloadOffset: number }
 * mdat 使用 32 位大小;总载荷 > 4GB 时用 64 位 largesize。
 */
function buildMp4Head(initInfo, samples) {
  const ftyp = initInfo.ftyp
  const moov = buildMoov(initInfo, samples, 0) // 先占位,最后回填 stco
  const totalPayload = samples.reduce((s, x) => s + x.size, 0)
  const useLarge = totalPayload > 0xfffffff0
  const mdatHeader = useLarge ? 16 : 8
  const mdatPayloadOffset = ftyp.length + moov.length + mdatHeader

  // 重新构建 moov,stco 指向真实偏移
  const moovFinal = buildMoov(initInfo, samples, mdatPayloadOffset)
  const mdatHead = Buffer.alloc(mdatHeader)
  if (useLarge) {
    mdatHead.writeUInt32BE(1, 0)
    mdatHead.write('mdat', 4, 'ascii')
    mdatHead.writeBigUInt64BE(BigInt(totalPayload + 16), 8)
  } else {
    mdatHead.writeUInt32BE(totalPayload + 8, 0)
    mdatHead.write('mdat', 4, 'ascii')
  }

  return {
    head: Buffer.concat([ftyp, moovFinal, mdatHead]),
    mdatPayloadOffset,
    moovSize: moovFinal.length
  }
}

