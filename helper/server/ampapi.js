/**
 * Apple Music 公开 amp-api 客户端(零凭据)。
 *
 * bearer token 从 music.apple.com 首页 JS 中正则抓取,与 amdl
 * internal/amp-api/token.go 同一手法;token 内存缓存 6 小时,
 * 401/403 时换新重试一次。
 */
'use strict'

let cachedToken = null
let tokenExpireAt = 0

// 测试/离线开发 seam(仅环境变量,生产不设置即走官方地址):
// AMSERVER_AMP_HOME    music.apple.com 首页(token 抓取源)
// AMSERVER_AMPAPI_BASE amp-api 基础地址(目录接口)
const AMP_HOME = process.env.AMSERVER_AMP_HOME || 'https://music.apple.com'
const AMP_API_BASE = process.env.AMSERVER_AMPAPI_BASE || 'https://amp-api.music.apple.com'

const AMP_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
  Origin: 'https://music.apple.com'
}

async function getAmpToken() {
  if (cachedToken && Date.now() < tokenExpireAt) return cachedToken

  const home = await fetch(AMP_HOME)
  if (!home.ok) throw new Error('AMPAPI_HOME_FAILED')
  const html = await home.text()
  const jsPath = html.match(/\/assets\/index~[^/]+\.js/)?.[0]
  if (!jsPath) throw new Error('AMPAPI_JS_NOT_FOUND')

  const jsRes = await fetch(`${AMP_HOME}${jsPath}`)
  if (!jsRes.ok) throw new Error('AMPAPI_JS_FAILED')
  const js = await jsRes.text()
  const token = js.match(/eyJ[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+\.[A-Za-z0-9-_=]+/)?.[0]
  if (!token) throw new Error('AMPAPI_TOKEN_NOT_FOUND')

  cachedToken = token
  tokenExpireAt = Date.now() + 6 * 60 * 60 * 1000
  return token
}

async function ampJson(pathname, query = {}, isRetry = false) {
  const token = await getAmpToken()
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) qs.set(key, value)
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  const res = await fetch(`${AMP_API_BASE}${pathname}${suffix}`, {
    headers: { ...AMP_HEADERS, Authorization: `Bearer ${token}` }
  })

  if ((res.status === 401 || res.status === 403) && !isRetry) {
    cachedToken = null
    return ampJson(pathname, query, true)
  }
  if (!res.ok) throw new Error(`AMPAPI_HTTP_${res.status}`)
  return res.json()
}

module.exports = { getAmpToken, ampJson, AMP_HEADERS }
