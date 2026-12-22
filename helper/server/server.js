/**
 * amserver(0.1.18):在线 ALAC 的 amdl 流式后端(无 wrapper/QEMU/temari)。
 *
 * 播放链路: amdl resolve(CDN 直连清单 + 分段 + FairPlay 明文 key/iv)
 *   → stream-amdl 逐样本 AES-128-CBC 解密 → 渐进式 MP4(Range/seek)。
 *
 * 路由(握手模式下全部带 /{secret}/ 前缀):
 *   GET  /apple-music/status          综合状态(amdlState / amdlUrl)
 *   GET  /apple-music/amdl/status     amdl 后端状态:ready / login-required / down
 *   POST /apple-music/amdl/songUrl    预检(resolve + 全曲计划)→ 流 URL + size
 *   POST /apple-music/amdl/probe      档位自检:仅 resolve(不拉分段)→ 实际档位参数
 *   GET  /apple-music/amdl/token      amdl 的 media-user-token(一次登录用,不写日志)
 *   GET  /apple-music/amdl/account    账号连接检查(登录页用):amdl token → amp-api /v1/me/storefront
 *   POST /apple-music/amdl/logout     登出联动:登出 amdl 默认账号
 *   GET  /apple-music/stream-amdl     渐进式 MP4 流(Range/206)
 *
 * 生命周期(与 amhelper 协议一致):
 *   node server.js --handshake ← stdin 首行 JSON 配置;stdout 首行握手 {port, secret};
 *   stdin EOF(宿主释放)即退出;amdl 子进程惰性拉起并随退出清理。
 */
'use strict'

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const os = require('node:os')
const { URL } = require('node:url')
const { startAmdl, amdlStatus, stopAmdl } = require('./amdl-manager')
const { loadAmdlPlan, streamAmdl } = require('./stream-amdl')
const { buildMp4Head } = require('./mp4')

const APPLE_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15'
const CONFIG_PATH = path.join(__dirname, 'config.json')
const CONFIG_EXAMPLE_PATH = path.join(__dirname, 'config.example.json')

const DEFAULT_CONFIG = {
  port: 41831,
  cacheDir: '',
  storefront: 'cn'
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
}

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

/** 性能/运行留证日志:追加到插件私有 cacheDir;失败不影响服务 */
function perfLog(line) {
  try {
    const dir = config.cacheDir || path.join(os.tmpdir(), 'amserver')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(
      path.join(dir, 'sidecar.log'),
      `[${new Date().toISOString()}] ${line}\n`
    )
  } catch {
    /* 日志失败不影响播放 */
  }
}

// ---------------------------------------------------------------------------
// amdl 后端托管(惰性拉起)
// ---------------------------------------------------------------------------

let amdl = undefined // amdl 托管状态 { child, base, status }
let amdlStartPromise = null
const amdlPlanCache = new Map()

function getAmdlPlan(adamId, level) {
  const key = `${adamId}:${level}`
  if (!amdlPlanCache.has(key)) {
    const promise = loadAmdlPlan(amdl.base, adamId, level).catch((err) => {
      amdlPlanCache.delete(key)
      throw err
    })
    amdlPlanCache.set(key, promise)
    setTimeout(() => {
      if (amdlPlanCache.get(key) === promise) amdlPlanCache.delete(key)
    }, 10 * 60 * 1000)
  }
  return amdlPlanCache.get(key)
}

/** 实时刷新 amdl 状态(登录/登出后立即生效;避免拉起时的快照过期) */
async function refreshAmdlStatus(a) {
  if (a && a.base) a.status = await amdlStatus(a.base)
  return a
}

/** 惰性拉起 amdl(首次使用时;失败后下次重试;崩溃后 child exit 清态) */
async function ensureAmdl() {
  if (amdl) return amdl
  // 测试/开发 seam:config.amdlBase 直接指向外部 amdl 后端(跳过进程托管)
  if (config.amdlBase) {
    const status = await amdlStatus(config.amdlBase)
    amdl = { base: config.amdlBase, status, child: null }
    return amdl
  }
  if (!amdlStartPromise) {
    amdlStartPromise = (async () => {
      const started = await startAmdl(config)
      amdl = { ...started, status: await amdlStatus(started.base) }
      started.child.on('exit', () => {
        amdl = undefined
        amdlStartPromise = null
      })
      console.error(`[amdl] 已启动 ${started.base} state=${amdl.status.state}`)
      return amdl
    })().catch((err) => {
      console.error(`[amdl] 启动失败(平台未分发/环境问题): ${err.message}`)
      amdlStartPromise = null
      return null
    })
  }
  return amdlStartPromise
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

const HANDSHAKE = process.argv.includes('--handshake')
let secretPrefix = ''

/** 极简登录页:登录/2FA 转发到 amdl 的 wrapper 登录 API(密码/验证码只在内存中,不落盘、不写日志) */
async function handleAmdlLogin(req, res, twoStep) {
  let body
  try {
    body = JSON.parse((await readBody(req)) || '{}')
  } catch {
    sendJson(res, 400, { error: { code: 'invalid_request', message: 'invalid JSON body' } })
    return
  }
  const a = await ensureAmdl()
  if (!a) {
    sendJson(res, 503, { error: { code: 'amdl_unavailable', message: 'amdl backend is not available' } })
    return
  }
  try {
    let target
    let payload
    if (!twoStep) {
      const username = String(body.username ?? '').trim()
      const password = String(body.password ?? '')
      if (!username || !password.trim()) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'username and password are required' } })
        return
      }
      target = `${a.base}/api/v1/wrapper/login`
      payload = { username, password }
    } else {
      const loginId = String(body.login_id ?? '').trim()
      const code = String(body.code ?? '').trim()
      if (!loginId || !code) {
        sendJson(res, 400, { error: { code: 'invalid_request', message: 'login_id and code are required' } })
        return
      }
      target = `${a.base}/api/v1/wrapper/login/${encodeURIComponent(loginId)}/2fa`
      payload = { two_step_code: code }
    }
    const r = await fetch(target, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(600000)
    })
    const out = await r.json().catch(() => null)
    perfLog(`amdlLogin${twoStep ? '2fa' : ''} ${r.status} ${out?.status ?? out?.error?.code ?? ''}`)
    if (out) sendJson(res, r.status, out)
    else sendJson(res, 502, { error: { code: 'amdl_bad_response', message: 'amdl returned an unreadable response' } })
    if (r.ok) {
      try { await refreshAmdlStatus(a) } catch { /* 状态下次请求仍会刷新 */ }
    }
  } catch (err) {
    sendJson(res, 502, { error: { code: 'amdl_login_failed', message: String(err?.message ?? err) } })
  }
}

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

  // 请求日志(排查用):握手模式下 stdout 只允许握手行,日志走 stderr + perfLog
  if (pathname.startsWith('/apple-music')) {
    const range = req.headers.range || ''
    console.error(`[req] ${req.method} ${pathname}${range ? ' Range:' + range.slice(0, 40) : ''}`)
    perfLog(`req ${req.method} ${pathname}${range ? ' Range:' + range.slice(0, 40) : ''}`)
  }

  try {
    if (pathname === '/login' && req.method === 'GET') {
      // 0.1.19:极简登录页(取代 amdl 自带 Web 控制台;内联资源 + CSP)
      try {
        const page = fs.readFileSync(path.join(__dirname, 'login-page.html'))
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'"
        })
        res.end(page)
      } catch (err) {
        sendJson(res, 500, { error: err.message })
      }
      return
    }

    if (pathname === '/apple-music/amdl/login' && req.method === 'POST') {
      await handleAmdlLogin(req, res, false)
      return
    }
    if (pathname === '/apple-music/amdl/login/2fa' && req.method === 'POST') {
      await handleAmdlLogin(req, res, true)
      return
    }

    if (pathname === '/' || pathname === '/apple-music') {
      const a = await ensureAmdl()
      sendJson(res, 200, {
        service: 'apple-music-plugin-server',
        amdlState: a?.status?.state ?? 'down',
        amdlUrl: a?.base ?? null,
        config: { port: config.port, cacheDir: config.cacheDir, storefront: config.storefront }
      })
      return
    }

    if (pathname === '/apple-music/amdl/status') {
      // amdl 后端状态:ready / login-required / down(每次实时刷新)
      const a = await refreshAmdlStatus(await ensureAmdl())
      sendJson(res, 200, {
        code: 200,
        state: a?.status?.state ?? 'down',
        regions: a?.status?.regions ?? [],
        loginSupported: a?.status?.loginSupported ?? false,
        amdlUrl: a?.base ?? null,
        tier: config.audioPolicy || '',
        language: config.language || ''
      })
      return
    }

    if (pathname === '/apple-music/amdl/songUrl' && req.method === 'POST') {
      // 预检:resolve + 全曲计划;未登录/不可用时给插件明确回退信号
      const params = JSON.parse((await readBody(req)) || '{}')
      const { id, maxRate } = params
      if (!id) { sendJson(res, 200, { code: 404, message: 'missing id' }); return }
      const a = await refreshAmdlStatus(await ensureAmdl())
      const t0 = Date.now()
      if (!a || a.status?.state === 'down') {
        perfLog(`amdlSongUrl ${id} fail ${Date.now() - t0}ms AMDL_UNAVAILABLE`)
        sendJson(res, 200, { code: 503, message: 'AMDL_UNAVAILABLE:amdl 后端不可用(未随包分发或启动失败)' })
        return
      }
      if (a.status?.state === 'login-required') {
        perfLog(`amdlSongUrl ${id} fail ${Date.now() - t0}ms AMDL_LOGIN_REQUIRED`)
        sendJson(res, 200, { code: 503, message: 'AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID' })
        return
      }
      const level = Number(maxRate) >= 192000 ? 'hires' : 'lossless'
      try {
        const plan = await Promise.race([
          getAmdlPlan(String(id), level),
          new Promise((_, reject) => setTimeout(() => reject(new Error('计划超时')), 15000))
        ])
        const { head } = buildMp4Head(plan.initInfo, plan.samples)
        const totalSize = head.length + plan.totalPayload
        perfLog(
          `amdlSongUrl ${id} ok ${Date.now() - t0}ms level=${level} codec=${plan.meta.codec ?? '?'} ` +
          `rate=${plan.meta.sampleRate ?? 0} bits=${plan.meta.bitDepth ?? 0} ` +
          `q=${plan.meta.quality ?? '?'} req=${plan.meta.requestedQuality ?? '?'} ` +
          `fallback=${plan.meta.fallbackReason ?? ''} size=${totalSize} fragments=${plan.fragments.length}`
        )
        sendJson(res, 200, {
          code: 200,
          url: `http://127.0.0.1:${config.port}${secretPrefix}/apple-music/stream-amdl?adamId=${encodeURIComponent(id)}&level=${level}`,
          codec: plan.initInfo?.codec ?? 'alac',
          size: totalSize
        })
      } catch (err) {
        perfLog(`amdlSongUrl ${id} fail ${Date.now() - t0}ms ${err.message}`)
        sendJson(res, 200, { code: 502, message: String(err?.message ?? err) })
      }
      return
    }

    if (pathname === '/apple-music/amdl/account') {
      // 登录页「账号连接」检查:用 amdl 的 media-user-token 调 amp-api /v1/me/storefront
      // (与插件 testConnection 的账号连通检查等价;令牌不写日志)
      const a = await refreshAmdlStatus(await ensureAmdl())
      const t0 = Date.now()
      if (!a || a.status?.state === 'down') {
        sendJson(res, 200, { code: 503, message: 'AMDL_UNAVAILABLE:amdl 后端不可用(未随包分发或启动失败)' })
        return
      }
      if (a.status?.state === 'login-required') {
        sendJson(res, 200, { code: 503, message: 'AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID' })
        return
      }
      const dev = config.developerToken || ''
      if (!dev) {
        perfLog(`amdlAccount fail ${Date.now() - t0}ms AMDL_NO_DEV_TOKEN`)
        sendJson(res, 200, { code: 503, message: 'AMDL_NO_DEV_TOKEN:缺少 Apple Music 开发者令牌' })
        return
      }
      try {
        const tr = await fetch(`${a.base}/api/v1/amdl/media-user-token`, { signal: AbortSignal.timeout(10000) })
        const tj = await tr.json().catch(() => null)
        if (!tr.ok || !tj?.token) {
          perfLog(`amdlAccount fail ${Date.now() - t0}ms token ${tr.status}`)
          sendJson(res, 200, { code: 502, message: tj?.error?.message || 'token unavailable' })
          return
        }
        const ampApi = config.ampApiBase || 'https://amp-api.music.apple.com'
        const r = await fetch(`${ampApi}/v1/me/storefront`, {
          headers: {
            Authorization: `Bearer ${dev}`,
            Origin: 'https://music.apple.com',
            Referer: 'https://music.apple.com/',
            'User-Agent': APPLE_USER_AGENT,
            Accept: 'application/json',
            'media-user-token': tj.token
          },
          signal: AbortSignal.timeout(10000)
        })
        const body = await r.json().catch(() => null)
        if (r.ok) {
          const storefront = body?.data?.[0]?.id ?? ''
          perfLog(`amdlAccount ok ${Date.now() - t0}ms storefront=${storefront}`)
          sendJson(res, 200, { code: 200, storefront })
        } else {
          perfLog(`amdlAccount fail ${Date.now() - t0}ms http=${r.status}`)
          sendJson(res, 200, { code: r.status, message: 'HTTP ' + r.status })
        }
      } catch (err) {
        perfLog(`amdlAccount fail ${Date.now() - t0}ms ${err.message}`)
        sendJson(res, 200, { code: 502, message: String(err?.message ?? err) })
      }
      return
    }

    if (pathname === '/apple-music/amdl/token' && req.method === 'GET') {
      // B2 一次登录:转发 amdl 的 media-user-token(供插件把 amdl 登录复用为账号会话)。
      // 令牌值只在响应体里返回,不写日志。
      const a = await refreshAmdlStatus(await ensureAmdl())
      if (!a || a.status?.state === 'down') {
        sendJson(res, 200, { code: 503, message: 'AMDL_UNAVAILABLE:amdl 后端不可用(未随包分发或启动失败)' })
        return
      }
      if (a.status?.state === 'login-required') {
        sendJson(res, 200, { code: 503, message: 'AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID' })
        return
      }
      try {
        const r = await fetch(`${a.base}/api/v1/amdl/media-user-token`, {
          signal: AbortSignal.timeout(10000)
        })
        const body = await r.json().catch(() => null)
        if (r.ok && body?.token) {
          perfLog(`amdlToken ok account=${body.account ?? ''} region=${body.region ?? ''}`)
          sendJson(res, 200, {
            code: 200,
            token: body.token,
            account: body.account ?? '',
            region: body.region ?? '',
            source: body.source ?? ''
          })
        } else {
          perfLog(`amdlToken fail ${r.status} ${body?.error?.code ?? ''}`)
          sendJson(res, 200, { code: r.status || 502, message: body?.error?.message ?? 'token unavailable' })
        }
      } catch (err) {
        perfLog(`amdlToken fail ${err.message}`)
        sendJson(res, 200, { code: 502, message: String(err?.message ?? err) })
      }
      return
    }

    if (pathname === '/apple-music/amdl/logout' && req.method === 'POST') {
      // B2 登出联动:插件 signOut 时同时登出 amdl(默认账号,或 body.account)
      const a = await refreshAmdlStatus(await ensureAmdl())
      if (!a || a.status?.state !== 'ready') {
        sendJson(res, 200, { code: 200, ok: true, skipped: true })
        return
      }
      try {
        let body = {}
        try {
          body = JSON.parse((await readBody(req)) || '{}')
        } catch {
          /* 空 body 容忍 */
        }
        let accountId = String(body.account ?? '').trim()
        if (!accountId) {
          const listRes = await fetch(`${a.base}/api/v1/accounts`, {
            signal: AbortSignal.timeout(5000)
          }).catch(() => null)
          const listBody = listRes ? await listRes.json().catch(() => null) : null
          const list = Array.isArray(listBody?.accounts) ? listBody.accounts : []
          const def = list.find((x) => x && x.default) ?? list[0]
          accountId = def?.id ?? ''
        }
        if (!accountId) {
          perfLog('amdlLogout skipped (no account)')
          sendJson(res, 200, { code: 200, ok: true, skipped: true })
          return
        }
        const r = await fetch(`${a.base}/api/v1/wrapper/logout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ account_id: accountId }),
          signal: AbortSignal.timeout(10000)
        })
        const out = await r.json().catch(() => null)
        await refreshAmdlStatus(a)
        perfLog(`amdlLogout ${r.status} account=${accountId}`)
        sendJson(res, 200, { code: r.ok ? 200 : r.status, message: out?.error?.message })
      } catch (err) {
        perfLog(`amdlLogout fail ${err.message}`)
        sendJson(res, 200, { code: 502, message: String(err?.message ?? err) })
      }
      return
    }

    if (pathname === '/apple-music/amdl/probe' && req.method === 'POST') {
      // B1.5 音质档位自检:只调 amdl resolve(不拉分段/不做 moof 扫描),快速返回实际档位参数
      let params
      try {
        params = JSON.parse((await readBody(req)) || '{}')
      } catch {
        sendJson(res, 200, { code: 400, message: 'invalid JSON body' })
        return
      }
      const { id, maxRate } = params
      if (!id) { sendJson(res, 200, { code: 404, message: 'missing id' }); return }
      const a = await refreshAmdlStatus(await ensureAmdl())
      const t0 = Date.now()
      if (!a || a.status?.state === 'down') {
        perfLog(`amdlProbe ${id} fail ${Date.now() - t0}ms AMDL_UNAVAILABLE`)
        sendJson(res, 200, { code: 503, message: 'AMDL_UNAVAILABLE:amdl 后端不可用(未随包分发或启动失败)' })
        return
      }
      if (a.status?.state === 'login-required') {
        perfLog(`amdlProbe ${id} fail ${Date.now() - t0}ms AMDL_LOGIN_REQUIRED`)
        sendJson(res, 200, { code: 503, message: 'AMDL_LOGIN_REQUIRED:amdl 未登录 Apple ID' })
        return
      }
      const level = Number(maxRate) >= 192000 ? 'hires' : 'lossless'
      try {
        const r = await fetch(`${a.base}/api/v1/rpc/player`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'resolve', params: { song_id: String(id), level } }),
          signal: AbortSignal.timeout(8000)
        })
        const body = await r.json().catch(() => null)
        if (!r.ok || body?.error) {
          const message = `AMDL_RESOLVE_${body?.error?.code ?? r.status}:${body?.error?.message ?? ''}`
          perfLog(`amdlProbe ${id} fail ${Date.now() - t0}ms ${message}`)
          sendJson(res, 200, { code: 502, message })
          return
        }
        const x = body?.result ?? {}
        perfLog(
          `amdlProbe ${id} ok ${Date.now() - t0}ms level=${level} codec=${x.codec ?? '?'} ` +
          `rate=${x.sample_rate ?? 0} bits=${x.bit_depth ?? 0} q=${x.quality ?? '?'} fallback=${x.fallback_reason ?? ''}`
        )
        sendJson(res, 200, {
          code: 200,
          codec: x.codec ?? '',
          rate: x.sample_rate ?? 0,
          bits: x.bit_depth ?? 0,
          quality: x.quality ?? '',
          requested: x.requested_quality ?? '',
          fallback: x.fallback_reason ?? ''
        })
      } catch (err) {
        perfLog(`amdlProbe ${id} fail ${Date.now() - t0}ms ${err.message}`)
        sendJson(res, 200, { code: 502, message: String(err?.message ?? err) })
      }
      return
    }

    if (pathname === '/apple-music/stream-amdl' && req.method === 'GET') {
      // 渐进式服务:Range/seek 语义与 0.1.17 stream-live 一致
      const { adamId, level = 'lossless' } = query
      if (!adamId) { sendJson(res, 400, { error: 'missing adamId' }); return }
      try {
        const plan = await getAmdlPlan(String(adamId), level)
        const { head } = buildMp4Head(plan.initInfo, plan.samples)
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
        if (contentRange) headers['Content-Range'] = contentRange
        res.writeHead(status, headers)
        await streamAmdl(res, plan, startPayload, startAbs, head.length)
        res.end()
      } catch (err) {
        console.error(`[stream-amdl] 失败 ${adamId}: ${err.message}`)
        if (!res.headersSent) sendJson(res, 502, { error: err.message })
        else res.destroy()
      }
      return
    }

    if (pathname === '/apple-music/status') {
      // 综合状态(插件 losslessStatus / testConnection 消费):
      //   amdlState: ready / login-required / down(每次实时刷新)
      const a = await refreshAmdlStatus(await ensureAmdl())
      const amdlState = a?.status?.state ?? 'down'
      sendJson(res, 200, {
        code: 200,
        status: amdlState === 'ready' ? 'login' : 'logout',
        amdlState,
        amdlUrl: a?.base ?? null
      })
      return
    }

    sendJson(res, 404, { error: 'not found' })
  } catch (err) {
    console.error('[server] unhandled:', err)
    if (!res.headersSent) sendJson(res, 500, { error: err.message })
  }
}

// ---------------------------------------------------------------------------
// 服务入口
// ---------------------------------------------------------------------------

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
      console.log(`apple-music-plugin-server(amdl 路线)已启动: http://127.0.0.1:${port}`)
      console.log(`  cacheDir: ${config.cacheDir}  storefront: ${config.storefront}`)
    }
  })
  if (HANDSHAKE) {
    // 宿主释放(stdin EOF)即退出;保持 stdin 可读以便检测 EOF
    process.stdin.resume()
    process.stdin.on('end', () => {
      console.error('[server] stdin 关闭,宿主已释放,退出')
      stopAmdl(amdl)
      process.exit(0)
    })
  }
})

// 退出时清理 amdl 子进程
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.error(`[server] 收到 ${signal},清理子进程后退出`)
    stopAmdl(amdl)
    process.exit(0)
  })
}
process.on('exit', () => stopAmdl(amdl))

// 应用托管模式:监视父进程(APP_PID),父进程消失(退出/崩溃/强杀)即自动退出
if (process.env.APP_PID) {
  const appPid = Number(process.env.APP_PID)
  setInterval(() => {
    try {
      process.kill(appPid, 0) // ESRCH = 父进程已不存在
    } catch (err) {
      if (err && err.code === 'ESRCH') {
        console.log('[server] 宿主应用已退出,后端自动关闭')
        stopAmdl(amdl)
        process.exit(0)
      }
    }
  }, 5000).unref()
}
