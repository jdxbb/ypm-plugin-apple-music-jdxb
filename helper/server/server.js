/**
 * Apple Music 在线播放后端(amserver,零依赖 Node HTTP 服务)。
 *
 * YesPlayMusic 插件的授权外部进程(0.1.17 在线 ALAC):与 amhelper 同款
 * 「stdin 配置行 → stdout 握手行 → /secret/ 前缀路由」协议,由插件
 * host.spawn 授权启动,宿主释放(stdin EOF)即退出。
 *
 * 两种模式:
 *   node server.js                独立部署(读 config.json,固定端口)
 *   node server.js --handshake    插件托管(stdin 首行 JSON 配置,随机端口,
 *                                 所有路由带 /{secret}/ 前缀,stdin EOF 退出)
 *
 * 播放链路: songUrl 触发 / stream-live 提供本地 HTTP 渐进 MP4(ALAC),
 * 宿主 libmpv 直解;密钥经 wrapper-lite 解密后端。
 *
 * 路由(全部 GET):
 *   /apple-music/status                就绪状态(amdl + wrapper-lite)
 *   /apple-music/search                amp-api 搜索
 *   /apple-music/albums/:id            专辑详情(含全部曲目)
 *   /apple-music/playlists/:id         歌单详情(含全部曲目)
 *   /apple-music/artists/:id/albums    艺人专辑
 *   /apple-music/charts                榜单(songs/albums/playlists)
 *   /apple-music/lyrics/:id            歌词(wrapper 优先,amp-api 回退)
 *   /apple-music/songUrl               触发下载(不阻塞),返回本地流地址
 *   /apple-music/stream                阻塞等文件就绪后带 Range 流出
 */
'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { URL } = require('node:url')
const ampapi = require('./ampapi')
const { ensureTrack, findCachedFile, defaultAmdlPath, defaultCacheDir } = require('./amdl')
const { loadFullPlan, streamLive } = require('./stream-live')
const {
  checkWrapper,
  ensureWrapperRunning,
  stopWrapper,
  startLogin,
  submitLoginCode,
  loginStatus,
  cancelLogin,
  logout
} = require('./wrapper-manager')

const CONFIG_PATH = path.join(__dirname, 'config.json')
const CONFIG_EXAMPLE_PATH = path.join(__dirname, 'config.example.json')

const DEFAULT_CONFIG = {
  port: 41831,
  amdlPath: '',
  liteServer: 'http://127.0.0.1:12340',
  quality: 'alac', // alac(无损直放,宿主 libmpv 解码)/ aac(快速)
  cacheDir: '',
  storefront: 'cn',
  proxy: '',
  qemuBin: '',
  wrapperBaseDir: ''
}

let config = { ...DEFAULT_CONFIG }

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'))
    config = { ...DEFAULT_CONFIG, ...raw }
  } catch {
    config = { ...DEFAULT_CONFIG }
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n')
      console.log(`[config] 已生成默认配置: ${CONFIG_PATH}`)
    } catch {
      console.log('[config] 使用内存默认配置(无法写入 config.json)')
    }
  }
  if (!config.amdlPath) config.amdlPath = defaultAmdlPath()
  if (!config.cacheDir) config.cacheDir = defaultCacheDir()
}

// ---------------------------------------------------------------------------
// 数据映射(amp-api → VutronMusic schema,与 src/types/schemas.ts 对齐)
// ---------------------------------------------------------------------------

const artworkUrl = (artwork, size = 256, crop = 'bb') => {
  const raw = artwork?.url || ''
  if (!raw) return ''
  if (raw.includes('{w}')) {
    return raw
      .replace(/\{w\}/g, String(size))
      .replace(/\{h\}/g, String(size))
      .replace(/bb\.jpg$/, crop + '.jpg')
  }
  // 无模板的原始 URL:按 mzstatic 约定补裁剪后缀(cc=方形中心裁切,适配 1:1 容器)
  if (/\.(jpg|png|jpeg)$/i.test(raw) && raw.includes('mzstatic.com')) {
    return `${raw}/${size}x${size}${crop}.jpg`
  }
  return raw
}

const mapArtist = (raw) => ({
  id: String(raw.id ?? ''),
  name: raw.attributes?.name ?? '',
  // cc = 方形中心裁切:艺人图是竖版,bb(等比缩)会在 1:1 容器里只露上半
  picUrl: artworkUrl(raw.attributes?.artwork, 256, 'cc'),
  pluginId: '',
  sourceContext: { id: String(raw.id ?? '') }
})

const mapAlbum = (raw, withArtists = false) => {
  const attrs = raw.attributes ?? {}
  const album = {
    id: String(raw.id ?? ''),
    name: attrs.name ?? '',
    picUrl: artworkUrl(attrs.artwork),
    type: attrs.isSingle ? '单曲' : '专辑',
    createTime: attrs.releaseDate ? new Date(attrs.releaseDate).getTime() : 0,
    pluginId: '',
    _releaseDate: attrs.releaseDate,
    sourceContext: { id: String(raw.id ?? '') }
  }
  if (withArtists) {
    const artists = raw.relationships?.artists?.data
    album.artists = artists?.length
      ? artists.map(mapArtist)
      : [{ id: '', name: attrs.artistName ?? '', picUrl: '', pluginId: '', sourceContext: {} }]
  }
  return album
}

const mapPlaylist = (raw) => {
  const attrs = raw.attributes ?? {}
  const curator = attrs.curatorName || 'Apple Music'
  return {
    id: String(raw.id ?? ''),
    name: attrs.name ?? '',
    picUrl: artworkUrl(attrs.artwork, 512, 'cc'),
    playCount: attrs.playCount ?? -1,
    copywriter: attrs.description?.short ?? attrs.description?.standard ?? '',
    isMine: false,
    trackCount: attrs.trackCount ?? 0,
    isPrivate: false,
    pluginId: '',
    creator: { userId: '', avatarUrl: '', nickname: curator, isVip: false, signature: '' },
    sourceContext: { id: String(raw.id ?? '') }
  }
}

const mapTrack = (raw, album, artists) => {
  const attrs = raw.attributes ?? {}
  // 发行年份:优先曲目自身 releaseDate,其次专辑
  const releaseDate = attrs.releaseDate || album._releaseDate
  return {
    id: String(raw.id ?? ''),
    name: attrs.name ?? '',
    duration: attrs.durationInMillis ?? 0,
    alias: [],
    createTime: releaseDate ? new Date(releaseDate).getTime() : album.createTime ?? 0,
    album,
    no: attrs.trackNumber ?? 1,
    artists,
    albumArtists: artists,
    mvid: 0,
    playCount: -1,
    pluginId: '',
    playable: true,
    reason: '',
    type: 'library',
    picUrl: album.picUrl || artworkUrl(attrs.artwork),
    sourceContext: { id: String(raw.id ?? '') }
  }
}

// ---------------------------------------------------------------------------
// 歌词解析(TTML / LRC → LyricLine[])
// ---------------------------------------------------------------------------

const stripXml = (text) =>
  text
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()

function parseTtml(text) {
  const lines = []
  // 时间格式兼容:纯秒(36.934)/ 带单位(12.5s, 12345ms)/ 时钟(00:00:12.345)
  const re = /<p\s+begin="([^"]+)"\s+end="([^"]+)"[^>]*>([\s\S]*?)<\/p>/g
  const toSeconds = (raw) => {
    const value = raw.trim()
    if (/^\d+:\d{2}:\d{2}/.test(value)) {
      const [h, m, s] = value.split(':').map(Number)
      return (h || 0) * 3600 + (m || 0) * 60 + (s || 0)
    }
    if (/ms$/i.test(value)) return (parseFloat(value) || 0) / 1000
    return parseFloat(value) || 0
  }
  let match
  while ((match = re.exec(text))) {
    const content = stripXml(match[3])
    if (!content) continue
    lines.push({
      start: toSeconds(match[1]),
      end: toSeconds(match[2]),
      lyric: { text: content }
    })
  }
  return lines
}

function parseLrc(text) {
  const raw = []
  const re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]\s*(.*)/g
  let match
  while ((match = re.exec(text))) {
    const start = Number(match[1]) * 60 + Number(match[2]) + Number(match[3] || 0) / 1000
    const content = match[4].trim()
    if (!content) continue
    raw.push({ start, text: content })
  }
  raw.sort((a, b) => a.start - b.start)
  return raw.map((line, index) => ({
    start: line.start,
    end: index + 1 < raw.length ? raw[index + 1].start : line.start + 5,
    lyric: { text: line.text }
  }))
}

function parseLyricsText(text) {
  if (/<tt[\s>]/.test(text) || /<p\s+begin=/.test(text)) {
    const ttml = parseTtml(text)
    if (ttml.length) return ttml
  }
  return parseLrc(text)
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function sendJson(res, code, data) {
  const body = JSON.stringify(data)
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
  })
}

async function checkWrapperStatus() {
  const s = await checkWrapper(config.liteServer)
  return s.ok && s.ready
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

/** 性能/运行留证日志:追加到插件私有 cacheDir;失败不影响服务 */
function perfLog(line) {
  try {
    const dir = config.cacheDir || path.join(require('node:os').tmpdir(), 'amserver')
    require('node:fs').mkdirSync(dir, { recursive: true })
    require('node:fs').appendFileSync(
      path.join(dir, 'sidecar.log'),
      `[${new Date().toISOString()}] ${line}\n`
    )
  } catch {
    /* 日志失败不影响播放 */
  }
}

async function handleSearch(query) {
  const { tab = 'tracks', keywords = '', limit = '50', offset = '0' } = query
  if (!keywords) return { code: 404, data: [], count: 0 }

  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/search`, {
    term: keywords,
    limit,
    offset,
    types: 'songs,albums,artists,playlists',
    l: 'zh-Hans'
  })
  const results = data?.results
  if (!results) return { code: 200, data: [], count: 0 }

  const emptyArtist = { id: '', name: '', picUrl: '', pluginId: '', sourceContext: {} }

  if (tab === 'tracks') {
    const mapped = (results.songs?.data ?? []).map((item) => {
      const attrs = item.attributes ?? {}
      const album = {
        id: '',
        name: attrs.albumName ?? '',
        picUrl: artworkUrl(attrs.artwork),
        pluginId: '',
        _releaseDate: attrs.releaseDate, sourceContext: {}
      }
      return mapTrack(item, album, [{ ...emptyArtist, name: attrs.artistName ?? '' }])
    })
    return { code: 200, data: mapped, count: mapped.length }
  }
  if (tab === 'albums') {
    const mapped = (results.albums?.data ?? []).map((item) => mapAlbum(item, true))
    return { code: 200, data: mapped, count: mapped.length }
  }
  if (tab === 'artists') {
    const mapped = (results.artists?.data ?? []).map(mapArtist)
    return { code: 200, data: mapped, count: mapped.length }
  }
  if (tab === 'playlists') {
    const mapped = (results.playlists?.data ?? []).map(mapPlaylist)
    return { code: 200, data: mapped, count: mapped.length }
  }
  return { code: 404, data: [], count: 0 }
}

async function fetchAllPages(initialData, initialNext) {
  const data = [...initialData]
  let next = initialNext
  while (next) {
    const href = next.replace(/^https?:\/\/[^/]+/, '')
    const page = await ampapi.ampJson(href, { l: 'zh-Hans' }).catch(() => null)
    if (page?.data?.length) {
      data.push(...page.data)
      next = page.next ?? ''
    } else {
      next = ''
    }
  }
  return data
}

async function handleAlbum(id) {
  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/albums/${id}`, {
    'omit[resource]': 'autos',
    include: 'tracks,artists,record-labels',
    'include[songs]': 'artists',
    extend: 'editorialVideo,extendedAssetUrls',
    l: 'zh-Hans'
  })
  const album = data?.data?.[0]
  if (!album) return { code: 404, data: null }

  const artists = album.relationships?.artists?.data?.length
    ? album.relationships.artists.data.map(mapArtist)
    : [{ id: '', name: album.attributes?.artistName ?? '', picUrl: '', pluginId: '', sourceContext: {} }]

  const albumObj = mapAlbum(album, false)
  const tracks = await fetchAllPages(album.relationships?.tracks?.data ?? [], album.relationships?.tracks?.next)
  const songs = tracks.map((item) => mapTrack(item, albumObj, artists))

  return {
    code: 200,
    data: {
      id: albumObj.id,
      name: albumObj.name,
      picUrl: albumObj.picUrl,
      artists,
      type: albumObj.type,
      isExplicit: album.attributes?.contentRating === 'explicit',
      publishTime: albumObj.createTime,
      songs,
      size: songs.length,
      company: album.attributes?.recordLabel ?? '',
      subscribed: false,
      description: album.attributes?.copyright ?? '',
      pluginId: '',
      sourceContext: { id: albumObj.id }
    }
  }
}

async function handlePlaylist(id) {
  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/playlists/${id}`, {
    include: 'tracks',
    l: 'zh-Hans'
  })
  const playlist = data?.data?.[0]
  if (!playlist) return { code: 404, data: null }

  const tracks = await fetchAllPages(
    playlist.relationships?.tracks?.data ?? [],
    playlist.relationships?.tracks?.next
  )
  const playlistObj = mapPlaylist(playlist)
  const attrs = playlist.attributes ?? {}
  const mapped = tracks.map((item) => {
    const attrs2 = item.attributes ?? {}
    const album = {
      id: '',
      name: attrs2.albumName ?? '',
      picUrl: artworkUrl(attrs2.artwork),
      pluginId: '',
      _releaseDate: attrs2.releaseDate, sourceContext: {}
    }
    const artists = [
      { id: '', name: attrs2.artistName ?? '', picUrl: '', pluginId: '', sourceContext: {} }
    ]
    return mapTrack(item, album, artists)
  })

  return {
    code: 200,
    data: {
      id: playlistObj.id,
      name: playlistObj.name,
      subscribed: false,
      picUrl: playlistObj.picUrl,
      trackIds: mapped.map((t) => t.id),
      trackCount: mapped.length,
      updateTime: attrs.lastModifiedDate ? new Date(attrs.lastModifiedDate).getTime() : 0,
      description: attrs.description?.standard ?? attrs.description?.short ?? '',
      isPrivate: false,
      pluginId: '',
      tracks: mapped,
      copywriter: null,
      updateFrequency: null,
      creator: playlistObj.creator,
      specialPlaylistInfo: null,
      tags: [],
      sourceContext: { id: playlistObj.id }
    }
  }
}

async function handleArtistAlbums(id, offset) {
  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/artists/${id}/albums`, {
    limit: '50',
    offset,
    l: 'zh-Hans'
  })
  const mapped = (data?.data ?? [])
    .map((item) => mapAlbum(item, false))
    .sort((a, b) => (b.createTime || 0) - (a.createTime || 0))
  return {
    code: 200,
    data: mapped,
    sourceContext: { id, offset: Number(offset) + mapped.length }
  }
}

/** 艺人详情(amp-api 匿名:基础信息 + 流派;热门曲/相似艺人无匿名接口,置空) */
async function handleArtistDetail(id) {
  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/artists/${id}`, {
    l: 'zh-Hans'
  })
  const artist = data?.data?.[0]
  const attrs = artist?.attributes ?? {}
  if (!artist) return { code: 404, artist: null, songs: [], sourceContext: {} }
  return {
    code: 200,
    artist: {
      id: String(artist.id),
      name: attrs.name ?? '',
      picUrl: artworkUrl(attrs.artwork, 512, 'cc'),
      musicSize: -1,
      albumSize: -1,
      mvSize: -1,
      description: (attrs.genreNames ?? []).join(' · '),
      followed: false,
      pluginId: '',
      sourceContext: { id: String(artist.id) }
    },
    songs: [],
    sourceContext: { id: String(artist.id) }
  }
}

/** 艺人 MV 列表 */
async function handleArtistMVs(id, offset) {
  const data = await ampapi.ampJson(
    `/v1/catalog/${config.storefront}/artists/${id}/music-videos`,
    { limit: '50', offset, l: 'zh-Hans' }
  )
  const mapped = (data?.data ?? []).map((item) => {
    const attrs = item.attributes ?? {}
    return {
      id: String(item.id ?? ''),
      name: attrs.name ?? '',
      picUrl: artworkUrl(attrs.artwork, 512, 'cc'),
      publishTime: attrs.releaseDate ? new Date(attrs.releaseDate).getTime() : 0,
      pluginId: '',
      artists: [{ id: '', name: attrs.artistName ?? '', picUrl: '', pluginId: '', sourceContext: {} }],
      sourceContext: { id: String(item.id ?? '') }
    }
  })
  return {
    code: 200,
    data: mapped,
    sourceContext: { id, offset: Number(offset) + mapped.length }
  }
}

/** MV 详情(元数据;播放源为空——Apple MV 需 Widevine 链路,暂未接入) */
async function handleMvDetail(id) {
  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/music-videos/${id}`, {
    l: 'zh-Hans'
  })
  const mv = data?.data?.[0]
  const attrs = mv?.attributes ?? {}
  if (!mv) return { code: 404, data: null }
  return {
    code: 200,
    data: {
      id: String(mv.id),
      name: attrs.name ?? '',
      desc: attrs.description?.standard ?? attrs.description?.short ?? '',
      publishTime: attrs.releaseDate ? new Date(attrs.releaseDate).getTime() : 0,
      playCount: -1,
      subCount: -1,
      subed: false,
      likedCount: -1,
      liked: false,
      picUrl: artworkUrl(attrs.artwork, 512, 'cc'),
      sources: [],
      pluginId: '',
      artists: [{ id: '', name: attrs.artistName ?? '', picUrl: '', pluginId: '', sourceContext: {} }],
      sourceContext: { id: String(mv.id) }
    }
  }
}

/** 热门艺人(伪艺人榜):热门歌曲聚合 → 批量取艺人图(Apple 无匿名艺人榜接口) */async function handleTopArtists(limitStr) {
  const limit = Math.min(Number(limitStr) || 10, 30)
  const charts = await ampapi.ampJson(`/v1/catalog/${config.storefront}/charts`, {
    types: 'songs',
    limit: '100',
    l: 'zh-Hans'
  })
  const songs = charts?.results?.songs?.[0]?.data ?? []
  const counts = new Map()
  for (const s of songs) {
    const name = s.attributes?.artistName
    if (!name) continue
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  const names = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([n]) => n)
  if (!names.length) return { code: 200, data: [], sourceContext: {} }

  // 批量查艺人(id 未知,先按名字搜再合并 artwork;最多 limit 次查询,结果缓存由 ampJson 无)
  const artists = []
  for (const name of names) {
    try {
      const search = await ampapi.ampJson(`/v1/catalog/${config.storefront}/search`, {
        term: name,
        limit: '1',
        types: 'artists',
        l: 'zh-Hans'
      })
      const item = search?.results?.artists?.data?.[0]
      if (item) {
        artists.push({
          ...mapArtist(item),
          picUrl: artworkUrl(item.attributes?.artwork, 256, 'cc') || ''
        })
      }
    } catch {
      /* 单个失败跳过 */
    }
  }
  return { code: 200, data: artists, sourceContext: {} }
}

async function handleCharts(query) {
  const { types = 'songs,albums,playlists', limit = '30' } = query
  const data = await ampapi.ampJson(`/v1/catalog/${config.storefront}/charts`, {
    types,
    limit,
    l: 'zh-Hans'
  })
  const results = data?.results ?? {}
  const emptyArtist = { id: '', name: '', picUrl: '', pluginId: '', sourceContext: {} }
  return {
    code: 200,
    songs: (results.songs?.[0]?.data ?? []).map((item) => {
      const attrs = item.attributes ?? {}
      const album = {
        id: '',
        name: attrs.albumName ?? '',
        picUrl: artworkUrl(attrs.artwork),
        pluginId: '',
        _releaseDate: attrs.releaseDate, sourceContext: {}
      }
      return mapTrack(item, album, [{ ...emptyArtist, name: attrs.artistName ?? '' }])
    }),
    albums: (results.albums?.[0]?.data ?? []).map((item) => mapAlbum(item, false)),
    playlists: (results.playlists?.[0]?.data ?? []).map(mapPlaylist)
  }
}

async function handleLyrics(id) {
  // 1. wrapper-lite /lyrics(解密后端在线时最可靠)
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    const res = await fetch(
      `${config.liteServer}/lyrics?adamId=${encodeURIComponent(id)}&language=zh-Hans&syllable=0`,
      { signal: controller.signal }
    )
    clearTimeout(timer)
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const text = json?.data?.lyrics ?? json?.lyrics
      if (typeof text === 'string' && text.trim()) {
        const lines = parseLyricsText(text)
        if (lines.length) return { code: 200, data: lines }
      }
    }
  } catch {
    /* 回退 */
  }

  // 2. amp-api lyrics(TTML)
  try {
    const token = await ampapi.getAmpToken()
    const res = await fetch(
      `https://amp-api.music.apple.com/v1/catalog/${config.storefront}/songs/${id}/lyrics?l=zh-Hans`,
      { headers: { ...ampapi.AMP_HEADERS, Authorization: `Bearer ${token}` } }
    )
    if (res.ok) {
      const lines = parseLyricsText(await res.text())
      if (lines.length) return { code: 200, data: lines }
    }
  } catch {
    /* 忽略 */
  }

  return { code: 404, data: [] }
}

/**
 * songUrl(YesPlayMusic 版):无损档预检 + 返回本地流地址,供插件在宿主拉流前决定回退。
 *  - plan 预检(15s 上限,结果与 stream-live 共享 10 分钟缓存);
 *  - wrapper 就绪检查(全曲播放需要 per-song 密钥,语义与 handleStreamLive 一致);
 *  - 错误码:404 该曲目无 ALAC 变体/实流;503 wrapper 未就绪;502 其他失败。
 */
async function handleSongUrl(params) {
  const { id, maxRate } = params
  const t0 = Date.now()
  if (!id) return { code: 404, message: 'missing id' }
  // 无损档位上限(苹果音乐官方档位:无损 48000 / 高解析度无损 192000)
  const planSettings = { ...config, maxRate: Number.isFinite(Number(maxRate)) && Number(maxRate) > 0 ? Number(maxRate) : 0 }

  // 先查 wrapper:全曲 ALAC 需要 per-song 密钥模板,未就绪时不白做 plan 扫描,
  // 也让插件在宿主拉流前就能决定回退 AAC。
  const wrapper = await checkWrapper(config.liteServer)
  if (!wrapper.ok) {
    return { code: 503, message: `WRAPPER_DOWN:wrapper-lite 解密服务未运行(${config.liteServer})` }
  }
  if (!wrapper.ready) {
    return { code: 503, message: 'WRAPPER_LOGIN_REQUIRED:wrapper-lite 已运行但未登录 Apple Music 账号' }
  }

  let plan
  try {
    plan = await Promise.race([
      getLivePlan(id, planSettings),
      new Promise((_, reject) => setTimeout(() => reject(new Error('计划超时')), 15000))
    ])
  } catch (err) {
    const message = String(err?.message ?? err)
    const noLossless =
      message.startsWith('NO_LOSSLESS_VARIANT') || message.startsWith('STREAM_NOT_ALAC')
    console.warn(`[songUrl] 预检失败 ${id}: ${message}`)
    perfLog(`songUrl ${id} fail ${Date.now() - t0}ms ${message}`)
    return { code: noLossless ? 404 : 502, message }
  }

  const alacVariants = (plan.variants ?? []).filter((v) => (v.codecs ?? '').includes('alac'))
  const tier = plan.tierInfo
  const { buildMp4Head } = require('./mp4')
  const { head } = buildMp4Head(plan.initInfo, plan.samples)
  const totalSize = head.length + plan.totalPayload
  // 无档位探测时的位深兜底:alac 配置字节 5
  const cookieBits = plan.initInfo?.alacBitDepth || 0
  perfLog(
    `songUrl ${id} ok ${Date.now() - t0}ms codec=${plan.initInfo?.codec ?? 'alac'} ` +
    `fragments=${plan.fragments.length} size=${totalSize} maxRate=${planSettings.maxRate || 0} ` +
    `pickedRate=${tier?.sampleRate ?? plan.initInfo?.timescale ?? plan.initInfo?.sampleRate ?? 0} ` +
    `pickedBits=${tier?.bitDepth || cookieBits} capped=${tier?.capped ? 1 : 0} ` +
    `dur=${plan.samples.reduce((a, x) => a + (x.duration || 0), 0)} timescale=${plan.initInfo?.timescale ?? 0} frame=${plan.initInfo?.alacFrameLength ?? 0} ` +
    `alacVariants=[${alacVariants.map((v) => v.bandwidth).join(',')}] ` +
    `probed=[${(tier?.variantsProbed ?? []).map((p) => `${p.bandwidth}@${p.sampleRate}/${p.bitDepth}`).join('|')}]`
  )
  return {
    code: 200,
    url: `http://127.0.0.1:${config.port}${secretPrefix}/apple-music/stream-live?adamId=${encodeURIComponent(id)}`,
    codec: plan.initInfo?.codec ?? 'alac',
    size: totalSize
  }
}
/** 共享:带 Range 的本地文件流(stream 与 stream-live 回退共用) */
function serveLocalFile(req, res, file) {
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    sendJson(res, 404, { error: '文件不存在' })
    return
  }

  const range = req.headers.range
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    let start = 0
    let end = stat.size - 1
    if (match) {
      start = match[1] ? parseInt(match[1], 10) : start
      end = match[2] ? parseInt(match[2], 10) : end
    }
    const chunkSize = end - start + 1
    const stream = fs.createReadStream(file, { start, end })
    stream.on('error', () => stream.destroy())
    res.writeHead(206, {
      'Content-Type': 'audio/x-m4a',
      'Content-Length': String(chunkSize),
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Cache-Control': 'no-store'
    })
    stream.pipe(res)
    return
  }

  const stream = fs.createReadStream(file)
  stream.on('error', () => stream.destroy())
  res.writeHead(200, {
    'Content-Type': 'audio/x-m4a',
    'Content-Length': String(stat.size),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  })
  stream.pipe(res)
}

/** 流式计划缓存(adamId+quality),避免同一首歌并发/重复扫描 moof */
const livePlanCache = new Map()

function getLivePlan(adamId, settings = config) {
  const key = `${adamId}:${config.quality}:${settings.maxRate || 0}`
  if (!livePlanCache.has(key)) {
    const promise = loadFullPlan(adamId, settings).catch((err) => {
      livePlanCache.delete(key) // 失败不缓存
      throw err
    })
    livePlanCache.set(key, promise)
    // 简单 TTL:10 分钟后重新扫描(播放列表/CDN 可能轮换)
    setTimeout(() => {
      if (livePlanCache.get(key) === promise) livePlanCache.delete(key)
    }, 10 * 60 * 1000)
  }
  return livePlanCache.get(key)
}

/**
 * stream-live:真流式(边下边解边推)。
 * plan 失败 / 首段前失败 → 回退 amdl 整曲下载路径(serveLocalFile)。
 */
async function handleStreamLive(req, res, query) {
  const { adamId } = query
  if (!adamId) {
    sendJson(res, 400, { error: 'missing adamId' })
    return
  }

  const songUrl = `https://music.apple.com/${config.storefront}/song/${adamId}`

  // 主路径:stream-live(ALAC 无损直放 / aac 真流式);失败时该路由内部回退 amdl 下载
  const tStream = Date.now()
  let plan
  try {
    // plan 阶段给 15s 上限(播放列表 + moof 扫描)
    plan = await Promise.race([
      getLivePlan(adamId),
      new Promise((_, reject) => setTimeout(() => reject(new Error('计划超时')), 15000))
    ])
    perfLog(`stream ${adamId} plan-wait ${Date.now() - tStream}ms (cacheHit=${livePlanCache.has(`${adamId}:${config.quality}`)})`)
  } catch (err) {
    console.warn(`[stream-live] 计划失败 ${adamId},回退下载路径:`, err.message)
    try {
      const file = await ensureTrack(adamId, songUrl, config)
      serveLocalFile(req, res, file)
    } catch (err2) {
      console.error(`[stream-live] 回退下载也失败 ${adamId}:`, err2.message)
      sendJson(res, 502, { error: err2.message || '下载失败' })
    }
    return
  }

  // 首片段之后需要 per-song 密钥(wrapper-lite):plan 阶段预检,未就绪则直接失败,
  // 而不是流到一半才断(amdl 回退路径同样依赖 wrapper 密钥,无意义)。
  // 仅当请求区间越过首片段(prefetch 密钥覆盖区)时强制检查。
  const prefetchEnd = plan.fragments[0] ? plan.fragments[0].mdatLen : 0
  const rangeBeyondPrefetch = (() => {
    const range = req.headers.range
    if (!range) return true // 全曲请求必然越过首片段
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    if (!match) return true
    const end = match[2] ? parseInt(match[2], 10) : Infinity
    const { buildMp4Head } = require('./mp4')
    const { head } = buildMp4Head(plan.initInfo, plan.samples)
    return end >= head.length + prefetchEnd
  })()
  const needsWrapper =
    rangeBeyondPrefetch &&
    plan.fragments.some(
      (f) => f.keyUri && f.keyUri !== 'skd://itunes.apple.com/P000000000/s1/e1'
    )
  if (needsWrapper && !(await checkWrapperStatus())) {
    sendJson(res, 502, {
      error: '播放需要解密服务 wrapper-lite(per-song 密钥),当前不可达。请启动 wrapper 后重试。'
    })
    return
  }

  // Range:字节偏移 → 载荷内偏移(head 之外的部分由 head 补齐)
  const { head } = (() => {
    const { buildMp4Head } = require('./mp4')
    return buildMp4Head(plan.initInfo, plan.samples)
  })()
  const total = head.length + plan.totalPayload

  const range = req.headers.range
  let startPayload = 0
  let startAbs = 0
  let status = 200
  let contentRange = null
  let contentLength = total
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range)
    let start = 0
    let end = total - 1
    if (match) {
      start = match[1] ? parseInt(match[1], 10) : start
      end = match[2] ? parseInt(match[2], 10) : end
    }
    status = 206
    contentRange = `bytes ${start}-${end}/${total}`
    contentLength = end - start + 1
    startAbs = start
    startPayload = Math.max(0, start - head.length)
  }

  const headers = {
    'Content-Type': 'audio/x-m4a',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Content-Length': String(contentLength)
  }
  if (contentRange) {
    headers['Content-Range'] = contentRange
  }
  res.writeHead(status, headers)

  const ctx = { plan, adamId, settings: config }
  try {
    await streamLive(res, ctx, startPayload, startAbs, head.length)
    res.end()
  } catch (err) {
    console.error(`[stream-live] 流中断 ${adamId}:`, err.message)
    if (!res.writableEnded) res.destroy()
  }
}

async function handleStream(req, res, query) {
  const { adamId } = query
  if (!adamId) {
    sendJson(res, 400, { error: 'missing adamId' })
    return
  }

  let file = findCachedFile(adamId, config.cacheDir)
  if (!file) {
    const songUrl = `https://music.apple.com/${config.storefront}/song/${adamId}`
    const waitTimer = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('下载超时')), 15 * 60 * 1000)
    )
    try {
      file = await Promise.race([ensureTrack(adamId, songUrl, config), waitTimer])
    } catch (err) {
      console.error(`[stream] 等待失败 ${adamId}:`, err.message)
      sendJson(res, 404, { error: err.message || '下载失败' })
      return
    }
  }

  serveLocalFile(req, res, file)
}

// ---------------------------------------------------------------------------
// 服务入口
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${config.port}`)
  let { pathname } = url
  const query = Object.fromEntries(url.searchParams.entries())

  // 握手模式:所有路由要求 /{secret}/ 前缀(与 amhelper base 协议一致)
  if (secretPrefix) {
    if (!pathname.startsWith(secretPrefix + '/')) {
      sendJson(res, 404, { error: 'not found' })
      return
    }
    pathname = pathname.slice(secretPrefix.length)
  }

  // 请求日志(排查用)
  if (pathname.startsWith('/apple-music')) {
    const range = req.headers.range || ''
    // 握手模式下 stdout 只允许握手行(amhelper 协议),请求日志走 stderr;
    // 同时写 perfLog(实机留证:能看到宿主/libmpv 实际发出的 Range 序列)
    const reqLog = () => console.error(`[req] ${req.method} ${pathname}${range ? ' Range:' + range.slice(0, 40) : ''}`)
    reqLog()
    perfLog(`req ${req.method} ${pathname}${range ? ' Range:' + range.slice(0, 40) : ''}`)
  }

  try {
    // ---- 登录与后端管理(网页页 + API)----
    if (pathname === '/login') {
      const page = fs.readFileSync(path.join(__dirname, 'login-page.html'))
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(page)
      return
    }
    if (pathname === '/apple-music/login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}')
      if (!body.user || !body.pwd) {
        sendJson(res, 400, { code: 400, message: '缺少账号或密码' })
        return
      }
      try {
        const result = await startLogin(String(body.user), String(body.pwd), config)
        sendJson(res, 200, { code: 200, ...result })
      } catch (err) {
        sendJson(res, 409, { code: 409, message: err.message })
      }
      return
    }
    if (pathname === '/apple-music/login/code' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}')
      sendJson(res, 200, { code: 200, ...submitLoginCode(body.code) })
      return
    }
    if (pathname === '/apple-music/login/status') {
      sendJson(res, 200, { code: 200, session: loginStatus() })
      return
    }
    if (pathname === '/apple-music/login/cancel' && req.method === 'POST') {
      sendJson(res, 200, { code: 200, ...cancelLogin() })
      return
    }
    if (pathname === '/apple-music/logout' && req.method === 'POST') {
      sendJson(res, 200, { code: 200, ...(await logout(config)) })
      return
    }
  // 主路径:stream-live(ALAC 无损直放 / aac 真流式);失败时该路由内部回退 amdl 下载
    if (pathname === '/apple-music/wrapper/stop' && req.method === 'POST') {
      stopWrapper()
      sendJson(res, 200, { code: 200, stopped: true })
      return
    }
    if (pathname === '/apple-music/wrapper/start' && req.method === 'POST') {
      try {
        const result = await ensureWrapperRunning(config)
        sendJson(res, 200, { code: 200, status: result.status })
      } catch (err) {
        sendJson(res, 500, { code: 500, message: err.message })
      }
      return
    }

    if (pathname === '/' || pathname === '/apple-music') {
      const wrapperOk = await checkWrapperStatus()
      sendJson(res, 200, {
        service: 'apple-music-plugin-server',
        status: wrapperOk ? 'wrapper 可达' : 'wrapper 不可达',
        config: {
          port: config.port,
          amdlPath: config.amdlPath,
          amdlExists: fs.existsSync(config.amdlPath),
          liteServer: config.liteServer,
          quality: config.quality,
          cacheDir: config.cacheDir,
          storefront: config.storefront
        }
      })
      return
    }

    if (pathname === '/apple-music/status') {
      const problems = []
      if (!fs.existsSync(config.amdlPath)) problems.push('未找到 amdl 可执行文件(见 config.json 的 amdlPath)')

      const wrapper = await checkWrapper(config.liteServer)
      let wrapperState = 'ready'
      if (!wrapper.ok) {
        wrapperState = 'down'
        problems.push(`wrapper-lite 解密服务未运行(${config.liteServer})——播放需先部署并登录,见 docs/DEPLOYMENT.md`)
      } else if (!wrapper.ready) {
        wrapperState = 'login-required'
        problems.push('wrapper-lite 已运行但未登录 Apple Music 账号(需在登录页登录一次)')
      }

      // 状态映射(插件 systemPing 消费):
      //   login  = amdl 就绪 + wrapper 就绪(全功能)
      //   logout = wrapper 未运行或未登录(去登录页:可启动/登录)
      //   offline = sidecar 本身不可达(插件侧 catch 兜底,这里不会返回)
      const status = wrapperState === 'ready' && problems.length === 0 ? 'login' : 'logout'

      sendJson(res, 200, {
        code: 200,
        status,
        wrapperState,
        message: problems.join('; '),
        login: loginStatus()
      })
      return
    }

    if (pathname === '/apple-music/search') {
      sendJson(res, 200, await handleSearch(query))
      return
    }
    if (pathname === '/apple-music/songs') {
      // getTrackDetail:批量歌曲详情(按 ids 顺序返回)
      const ids = String(query.ids || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      if (!ids.length) {
        sendJson(res, 200, { code: 200, data: [] })
        return
      }
      const sf = config.storefront
      const emptyArtist = { id: '', name: '', picUrl: '', pluginId: '', sourceContext: {} }
      const data = []
      for (const id of ids) {
        try {
          const song = await ampapi.ampJson(`/v1/catalog/${sf}/songs/${id}`, {
            extend: 'extendedAssetUrls',
            l: 'zh-Hans'
          })
          const attrs = song?.data?.[0]?.attributes
          if (!attrs) continue
          const album = {
            id: '',
            name: attrs.albumName ?? '',
            picUrl: artworkUrl(attrs.artwork, 512, 'cc'),
            pluginId: '',
            _releaseDate: attrs.releaseDate, sourceContext: {}
          }
          data.push(
            mapTrack(song.data[0], album, [{ ...emptyArtist, name: attrs.artistName ?? '' }])
          )
        } catch {
          data.push(null) // 保持顺序占位
        }
      }
      sendJson(res, 200, { code: 200, data })
      return
    }
    if (pathname === '/apple-music/charts') {
      sendJson(res, 200, await handleCharts(query))
      return
    }
    if (pathname === '/apple-music/songUrl') {
      const params = req.method === 'POST'
        ? JSON.parse((await readBody(req)) || '{}')
        : query
      sendJson(res, 200, await handleSongUrl(params))
      return
    }
    if (pathname === '/apple-music/stream') {
      await handleStream(req, res, query)
      return
    }
    if (pathname === '/apple-music/stream-live') {
      await handleStreamLive(req, res, query)
      return
    }

    let match = pathname.match(/^\/apple-music\/albums\/([^/]+)$/)
    if (match) {
      sendJson(res, 200, await handleAlbum(match[1]))
      return
    }
    match = pathname.match(/^\/apple-music\/playlists\/([^/]+)$/)
    if (match) {
      sendJson(res, 200, await handlePlaylist(match[1]))
      return
    }
    match = pathname.match(/^\/apple-music\/artists\/([^/]+)\/albums$/)
    if (match) {
      sendJson(res, 200, await handleArtistAlbums(match[1], query.offset || '0'))
      return
    }
    match = pathname.match(/^\/apple-music\/artists\/([^/]+)\/music-videos$/)
    if (match) {
      sendJson(res, 200, await handleArtistMVs(match[1], query.offset || '0'))
      return
    }
    match = pathname.match(/^\/apple-music\/artists\/([^/]+)$/)
    if (match) {
      sendJson(res, 200, await handleArtistDetail(match[1]))
      return
    }
    if (pathname === '/apple-music/top-artists') {
      sendJson(res, 200, await handleTopArtists(query.limit || '10'))
      return
    }
    match = pathname.match(/^\/apple-music\/music-videos\/([^/]+)$/)
    if (match) {
      sendJson(res, 200, await handleMvDetail(match[1]))
      return
    }
    match = pathname.match(/^\/apple-music\/lyrics\/([^/]+)$/)
    if (match) {
      sendJson(res, 200, await handleLyrics(match[1]))
      return
    }

    sendJson(res, 404, { error: 'not found' })
  } catch (err) {
    console.error(`[server] ${pathname} 处理失败:`, err)
    sendJson(res, 500, { code: 500, error: err.message || 'internal error' })
  }
}

const HANDSHAKE = process.argv.includes('--handshake')
let secretPrefix = ''

/** 握手模式:读 stdin 首行 JSON 作为配置覆盖(3 秒超时) */
function readStdinConfig() {
  return new Promise((resolve) => {
    let buf = ''
    const timer = setTimeout(() => resolve(null), 3000)
    const onData = (chunk) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        cleanup()
        resolve(buf.slice(0, nl).trim())
      }
    }
    const onEnd = () => {
      cleanup()
      resolve(null)
    }
    const cleanup = () => {
      clearTimeout(timer)
      process.stdin.off('data', onData)
      process.stdin.off('end', onEnd)
    }
    process.stdin.on('data', onData)
    process.stdin.on('end', onEnd)
  })
}

async function bootstrap() {
  if (!HANDSHAKE) {
    loadConfig()
    return null
  }
  const line = await readStdinConfig()
  if (line) {
    try {
      config = { ...DEFAULT_CONFIG, ...JSON.parse(line) }
    } catch {
      /* 忽略非法配置行,用默认值 */
    }
  }
  if (!config.amdlPath) config.amdlPath = defaultAmdlPath()
  if (!config.cacheDir) config.cacheDir = defaultCacheDir()
  const secret = crypto.randomBytes(16).toString('hex')
  secretPrefix = `/${secret}`
  return secret
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[server] unhandled:', err)
    if (!res.headersSent) sendJson(res, 500, { error: err.message })
  })
})

void bootstrap().then((secret) => {
  const listenPort = HANDSHAKE ? 0 : config.port
  server.listen(listenPort, '127.0.0.1', () => {
    const port = server.address().port
    if (HANDSHAKE) {
      // 实际绑定端口回写 config:songUrl/stream-live 等路由按真实端口生成本地 URL
      config.port = port
      // 握手行:独占一行 JSON(与 amhelper 协议一致),之后不再向 stdout 输出
      console.log(JSON.stringify({ port, secret }))
    } else {
      console.log(`apple-music-plugin-server 已启动: http://127.0.0.1:${port}`)
      console.log(`  登录管理页: http://127.0.0.1:${port}/login`)
      console.log(`  amdl:      ${config.amdlPath}${fs.existsSync(config.amdlPath) ? '' : ' (不存在!)'}`)
      console.log(`  wrapper:   ${config.liteServer}`)
      console.log(`  cacheDir:  ${config.cacheDir}`)
      console.log(`  quality:   ${config.quality}  storefront: ${config.storefront}`)
    }
  })
  if (HANDSHAKE) {
    // 宿主释放(stdin EOF)即退出;保持 stdin 可读以便检测 EOF
    process.stdin.resume()
    process.stdin.on('end', () => {
      console.error('[server] stdin 关闭,宿主已释放,退出')
      stopWrapper()
      process.exit(0)
    })
  }
})

// 退出时清理 qemu 子进程
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`[server] 收到 ${signal},清理子进程后退出`)
    stopWrapper()
    process.exit(0)
  })
}
process.on('exit', () => stopWrapper())

// 应用托管模式:监视父进程(APP_PID),父进程消失(退出/崩溃/强杀)即自动退出
if (process.env.APP_PID) {
  const appPid = Number(process.env.APP_PID)
  setInterval(() => {
    try {
      process.kill(appPid, 0) // ESRCH = 父进程已不存在
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        console.log('[server] 宿主应用已退出,后端自动关闭')
        stopWrapper()
        process.exit(0)
      }
    }
  }, 5000).unref()
}
