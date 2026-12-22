/**
 * Apple HLS 播放列表获取与解析(流式方案 P1)。
 *
 * 关键事实(已用真实数据核实):
 * - enhancedHls 主列表可匿名获取(amp-api,零凭据);wrapper /m3u8 可用时优先
 * - Apple 的流是「单文件」布局(IS-SINGLE-FILE):init(EXT-X-MAP BYTERANGE)+
 *   每个片段一段字节区间(片段内 = moof + mdat),全曲一个 .mp4 文件
 * - 密钥:skd:// URI 随 EXT-X-KEY 变化;首片段是 prefetch 模板
 *   (skd://itunes.apple.com/P000000000/s1/e1),后续是 per-song URI(如 /c23)
 */
'use strict'

const CDN_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36'
}

async function fetchText(url, headers = {}) {
  const res = await fetch(url, { headers: { ...CDN_HEADERS, ...headers } })
  if (!res.ok) throw new Error(`HLS_FETCH_${res.status}`)
  return res.text()
}

/** 解析主播放列表:列出所有变体(CODECS/BANDWIDTH/相对 URL) */
function parseMaster(text) {
  const variants = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line.startsWith('#EXT-X-STREAM-INF')) continue
    const codecs = line.match(/CODECS="([^"]+)"/)?.[1] ?? ''
    const bandwidth = Number(line.match(/BANDWIDTH=(\d+)/)?.[1] ?? 0)
    const next = lines[i + 1]?.trim()
    if (next && !next.startsWith('#')) {
      variants.push({ codecs, bandwidth, url: next })
    }
  }
  return variants
}

/** 按音质选择媒体列表:'alac' 选 ALAC,否则选码率最高的 AAC(mp4a.40.2) */
function selectVariant(variants, quality = 'alac') {
  if (!variants.length) throw new Error('HLS_NO_VARIANTS')
  const prefer = quality === 'alac'
    ? variants.filter((v) => v.codecs.includes('alac'))
    : variants.filter((v) => v.codecs.includes('mp4a.40.2'))
  // 无损档绝不静默降级:无 ALAC 变体即明确失败,由调用方(插件策略)决定回退
  if (quality === 'alac' && !prefer.length) {
    throw new Error('NO_LOSSLESS_VARIANT:该曲目无 ALAC 变体(仅 AAC),不静默降级')
  }
  const pool = prefer.length ? prefer : variants
  return pool.sort((a, b) => b.bandwidth - a.bandwidth)[0]
}

/** 解析媒体播放列表:init 段 + 片段计划(字节区间/时长/密钥) */
function parseMedia(text, masterUrl) {
  const resolve = (u) => {
    try {
      return new URL(u, masterUrl).toString()
    } catch {
      return masterUrl.slice(0, masterUrl.lastIndexOf('/') + 1) + u
    }
  }

  const lines = text.split('\n')
  let init = null
  let currentKey = null
  let pendingRange = null
  const fragments = []

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue

    if (line.startsWith('#EXT-X-MAP')) {
      const uri = line.match(/URI="([^"]+)"/)?.[1] ?? ''
      const range = line.match(/BYTERANGE[:=]"?(?:(\d+)@(\d+))"?/)
      init = {
        url: resolve(uri),
        offset: range ? Number(range[2]) : 0,
        length: range ? Number(range[1]) : 0
      }
      continue
    }

    if (line.startsWith('#EXT-X-KEY')) {
      const uri = line.match(/URI="([^"]+)"/)?.[1] ?? ''
      // 只关心 Apple streamingkeydelivery 的 skd:// 密钥
      if (line.includes('com.apple.streamingkeydelivery')) {
        currentKey = uri.startsWith('skd://') ? uri : currentKey
      }
      continue
    }

    if (line.startsWith('#EXT-X-BYTERANGE')) {
      const range = line.match(/BYTERANGE[:=]"?(?:(\d+)@(\d+))"?/)
      pendingRange = { offset: Number(range[2]), length: Number(range[1]) }
      continue
    }

    if (line.startsWith('#EXTINF')) {
      continue
    }

    if (line.startsWith('#')) continue

    // 片段行
    const url = resolve(line)
    if (pendingRange) {
      fragments.push({ url, ...pendingRange, keyUri: currentKey })
      pendingRange = null
    } else {
      // 无 BYTERANGE 的普通分片文件(理论上 Apple 单文件布局不会出现,兜底)
      fragments.push({ url, offset: 0, length: 0, keyUri: currentKey })
    }
  }

  if (!init) throw new Error('HLS_NO_INIT_MAP')
  return { init, fragments }
}

/**
 * 按档位上限从 ALAC 变体中选档(苹果音乐官方无损档语义):
 * 主列表只有 CODECS/BANDWIDTH,真实采样率/位深在变体 init 的 alac 配置里——
 * 逐个探测(probeSampleRate(变体 URL) → { sampleRate, bitDepth }),选
 * 「采样率 ≤ maxRate 的最高档」;同采样率取码率更高者;无 ≤ 上限的档位时
 * 取最低可用档并记录(比整曲拒播更符合用户预期)。
 */
async function pickAlacVariant(variants, maxRate, probeSampleRate) {
  const alac = variants.filter((v) => (v.codecs ?? '').includes('alac'))
  if (!alac.length) {
    throw new Error('NO_LOSSLESS_VARIANT:该曲目无 ALAC 变体(仅 AAC),不静默降级')
  }
  const probed = []
  let firstProbeError = ''
  for (const v of alac) {
    try {
      const info = await probeSampleRate(v.url)
      probed.push({ v, sampleRate: info.sampleRate || 0, bitDepth: info.bitDepth || 0 })
    } catch (err) {
      if (!firstProbeError) firstProbeError = `${v.url}: ${err?.message ?? err}`
      console.warn(`[hls] 变体探测失败 ${v.url}: ${err.message}`)
    }
  }
  if (!probed.length) {
    throw new Error(`ALAC_VARIANT_PROBE_FAILED:所有 ALAC 变体探测失败(${firstProbeError})`)
  }
  probed.sort((a, b) => b.sampleRate - a.sampleRate || b.v.bandwidth - a.v.bandwidth)
  const within = probed.filter((p) => !maxRate || p.sampleRate <= maxRate)
  const picked = (within.length ? within : probed)[0] ?? probed[0]
  return {
    variant: picked.v,
    sampleRate: picked.sampleRate,
    bitDepth: picked.bitDepth,
    variantsProbed: probed.map((p) => ({ bandwidth: p.v.bandwidth, sampleRate: p.sampleRate, bitDepth: p.bitDepth })),
    capped: !within.length
  }
}

/** 获取并解析一首歌的播放计划(增强 HLS 直连路径;wrapper 路径由调用方先试) */
async function planFromEnhancedHls(enhancedHlsUrl, quality = 'alac', probeSampleRate) {
  const masterText = await fetchText(enhancedHlsUrl)
  const variants = parseMaster(masterText)
  let variant
  let tierInfo = null
  if (quality === 'alac' && probeSampleRate) {
    tierInfo = await pickAlacVariant(variants, probeSampleRate.maxRate, probeSampleRate.probe)
    variant = tierInfo.variant
  } else {
    variant = selectVariant(variants, quality)
  }
  // 变体 URL 相对主列表解析
  const variantUrl = new URL(variant.url, enhancedHlsUrl).toString()
  const mediaText = await fetchText(variantUrl)
  const { init, fragments } = parseMedia(mediaText, variantUrl)
  return {
    variants, // 主列表全部变体(档位留证)
    tierInfo, // 档位选择结果({sampleRate, bitDepth, variantsProbed, capped})
    variant: { codecs: variant.codecs, bandwidth: variant.bandwidth },
    init,
    fragments
  }
}

module.exports = { fetchText, parseMaster, selectVariant, parseMedia, planFromEnhancedHls, CDN_HEADERS }
