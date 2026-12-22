/**
 * amdl v2.7 后端托管(0.1.18)。
 *
 * amdl 是纯 Go 进程内引擎(设备登录 + FairPlay SPC/CKC,零 QEMU/零 wrapper)。
 * 本模块以子进程方式托管 `amdl serve --listen 127.0.0.1:0`,从其 stdout 解析
 * 实际端口;API 绑回环、无认证(与 amhelper 同信任模型)。登录态与凭据全部
 * 存于 --db 数据目录(amdl 私有,权限 700/600),插件与 sidecar 不接触密码。
 *
 * 状态语义(与插件 wrapperState 对齐):
 *   ready            amdl 已启动且已登录(regions 非空)
 *   login-required   已启动但未登录 Apple ID
 *   down             amdl 未运行/不可达
 */
'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

/** 按平台解析 amdl 二进制(helper/amdl/ 下,后续按发布矩阵补齐) */
function amdlBinary(config) {
  const base = config.amdlDir || path.join(__dirname, '..', 'amdl')
  const name =
    process.platform === 'darwin'
      ? process.arch === 'arm64' ? 'amdl-darwin-arm64' : 'amdl-darwin-amd64'
      : process.platform === 'linux'
        ? process.arch === 'arm64' ? 'amdl-linux-arm64' : 'amdl-linux-amd64'
        : 'amdl-windows-amd64'
  const file = path.join(base, name + (process.platform === 'win32' ? '.exe' : ''))
  return fs.existsSync(file) ? file : null
}

/**
 * 启动 amdl serve,返回 { child, base, dataDir }。
 * 端口从 stdout 的 `addr=127.0.0.1:PORT` 行解析(15s 上限)。
 */
async function startAmdl(config) {
  const bin = config.amdlBinary || amdlBinary(config)
  if (!bin) {
    throw new Error('AMDL_BINARY_NOT_FOUND:未找到 amdl 二进制(helper/amdl/),当前平台未随包分发')
  }
  const dataDir = config.amdlDataDir || path.join(config.cacheDir || require('node:os').tmpdir(), 'amdl')
  fs.mkdirSync(dataDir, { recursive: true })
  // 0.1.19:--no-console 关闭 amdl 自带的全功能 Web 控制台(路由 /console/、/wasm/ 不挂;
  // 登录走 sidecar 自制极简登录页 → 转发 /api/v1/wrapper/login)
  const child = spawn(
    bin,
    ['serve', '--listen', '127.0.0.1:0', '--db', path.join(dataDir, 'amdl.db'), '--no-console'],
    { cwd: dataDir, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  child.stderr.on('data', () => {}) // 防止管道阻塞;日志不落盘
  const base = await new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('amdl 启动超时(15s)')), 15000)
    child.stdout.on('data', (d) => {
      buf += d
      const m = /addr=127\.0\.0\.1:(\d+)/.exec(buf)
      if (m) {
        clearTimeout(timer)
        resolve(`http://127.0.0.1:${m[1]}`)
      }
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`amdl 提前退出 code=${code}`))
    })
  })
  return { child, base, dataDir }
}

/** 探测 amdl 状态(与插件 wrapperState 语义对齐) */
async function amdlStatus(base, timeoutMs = 4000) {
  try {
    const res = await fetch(`${base}/api/v1/wrapper/status`, {
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!res.ok) return { state: 'down' }
    const body = await res.json().catch(() => null)
    return {
      state: body?.logged_in ? 'ready' : 'login-required',
      regions: Array.isArray(body?.regions) ? body.regions : [],
      ready: Boolean(body?.ready),
      loggedIn: Boolean(body?.logged_in),
      loginSupported: Boolean(body?.login_supported)
    }
  } catch {
    return { state: 'down' }
  }
}

/** 优雅停止(SIGTERM;amdl 自身 2ms 级 shutdown) */
function stopAmdl(state) {
  if (!state?.child) return
  try {
    state.child.kill('SIGTERM')
  } catch {
    /* 已退出 */
  }
}

module.exports = { amdlBinary, startAmdl, amdlStatus, stopAmdl }
