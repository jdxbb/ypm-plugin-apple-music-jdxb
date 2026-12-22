/**
 * wrapper-lite(QEMU 启动器)生命周期管理与一次性登录编排。
 *
 * 设计(见 docs/LOGIN.md):
 * - wrapper-lite 无 HTTP 登录接口;登录在 guest 首次启动时以
 *   `wrapper-lite-qemu --login user:pass --code-from-file --base-dir <dir>` 完成:
 *   2FA 码由进程读 <base-dir>/data/2fa.txt(设备推送路径则无需码,直接完成)
 * - 登录成功后 guest 持久化会话,之后常驻启动无需凭据
 * - 凭据一次性传递(命令行),登录完成后不落盘;sidecar 不保存密码
 * - 登录并发互斥;登录中禁止服务模式启动
 *
 * 状态机:stopped | starting | ready | login-required | logging-in
 */
'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { findCachedFile } = require('./amdl')

const STATUS_TIMEOUT = 2500
const SERVICE_START_TIMEOUT = 90 * 1000 // 常驻实例启动(guest 引导)上限
const LOGIN_FLOW_TIMEOUT = 6 * 60 * 1000 // 一次性登录流程上限(等设备确认)

let serviceChild = null // 常驻 qemu 进程
let loginChild = null // 一次性登录进程
let loginSession = null // { id, user, startedAt, phase }
let loginSeq = 0

function resolveConfig(config) {
  return {
    liteServer: config.liteServer || 'http://127.0.0.1:12340',
    qemuBin:
      config.qemuBin ||
      process.env.WRAPPER_QEMU_BIN ||
      autoFindQemuBin(),
    baseDir:
      config.wrapperBaseDir ||
      process.env.WRAPPER_BASE_DIR ||
      path.join(__dirname, 'qemu-data')
  }
}

/** 自动寻找 wrapper-lite-qemu:同目录辅助项目 / PATH */
function autoFindQemuBin() {
  const candidates = [
    path.join(__dirname, '..', 'wrapper', 'wrapper-lite-qemu'),
    path.join(__dirname, '..', 'applemusicdecrypt', 'wrapper-lite-qemu'),
    path.join(__dirname, 'wrapper-lite-qemu')
  ]
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
  }
  return 'wrapper-lite-qemu' // 依赖 PATH
}

/** HTTP 探测 wrapper 是否就绪(返回 regions 即已登录/可用) */
async function checkWrapper(liteServer, timeout = STATUS_TIMEOUT) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    const res = await fetch(`${liteServer}/status`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return { ok: false }
    const json = await res.json().catch(() => null)
    const data = json?.data ?? json
    const regions = data?.regions
    const ready = Array.isArray(regions) && regions.length > 0
    return { ok: true, ready }
  } catch {
    return { ok: false, ready: false }
  }
}

async function waitFor(cond, timeout, interval = 1500, label = '') {
  const start = Date.now()
  for (;;) {
    const result = await cond()
    if (result) return true
    if (Date.now() - start > timeout) {
      throw new Error(`等待超时${label ? ': ' + label : ''}`)
    }
    await new Promise((r) => setTimeout(r, interval))
  }
}

function killChild(child) {
  if (!child) return
  try {
    child.kill('SIGTERM')
  } catch {
    /* 已退出 */
  }
}

/** 确保常驻 wrapper 在跑(已就绪则不动,否则拉起) */
async function ensureWrapperRunning(config) {
  const wc = resolveConfig(config)

  if (loginChild || loginSession) {
    throw new Error('登录进行中,请先完成或取消登录')
  }

  const current = await checkWrapper(wc.liteServer)
  if (current.ok && current.ready) return { status: 'ready' }

  if (!serviceChild || serviceChild.exitCode !== null) {
    if (!fs.existsSync(wc.qemuBin)) {
      throw new Error(`未找到 wrapper-lite-qemu(${wc.qemuBin})。请先部署解密后端(见 docs/DEPLOYMENT.md)`)
    }
    fs.mkdirSync(wc.baseDir, { recursive: true })
    console.log(`[wrapper] 启动常驻实例: ${wc.qemuBin}`)
    serviceChild = spawn(wc.qemuBin, ['--base-dir', wc.baseDir, '--port', String(portOf(wc.liteServer))], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    serviceChild.on('error', (err) => {
      console.error(`[wrapper] 常驻实例启动失败: ${err.message}`)
      serviceChild = null
    })
    serviceChild.stdout?.on('data', (d) => console.log('[wrapper]', d.toString().trim()))
    serviceChild.stderr?.on('data', (d) => console.log('[wrapper]', d.toString().trim()))
    serviceChild.on('exit', () => {
      console.log('[wrapper] 常驻实例已退出')
      serviceChild = null
    })
  }

  await waitFor(
    async () => {
      const s = await checkWrapper(wc.liteServer)
      return s.ok
    },
    SERVICE_START_TIMEOUT,
    2000,
    '常驻实例就绪'
  )
  const after = await checkWrapper(wc.liteServer)
  return { status: after.ready ? 'ready' : 'login-required' }
}

function portOf(liteServer) {
  try {
    return new URL(liteServer).port || '12340'
  } catch {
    return '12340'
  }
}

/** 停止 wrapper(sidecar 退出时调用) */
function stopWrapper() {
  killChild(loginChild)
  killChild(serviceChild)
  loginChild = null
  serviceChild = null
}

/**
 * 发起一次性登录(不阻塞,返回会话 id)。
 * 流程:kill 现进程 → 以 --login 启动 → 等待:
 *   - 设备推送路径:guest 自行完成登录 → /status 出现 regions → 完成
 *   - 短信码路径:调用方收到「等待验证」后提交 6 位码 → 写入 2fa.txt → 同上
 */
async function startLogin(user, pwd, config) {
  const wc = resolveConfig(config)
  if (loginSession) throw new Error('已有登录流程进行中')

  if (!fs.existsSync(wc.qemuBin)) {
    throw new Error(`未找到 wrapper-lite-qemu(${wc.qemuBin})。请先部署解密后端(见 docs/DEPLOYMENT.md)`)
  }

  // 先确认是否已经登录
  const current = await checkWrapper(wc.liteServer)
  if (current.ok && current.ready) {
    return { id: 'already', phase: 'success', alreadyLoggedIn: true }
  }

  // 清理旧进程与旧码文件
  killChild(loginChild)
  killChild(serviceChild)
  loginChild = null
  serviceChild = null

  const baseDir = wc.baseDir
  const dataDir = path.join(baseDir, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const twoFaFile = path.join(dataDir, '2fa.txt')
  try {
    fs.unlinkSync(twoFaFile)
  } catch {
    /* 不存在 */
  }

  const id = `login-${++loginSeq}`
  loginSession = {
    id,
    user,
    startedAt: Date.now(),
    phase: 'waiting-device', // 设备推送等待;收到码则转 waiting-code→success
    twoFaFile,
    dataDir,
    stdin: null
  }

  // 注意:凭据经命令行一次性传递(qemu/login.py 参考实现同款);不写日志。
  // 2FA 码的投递(双保险,覆盖两种部署形态):
  //   - QEMU 启动器:guest lite 经串口控制台交互读码(-serial stdio),
  //     宿主机把码写进子进程 stdin 即可转发进 guest
  //   - 原生 wrapper(Linux):非 tty 时轮询 <base-dir>/2fa.txt
  const args = ['--login', `${user}:${pwd}`, '--base-dir', baseDir]
  console.log(`[wrapper] 启动一次性登录会话 ${id}(凭据不落盘)`)
  loginChild = spawn(wc.qemuBin, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  loginSession.stdin = loginChild.stdin
  // spawn 失败(EACCES/不存在)必须显式处理,否则未捕获异常会带崩 sidecar
  loginChild.on('error', (err) => {
    console.error(`[wrapper] 登录进程启动失败: ${err.message}`)
    const s = loginSession
    if (s) {
      s.phase = 'error'
      s.message = `解密服务启动失败: ${err.message}`
      cleanupSession(s)
    }
    loginChild = null
  })
  loginChild.stdout?.on('data', (d) => {
    const text = d.toString()
    // 不打印完整行(避免含凭据);只记录关键提示
    const hints = text.split('\n').filter((l) => /2fa|code|login|region/i.test(l)).slice(-2)
    for (const h of hints) console.log('[wrapper:login]', h.trim())
  })
  loginChild.stderr?.on('data', (d) => {
    const hints = d.toString().split('\n').filter((l) => /2fa|code|login|region/i.test(l)).slice(-2)
    for (const h of hints) console.log('[wrapper:login]', h.trim())
  })

  // 状态机(与真实 wrapper 行为一致):
  // --login 是一次性进程:设备推送路径自动完成登录后退出;
  // 短信码路径进程阻塞等 2fa.txt,写入后完成登录退出。
  // 退出码 0 → 转常驻实例并验证 regions → success;非 0/超时 → error。
  const session = loginSession
  const exited = new Promise((resolve) => {
    loginChild.on('exit', (code) => {
      console.log(`[wrapper] 登录进程退出(code=${code})`)
      loginChild = null
      resolve(code)
    })
  })

  ;(async () => {
    const loginTimeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), LOGIN_FLOW_TIMEOUT))
    const exitCode = await Promise.race([exited, loginTimeout])

    if (session.phase === 'success') return // 已由其他路径完成
    if (exitCode === 'timeout') {
      session.phase = 'error'
      session.message = '登录超时(6 分钟),请重试'
      killChild(loginChild)
      loginChild = null
      cleanupSession(session)
      return
    }
    if (exitCode !== 0) {
      session.phase = 'error'
      session.message = `登录失败(进程退出码 ${exitCode}),请检查账号密码`
      cleanupSession(session)
      return
    }

    // 登录进程正常退出:转常驻实例验证(先释放会话锁,否则 ensureWrapperRunning 会被挡)
    session.phase = 'logged-in'
    if (loginSession === session) loginSession = null
    console.log(`[wrapper] 登录进程完成 ${id},启动常驻实例验证`)
    try {
      const result = await ensureWrapperRunning(config)
      if (result.status === 'ready') {
        session.phase = 'success'
      } else {
        session.phase = 'error'
        session.message = '登录完成但 regions 校验失败,请重试'
      }
    } catch (err) {
      session.phase = 'error'
      session.message = `常驻实例启动失败: ${err.message}`
    }
    cleanupSession(session)
  })()

  return { id, phase: 'waiting-device' }
}

/** 登录会话收尾:清码文件、清会话引用(常驻实例已在跑) */
function cleanupSession(session) {
  try {
    fs.unlinkSync(session.twoFaFile)
  } catch {
    /* 不存在 */
  }
  if (loginSession === session) loginSession = null
}

/** 提交 2FA 码(短信路径):写宿主文件 + 写子进程 stdin(QEMU 串口路径) */
function submitLoginCode(code) {
  if (!loginSession) return { ok: false, message: '没有进行中的登录' }
  if (!/^\d{6}$/.test(String(code).trim())) return { ok: false, message: '验证码为 6 位数字' }
  const value = String(code).trim() + '\n'
  try {
    fs.writeFileSync(loginSession.twoFaFile, value)
  } catch {
    /* 原生路径才需要;QEMU 路径靠 stdin */
  }
  const stdin = loginSession.stdin
  if (stdin && !stdin.destroyed && loginChild) {
    stdin.write(value)
  } else {
    return { ok: false, message: '登录进程已退出,无法提交验证码' }
  }
  loginSession.phase = 'waiting-code'
  return { ok: true }
}

/** 查询登录会话状态 */
function loginStatus() {
  if (!loginSession) return null
  return {
    id: loginSession.id,
    phase: loginSession.phase,
    message: loginSession.message || '',
    elapsed: Date.now() - loginSession.startedAt
  }
}

/** 取消进行中的登录 */
function cancelLogin() {
  if (!loginSession) return { ok: false, message: '没有进行中的登录' }
  killChild(loginChild)
  loginChild = null
  loginSession = null
  return { ok: true }
}

/** 登出:停实例并清会话目录(下次启动需重新登录) */
async function logout(config) {
  const wc = resolveConfig(config)
  killChild(loginChild)
  killChild(serviceChild)
  loginChild = null
  serviceChild = null
  loginSession = null
  try {
    fs.rmSync(path.join(wc.baseDir, 'data'), { recursive: true, force: true })
  } catch (err) {
    return { ok: false, message: `清理会话失败: ${err.message}` }
  }
  return { ok: true }
}

module.exports = {
  checkWrapper,
  ensureWrapperRunning,
  stopWrapper,
  startLogin,
  submitLoginCode,
  loginStatus,
  cancelLogin,
  logout,
  resolveConfig
}
