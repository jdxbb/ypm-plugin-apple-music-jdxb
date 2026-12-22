/**
 * amdl CLI 下载编排(port from VutronMusic appleMusicDownloader.ts)。
 *
 * amdl 无人值守契约(v0.1.5,已核实,见 docs/ARCHITECTURE.md §4):
 * - `amdl -c <config.yaml> --json <songUrl>` 无任何交互;exit-on-error 只能走 config
 * - 输出 {root}/{AlbumId}/{adamId}.m4a(album-folder/song-file 模板)
 * - --json 进程结束打一行 JSON 数组(空为 null);退出码 0 也可能失败,
 *   必须校验 JSON 中 path 含 adamId 且文件存在
 * - 同曲并发会撞固定名 .part → 按 adamId 去重
 * - 对 wrapper 的调用无超时 → 墙钟超时后 SIGKILL
 */
'use strict'

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const MAX_CACHE_BYTES = 2 * 1024 * 1024 * 1024 // 临时缓存上限 2GB
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000 // 单次下载墙钟超时
const MAX_CONCURRENCY = 2 // 每进程约 150-400MB 内存预算

const inFlight = new Map()
let activeCount = 0
const waitQueue = []

async function acquireSlot() {
  if (activeCount < MAX_CONCURRENCY) {
    activeCount++
    return
  }
  await new Promise((resolve) => waitQueue.push(resolve))
  activeCount++
}

function releaseSlot() {
  activeCount--
  const next = waitQueue.shift()
  if (next) next()
}

function defaultAmdlPath() {
  if (process.env.AMDL_PATH) return process.env.AMDL_PATH
  // 优先插件文件夹自带(自包含迁移),缺失时回退应用目录
  const local = path.join(__dirname, '..', 'tools', process.platform === 'win32' ? 'amdl.exe' : 'amdl')
  if (fs.existsSync(local)) return local
  switch (process.platform) {
    case 'darwin':
      return path.join(os.homedir(), 'Library/Application Support/VutronMusic/tools/amdl')
    case 'win32':
      return path.join(process.env.APPDATA || '', 'VutronMusic/tools/amdl.exe')
    default:
      return path.join(os.homedir(), '.config/VutronMusic/tools/amdl')
  }
}

function defaultCacheDir() {
  if (process.env.AMDL_CACHE_DIR) return process.env.AMDL_CACHE_DIR
  switch (process.platform) {
    case 'darwin':
      return path.join(os.homedir(), 'Library/Application Support/VutronMusic/audioCache/apple-music')
    case 'win32':
      return path.join(process.env.APPDATA || '', 'VutronMusic/audioCache/apple-music')
    default:
      return path.join(os.homedir(), '.config/VutronMusic/audioCache/apple-music')
  }
}

/** 递归查找 <adamId>.m4a(输出路径含 {AlbumId} 子目录,不预知专辑 id) */
function findCachedFile(adamId, cacheDir) {
  try {
    const target = `${adamId}.m4a`
    const walk = (dir) => {
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return null
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          const hit = walk(full)
          if (hit) return hit
        } else if (entry.name === target) {
          return full
        }
      }
      return null
    }
    return walk(cacheDir)
  } catch {
    return null
  }
}

function buildAmdlConfig(settings) {
  const root = settings.cacheDir
  const lines = [
    'general:',
    '  exit-on-error: true',
    `  lite-server: "${settings.liteServer}"`,
    `  storefront: ${settings.storefront}`,
    '  max-memory-limit: 256'
  ]
  if (settings.proxy) {
    lines.push(`  proxy: "${settings.proxy}"`)
  }
  lines.push(
    'paths:',
    `  alac: "${root}"`,
    `  aac: "${root}"`,
    `  atmos: "${root}"`,
    '  artist-folder: ""',
    '  album-folder: "{AlbumId}"',
    '  song-file: "{SongId}"',
    'metadata:',
    '  lyrics:',
    '    save-file: false',
    '  artwork:',
    '    embed: true',
    ''
  )
  return lines.join('\n')
}

function summarizeFailure(stdout, stderr) {
  const combined = `${stdout}\n${stderr}`
  const keywords = [
    [/lite-server is not configured/i, '解密服务未配置或不可达(wrapper-lite)'],
    [/Failed to get token/i, '无法获取 Apple Music 访问令牌(网络/代理问题)'],
    [/Failed to get song response/i, '获取歌曲信息失败'],
    [/Invalid song URL format/i, '歌曲链接无效'],
    [/Unavailable/i, '歌曲不可用(区域/版权限制)'],
    [/Failed to rip song/i, '下载或解密失败'],
    [/Failed to run v4/i, '下载或解密失败(FairPlay)'],
    [/load Config failed/i, 'amdl 配置错误'],
    [/config file not found/i, 'amdl 配置缺失']
  ]
  for (const [re, message] of keywords) {
    if (re.test(combined)) return message
  }
  const lastLine = [...combined.split('\n').map((l) => l.trim()).filter(Boolean)].pop()
  return lastLine ? `amdl: ${lastLine.slice(0, 200)}` : 'amdl 下载失败'
}

function runAmdl(adamId, songUrl, settings) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(settings.amdlPath)) {
      reject(new Error('未找到 amdl 可执行文件,请配置 config.json 的 amdlPath'))
      return
    }

    try {
      fs.mkdirSync(settings.cacheDir, { recursive: true })
      fs.writeFileSync(path.join(settings.cacheDir, 'amdl.yaml'), buildAmdlConfig(settings))
    } catch (err) {
      reject(new Error(`amdl 配置写入失败: ${err.message}`))
      return
    }

    const args = ['-c', path.join(settings.cacheDir, 'amdl.yaml'), '--json']
    if (settings.quality === 'aac') args.push('--aac')
    args.push('--lite-server', settings.liteServer)
    args.push(songUrl)

    console.log(`[amdl] 开始下载 ${adamId} (${settings.quality})`)

    const child = spawn(settings.amdlPath, args, {
      cwd: settings.cacheDir,
      stdio: ['ignore', 'pipe', 'pipe']
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const wallClock = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      console.error(`[amdl] 超时(${adamId}),已强杀`)
      reject(new Error('下载超时(15 分钟),请检查网络与解密服务'))
    }, DOWNLOAD_TIMEOUT_MS)

    const fail = (message) => {
      if (settled) return
      settled = true
      clearTimeout(wallClock)
      console.error(`[amdl] 失败(${adamId}): ${message}`)
      reject(new Error(message))
    }

    child.stdout.on('data', (chunk) => (stdout += chunk.toString()))
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()))
    child.on('error', (err) => fail(`amdl 启动失败: ${err.message}`))

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(wallClock)

      if (code !== 0) {
        fail(`${summarizeFailure(stdout, stderr)} (exit ${code})`)
        return
      }

      const lines = stdout.split('\n').filter((l) => l.trim())
      let parsed = null
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const value = JSON.parse(lines[i])
          if (Array.isArray(value) || value === null) {
            parsed = value
            break
          }
        } catch {
          /* 继续向上找 */
        }
      }

      const hit = (parsed || []).find((it) => it?.path && String(it.path).includes(adamId))
      if (hit?.path) {
        const full = path.isAbsolute(hit.path) ? hit.path : path.join(settings.cacheDir, hit.path)
        if (fs.existsSync(full)) {
          console.log(`[amdl] 完成 ${adamId} → ${full}`)
          resolve(full)
          return
        }
      }

      fail(summarizeFailure(stdout, stderr))
    })
  })
}

function cleanupCache(cacheDir) {
  try {
    const files = []
    let total = 0
    const walk = (dir) => {
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full)
        } else if (/\.(m4a|part|tmp)[^/]*$/.test(entry.name)) {
          try {
            const stat = fs.statSync(full)
            files.push({ path: full, mtime: stat.mtimeMs, size: stat.size })
            total += stat.size
          } catch {
            /* 文件刚被删除 */
          }
        }
      }
    }
    walk(cacheDir)
    if (total <= MAX_CACHE_BYTES) return

    files.sort((a, b) => a.mtime - b.mtime)
    for (const file of files) {
      if (total <= MAX_CACHE_BYTES) break
      try {
        fs.unlinkSync(file.path)
        total -= file.size
        console.log(`[cache] 清理: ${path.basename(file.path)}`)
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* 清理失败不影响播放 */
  }
}

/** 确保音频文件就绪,返回本地路径(去重 + 并发上限) */
function ensureTrack(adamId, songUrl, settings) {
  const existing = findCachedFile(adamId, settings.cacheDir)
  if (existing) return Promise.resolve(existing)

  const pending = inFlight.get(adamId)
  if (pending) return pending

  const task = (async () => {
    await acquireSlot()
    try {
      const again = findCachedFile(adamId, settings.cacheDir)
      if (again) return again
      return await runAmdl(adamId, songUrl, settings)
    } finally {
      releaseSlot()
      cleanupCache(settings.cacheDir)
    }
  })().finally(() => {
    inFlight.delete(adamId)
  })

  inFlight.set(adamId, task)
  return task
}

module.exports = { ensureTrack, findCachedFile, defaultAmdlPath, defaultCacheDir }
