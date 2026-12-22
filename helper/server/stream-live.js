/**
 * stream-live 核心编排(流式方案 P4)。
 *
 * 一条完整流式链路:
 *   plan(播放列表) → 全曲 moof 头扫描(样本表) → moov 预构建
 *   → 逐片段拉取 mdat + temari.wasm 解密 → 直写 HTTP 响应
 *
 * - 首声延迟 ≈ 播放列表 + moof 扫描(几百 KB)+ 首片段下载解密,目标 3-5s
 * - Range/seek:字节偏移 → 片段定位 → 从该片段起解密续流
 * - 密钥:prefetch URI 用内置离线模板;per-song URI 走 wrapper /key(缓存)
 * - 失败回退:plan/密钥/片段下载失败 → amdl 整曲下载路径(ensureTrack)
 */
'use strict'

const { ampJson } = require('./ampapi')
const { planFromEnhancedHls, fetchText, parseMedia } = require('./hls')
const { parseInit, parseMoof, buildSamplePlan, buildMp4Head } = require('./mp4')
const { createTemariSession } = require('./decrypt')
const { ensureTrack, findCachedFile } = require('./amdl')

const PREFETCH_URI = 'skd://itunes.apple.com/P000000000/s1/e1'
const FRAGMENT_FETCH_TIMEOUT = 30000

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
      console.warn(`[fetchRange] 失败 attempt=${attempt} ${url} bytes=${offset}-${offset + length - 1}: ${err.message} ${err.cause?.code || ''} ${err.cause?.message || ''}`)
      if (attempt >= retries) throw err
      // CDN 对连续 Range 请求偶发断连:退避重试
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)))
    } finally {
      clearTimeout(timer)
    }
  }
}

/** 从 adamId 拿 enhancedHls 主列表(匿名 amp-api) */
async function getEnhancedHls(adamId, storefront) {
  const data = await ampJson(`/v1/catalog/${storefront}/songs/${adamId}`, {
    extend: 'extendedAssetUrls',
    l: 'zh-Hans'
  })
  const hls = data?.data?.[0]?.attributes?.extendedAssetUrls?.enhancedHls
  if (!hls) throw new Error('NO_ENHANCED_HLS')
  return hls
}

/** 读取 mdat box 头大小(8 或 16 字节) */
function mdatHeaderSize(buf) {
  if (buf.length < 8) throw new Error('BAD_MDAT')
  const size = buf.readUInt32BE(0)
  const type = buf.toString('ascii', 4, 8)
  if (type !== 'mdat') throw new Error(`EXPECT_MDAT_GOT_${type}`)
  return size === 1 ? 16 : 8
}

/**
 * 加载全曲计划:
 * { initInfo, fragments: [{ samples, mdatOffset(绝对), mdatLen, keyUri }],
 *   totalPayload, maxSample }
 */
/**
 * 探测一个变体媒体列表的 init 段,返回实际 { sampleRate, bitDepth }
 * (采样率来自 mdhd/音频入口;位深来自 alac 配置字节 5)。
 */
async function probeSampleRate(variantUrl) {
  const text = await fetchText(variantUrl)
  const { init } = parseMedia(text, variantUrl)
  const bytes = await fetchRange(init.url, init.offset, init.length || 2048)
  const info = parseInit(bytes)
  // 部分真实 init 的音频入口采样率字段布局不同(会读错),mdhd timescale 恒准
  return { sampleRate: info?.timescale || info?.sampleRate || 0, bitDepth: info?.alacBitDepth || 0 }
}

async function loadFullPlan(adamId, settings) {
  const hlsUrl = await getEnhancedHls(adamId, settings.storefront)
  // 无损档的解密源是 ALAC;仅 aac 档选 AAC 变体
  const variantQuality = settings.quality === 'aac' ? 'aac' : 'alac'
  const plan = await planFromEnhancedHls(
    hlsUrl,
    variantQuality,
    variantQuality === 'alac' && settings.maxRate
      ? { maxRate: settings.maxRate, probe: async (url) => probeSampleRate(new URL(url, hlsUrl).toString()) }
      : null
  )

  const initBytes = await fetchRange(plan.init.url, plan.init.offset, plan.init.length || 1023)
  const initInfo = parseInit(initBytes)

  // 非 aac 档的实流必须是 ALAC(防主播放列表谎报/错配),不静默降级
  if (settings.quality !== 'aac' && initInfo.codec !== 'alac') {
    throw new Error(`STREAM_NOT_ALAC:init 段实际音轨为 ${initInfo.codec},无损档拒绝服务`)
  }

  // 逐片段解析 moof/trun/senc 并定位 mdat;头部拉取并发 4 路
  // (顺序拉取时每片段一个往返,首播预检延迟随片段数线性增长)
  const MOOF_CONCURRENCY = 4
  const built = new Array(plan.fragments.length)
  let nextFrag = 0
  const workers = Array.from({ length: Math.min(MOOF_CONCURRENCY, plan.fragments.length) }, async () => {
    while (nextFrag < plan.fragments.length) {
      const i = nextFrag++
      const frag = plan.fragments[i]
      // 先取片段头部(最多 8KB)解析 moof 尺寸
      const headLen = Math.min(frag.length, 8 * 1024)
      const headBytes = await fetchRange(frag.url, frag.offset, headLen)
      const moof = parseMoof(headBytes)
      const moofSize = (() => {
        // 从头部重新计算精确 moof 尺寸:顶层 moof box 大小
        let off = 0
        while (off + 8 <= headBytes.length) {
          const size = headBytes.readUInt32BE(off)
          const type = headBytes.toString('ascii', off + 4, off + 8)
          if (type === 'moof') return size
          off += 8
        }
        throw new Error('NO_MOOF_IN_HEAD')
      })()

      // 精确读取 moof(含 senc/trun)
      const moofBytes =
        headBytes.length >= moofSize
          ? headBytes.subarray(0, moofSize)
          : await fetchRange(frag.url, frag.offset, moofSize)
      const moofParsed = parseMoof(moofBytes)

      // mdat 头在 moof 之后
      const mdatHeadStart = frag.offset + moofSize
      const mdatHeadBytes =
        headBytes.length >= moofSize + 16
          ? headBytes.subarray(moofSize, moofSize + 16)
          : await fetchRange(frag.url, mdatHeadStart, 16)
      const mdatHdr = mdatHeaderSize(mdatHeadBytes)

      const plan2 = buildSamplePlan(moofParsed)
      const mdatOffset = mdatHeadStart + mdatHdr
      const mdatLen = plan2.totalBytes

      // 防御:声明长度与样本表一致(不一致说明布局假设失效,交给回退路径)
      if (mdatOffset + mdatLen > frag.offset + frag.length) {
        throw new Error(`FRAG_SIZE_MISMATCH @${frag.offset}`)
      }

      built[i] = { url: frag.url, samples: plan2.samples, mdatOffset, mdatLen, keyUri: frag.keyUri }
    }
  })
  await Promise.all(workers)

  const fragments = built.filter(Boolean)
  if (fragments.length !== plan.fragments.length) throw new Error('FRAG_PARSE_INCOMPLETE')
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
  // 真实 Apple 流可能不带逐样本时长(tfhd/trun 均缺):stts 全 0 会让
  // mvhd/tkhd/mdhd 时长为 0 → 播放器无法按时间 seek。用 ALAC 帧长兜底
  // (帧长 = 每帧采样数 = 该样本在 timescale 下的时长)。
  if (totalDuration === 0 && initInfo.alacFrameLength > 0) {
    for (const frag of fragments) {
      for (const smp of frag.samples) smp.duration = initInfo.alacFrameLength
    }
  }

  const samples = fragments.flatMap((f) => f.samples)
  return { initInfo, fragments, samples, totalPayload, maxSample, hlsUrl, variants: plan.variants, tierInfo: plan.tierInfo }
}

// ---------------------------------------------------------------------------
// 模板会话缓存(每 (adamId, uri) 一个独立 wasm 实例 + 一个句柄,LRU 上限)。
// 依据 decrypt.js 实测约束:bump 分配器只进不退,同实例多次 fromJson 不可靠——
// 一个实例只服务一个模板、fromJson 只调一次,句柄跨请求复用,预算永不耗尽。
// ---------------------------------------------------------------------------

const templateCache = new Map() // `${adamId}\u0000${uri}` -> { handle, session, last }
const TEMPLATE_CACHE_MAX = 16

async function getTemplateHandle(adamId, uri, settings) {
  const key = `${adamId}\u0000${uri}`
  const existing = templateCache.get(key)
  if (existing?.promise) {
    // in-flight 去重:并发流(宿主整读 + Range 双连接)共享同一次密钥获取,
    // 避免对 wrapper 重复请求 /key(实机日志观测:重复请求白付 ~1.5-2s 往返)
    return existing.promise
  }
  if (existing) {
    existing.last = Date.now()
    return existing
  }
  const promise = (async () => {
    const json = await getTemplateJson(adamId, uri, settings)
    const session = await createTemariSession()
    const handle = session.Temari.fromJson(json)
    const ready = { handle, session, last: Date.now() }
    templateCache.set(key, ready)
    while (templateCache.size > TEMPLATE_CACHE_MAX) {
      let oldestKey = null
      let oldest = Infinity
      for (const [k, v] of templateCache) {
        if (!v.promise && v.last < oldest) { oldest = v.last; oldestKey = k }
      }
      if (!oldestKey) break
      try { templateCache.get(oldestKey).handle.close() } catch { /* 已释放 */ }
      templateCache.delete(oldestKey)
    }
    return ready
  })()
  templateCache.set(key, { promise })
  return promise
}

function getPrefetchTemplateJson() {
  const fs = require('node:fs')
  const path = require('node:path')
  return fs.readFileSync(path.join(__dirname, 'wasm', 'prefetch-template.json'))
}

async function fetchKeyTemplate(adamId, uri, settings) {
  const url = `${settings.liteServer}/key?adamId=${encodeURIComponent(adamId)}&uri=${encodeURIComponent(uri)}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`KEY_HTTP_${res.status}`)
    const json = await res.json()
    const data = json?.data ?? json
    if (!data || !data.ctx) throw new Error('KEY_BAD_RESPONSE')
    return Buffer.from(JSON.stringify(data))
  } finally {
    clearTimeout(timer)
  }
}

/** 取 (adamId, uri) 的模板 JSON 缓冲 */
async function getTemplateJson(adamId, uri, settings) {
  if (uri === PREFETCH_URI) return getPrefetchTemplateJson()
  return fetchKeyTemplate(adamId, uri, settings)
}

// ---------------------------------------------------------------------------
// 流式输出
// ---------------------------------------------------------------------------

function writeChunk(res, chunk) {
  return new Promise((resolve) => {
    if (res.write(chunk)) resolve()
    else res.once('drain', resolve)
  })
}

/**
 * 流式输出整曲(head + 逐片段解密)。
 * @param res http.ServerResponse
 * @param ctx { plan, settings }
 * @param startPayloadPos 载荷内起始字节(seek);0 = 从头
 * @param startAbs 绝对起始字节(用于 head 裁剪);0 = 无 Range
 * @param headLen head 长度
 */
async function streamLive(res, ctx, startPayloadPos = 0, startAbs = 0, headLen = 0) {
  const { initInfo, fragments, samples, totalPayload, maxSample } = ctx.plan
  const { head } = buildMp4Head(initInfo, samples)

  // 句柄来自模块级 LRU 缓存(每模板一个实例,fromJson 只调一次);
  // 解密本身是同步原子操作(Node 单线程),并发请求共用句柄安全。
  const getTemplate = async (uri) => {
    const entry = await getTemplateHandle(ctx.adamId, uri, ctx.settings)
    entry.handle.ensureBuffers(maxSample)
    return entry.handle
  }

  try {
    // head 输出:全曲从头(含 head);Range 落在 head 内则裁剪 head 前缀
    if (startAbs <= 0) {
      await writeChunk(res, head)
    } else if (startAbs < headLen) {
      await writeChunk(res, head.subarray(startAbs))
    }
    // startAbs >= headLen:head 整个跳过,只出载荷

    // 下一片段预取(解密远快于网络,提前拉取消除片段间等待)
    let prefetch = null
    const startFetch = (index) => {
      const frag = fragments[index]
      if (!frag) return null
      return fetchRange(frag.url, frag.mdatOffset, frag.mdatLen).catch((err) => {
        console.warn(`[stream-live] 预取片段 ${index} 失败(重试留给主循环):`, err.message)
        return null
      })
    }

    let writtenPayload = 0
    for (let fi = 0; fi < fragments.length; fi++) {
      const frag = fragments[fi]
      const fragEnd = writtenPayload + frag.mdatLen
      // seek:跳过完全位于起始点之前的片段
      if (startPayloadPos > 0 && fragEnd <= startPayloadPos) {
        writtenPayload = fragEnd
        continue
      }

      // 片段数据:预取结果优先,否则现场拉取
      let mdat = null
      if (prefetch && prefetch.index === fi && prefetch.buf) {
        mdat = prefetch.buf
      }
      prefetch = null
      if (mdat === null) {
        mdat = await fetchRange(frag.url, frag.mdatOffset, frag.mdatLen)
      }

      // 提前拉下一片段(不阻塞解密)
      if (fi + 1 < fragments.length) {
        const nextIndex = fi + 1
        startFetch(nextIndex).then((buf) => {
          prefetch = { index: nextIndex, buf }
        })
      }

      const t = await getTemplate(frag.keyUri)

      // 解密该片段全部样本
      const plain = Buffer.alloc(frag.mdatLen)
      let pos = 0
      for (const s of frag.samples) {
        const sample = mdat.subarray(pos, pos + s.size)
        const out = plain.subarray(pos, pos + s.size)
        if (s.subSamples.length === 0) {
          const d = t.decrypt(sample)
          if (!d) throw new Error('DECRYPT_FAILED')
          d.copy(out)
        } else {
          let so = 0
          for (const ss of s.subSamples) {
            sample.copy(out, so, so, so + ss.clear)
            so += ss.clear
            if (ss.protected > 0) {
              const d = t.decrypt(sample.subarray(so, so + ss.protected))
              if (!d) throw new Error('DECRYPT_FAILED')
              d.copy(out, so)
              so += ss.protected
            }
          }
        }
        pos += s.size
      }

      // seek 片段内偏移裁剪
      let chunk = plain
      if (startPayloadPos > 0 && startPayloadPos > writtenPayload) {
        chunk = plain.subarray(startPayloadPos - writtenPayload)
      }

      await writeChunk(res, chunk)
      writtenPayload = fragEnd
    }
  } finally {
    // 句柄常驻模块级缓存(LRU 淘汰时释放),此处不再逐请求关闭
  }
}

module.exports = { loadFullPlan, streamLive }
