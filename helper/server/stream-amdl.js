/**
 * 0.1.18 A2 · amdl resolve 流式管线。
 *
 * resolve(amdl 控制面)返回 CDN 直连清单 + 分段字节区间 + FairPlay 明文 key/iv;
 * 本模块:拉 init + 各分段 moof → 建样本计划(与 stream-live 同构)→ 按 cbcs
 * (0/0 pattern、恒定 IV、尾块直通)解密 → 复用 mp4.js 渐进式 muxer 输出,
 * Range/seek 语义与 stream-live 一致。不依赖 temari/wrapper。
 */
'use strict'

const { parseInit, parseMoof, buildSamplePlan, buildMp4Head } = require('./mp4')
const { decryptSample } = require('./cbcs-decrypt')

const FRAGMENT_FETCH_TIMEOUT = 30000

/** 读取 mdat box 头大小(8 或 16 字节,64 位 largesize) */
function mdatHeaderSize(buf) {
  if (buf.length < 8) throw new Error('BAD_MDAT')
  const size = buf.readUInt32BE(0)
  const type = buf.toString('ascii', 4, 8)
  if (type !== 'mdat') throw new Error(`EXPECT_MDAT_GOT_${type}`)
  return size === 1 ? 16 : 8
}

async function fetchRange(url, offset, length, retries = 3) {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FRAGMENT_FETCH_TIMEOUT)
    try {
      const res = await fetch(url, {
        headers: { Range: `bytes=${offset}-${offset + length - 1}`, Connection: 'close' },
        signal: controller.signal
      })
      if (!res.ok && res.status !== 206) throw new Error(`CDN_HTTP_${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      if (attempt >= retries) throw err
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)))
    } finally {
      clearTimeout(timer)
    }
  }
}

/**
 * 调 amdl resolve,构建全曲计划。
 * 返回 { initInfo, fragments:[{url,samples,mdatOffset,mdatLen,keyUri}], samples,
 *         totalPayload, maxSample, keys:Map(uri→{key,iv}), meta }。
 */
async function loadAmdlPlan(amdlBase, adamId, level) {
  const res = await fetch(`${amdlBase}/api/v1/rpc/player`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'resolve', params: { song_id: adamId, level } }),
    signal: AbortSignal.timeout(20000)
  })
  if (!res.ok) throw new Error(`AMDL_HTTP_${res.status}`)
  const body = await res.json().catch(() => null)
  if (body?.error) {
    throw new Error(`AMDL_RESOLVE_${body.error.code ?? 'ERR'}:${body.error.message ?? ''}`)
  }
  const r = body?.result
  if (!r?.media_url || !r?.init_range) throw new Error('AMDL_RESOLVE_EMPTY')

  const keys = new Map()
  for (const k of r.keys ?? []) {
    if (!k?.uri || !k?.key) continue
    keys.set(k.uri, { key: Buffer.from(k.key, 'base64'), iv: Buffer.from(k.iv ?? '', 'base64') })
  }

  const initBytes = await fetchRange(r.media_url, r.init_range.offset, r.init_range.length)
  const initInfo = parseInit(initBytes)
  const tenc = initInfo?.sinf?.tenc
  if (tenc?.perSampleIVSize > 0) {
    throw new Error('AMDL_PER_SAMPLE_IV_UNSUPPORTED:该流使用逐样本 IV,当前不支持')
  }
  const ivSource = tenc?.constantIV ?? null

  // 分段头部并发拉取(4 路,同 stream-live)
  const segs = r.segments ?? []
  const built = new Array(segs.length)
  let next = 0
  const workers = Array.from({ length: Math.min(4, segs.length) }, async () => {
    while (next < segs.length) {
      const i = next++
      const seg = segs[i]
      const url = seg.uri ? new URL(seg.uri, r.media_url).toString() : r.media_url
      const offset = seg.offset ?? 0
      const length = seg.length
      const headLen = Math.min(length, 8 * 1024)
      const head = await fetchRange(url, offset, headLen)
      let moofSize = 0
      for (let off = 0; off + 8 <= head.length; off += 8) {
        const size = head.readUInt32BE(off)
        if (head.toString('ascii', off + 4, off + 8) === 'moof') { moofSize = size; break }
      }
      if (!moofSize) throw new Error('AMDL_NO_MOOF_IN_HEAD')
      const moofBytes = head.length >= moofSize ? head.subarray(0, moofSize) : await fetchRange(url, offset, moofSize)
      const plan2 = buildSamplePlan(parseMoof(moofBytes))
      const mdatHeadStart = offset + moofSize
      const mdatHeadBytes = head.length >= moofSize + 16
        ? head.subarray(moofSize, moofSize + 16)
        : await fetchRange(url, mdatHeadStart, 16)
      const mdatHdr = mdatHeaderSize(mdatHeadBytes)
      const mdatOffset = mdatHeadStart + mdatHdr
      if (mdatOffset + plan2.totalBytes > offset + length) throw new Error(`AMDL_FRAG_SIZE_MISMATCH @${offset}`)
      built[i] = { url, samples: plan2.samples, mdatOffset, mdatLen: plan2.totalBytes, keyUri: seg.key_uri }
    }
  })
  await Promise.all(workers)
  const fragments = built.filter(Boolean)
  if (fragments.length !== segs.length) throw new Error('AMDL_FRAG_PARSE_INCOMPLETE')

  const samples = fragments.flatMap((f) => f.samples)
  let totalPayload = 0
  let maxSample = 0
  let totalDuration = 0
  for (const frag of fragments) {
    totalPayload += frag.mdatLen
    for (const smp of frag.samples) {
      if (smp.size > maxSample) maxSample = smp.size
      totalDuration += smp.duration || 0
    }
  }
  if (totalDuration === 0 && initInfo.alacFrameLength > 0) {
    for (const frag of fragments) for (const smp of frag.samples) smp.duration = initInfo.alacFrameLength
  }

  return {
    initInfo, fragments, samples, totalPayload, maxSample, keys, ivSource,
    meta: {
      codec: r.codec, bitDepth: r.bit_depth, sampleRate: r.sample_rate,
      bitrate: r.bitrate, durationMs: r.duration_ms, quality: r.quality,
      requestedQuality: r.requested_quality, fallbackReason: r.fallback_reason
    }
  }
}

function writeChunk(res, chunk) {
  return new Promise((resolve) => {
    if (res.write(chunk)) resolve()
    else res.once('drain', resolve)
  })
}

/**
 * 渐进式服务(与 streamLive 同语义:head 前置、seek 跳过/裁剪、片段预取)。
 * plan 需含 keys/ivSource。
 */
async function streamAmdl(res, plan, startPayloadPos = 0, startAbs = 0, headLen = 0) {
  const { initInfo, fragments, samples, totalPayload, keys, ivSource } = plan
  const { head } = buildMp4Head(initInfo, samples)

  const getKm = (keyUri) => {
    const km = keys.get(keyUri)
    if (!km) throw new Error(`AMDL_KEY_MISSING:${keyUri ?? ''}`)
    return { key: km.key, iv: km.iv?.length === 16 ? km.iv : ivSource }
  }

  if (startAbs <= 0) await writeChunk(res, head)
  else if (startAbs < headLen) await writeChunk(res, head.subarray(startAbs))

  let prefetch = null
  const startFetch = (index) => {
    const frag = fragments[index]
    if (!frag) return null
    return fetchRange(frag.url, frag.mdatOffset, frag.mdatLen).catch((err) => {
      console.warn(`[stream-amdl] 预取片段 ${index} 失败: ${err.message}`)
      return null
    })
  }

  let writtenPayload = 0
  for (let fi = 0; fi < fragments.length; fi++) {
    const frag = fragments[fi]
    const fragEnd = writtenPayload + frag.mdatLen
    if (startPayloadPos > 0 && fragEnd <= startPayloadPos) {
      writtenPayload = fragEnd
      continue
    }
    let mdat = null
    if (prefetch && prefetch.index === fi && prefetch.buf) mdat = prefetch.buf
    prefetch = null
    if (mdat === null) mdat = await fetchRange(frag.url, frag.mdatOffset, frag.mdatLen)
    if (fi + 1 < fragments.length) {
      const nextIndex = fi + 1
      startFetch(nextIndex).then((buf) => { prefetch = { index: nextIndex, buf } })
    }

    const km = getKm(frag.keyUri)
    const plain = Buffer.alloc(frag.mdatLen)
    let pos = 0
    for (const s of frag.samples) {
      const sample = mdat.subarray(pos, pos + s.size)
      decryptSample(km.key, km.iv, sample, s.subSamples).copy(plain, pos)
      pos += s.size
    }

    let chunk = plain
    if (startPayloadPos > 0 && startPayloadPos > writtenPayload) {
      chunk = plain.subarray(startPayloadPos - writtenPayload)
    }
    await writeChunk(res, chunk)
    writtenPayload = fragEnd
  }
}

module.exports = { loadAmdlPlan, streamAmdl, fetchRange }
