import { accountStorefront, error, playbackClient, onSessionReset } from "./account.mjs";
import { currentDeveloperToken } from "./apple-api.mjs";
import { equivalentSongs } from "./catalog.mjs";
import { resolveAAC, uploadLink } from "./mygo-playback.mjs";

import { isCatalogSong, isLibrarySong } from "./models.mjs";

import { probeUpload } from "./alac.mjs";
import { diagEvent, diagState, syncSidecarDiag } from "./diag.mjs";
import {
  BUNDLED_AMDL_TARGETS,
  isHelperPlatformBundled,
  isLosslessPlatformBundled,
} from "./lossless-bundle.mjs";
import { beginStream, drainResponse } from "./net-guard.mjs";
import { noteActive } from "./stats.mjs";

function policy() {
  return resolvePolicy(host.setting("audioPolicy"));
}

/** 档位归一:三档 aac/lossless/hires;兼容旧值(original→aac,prefer→lossless,strict→hires);未设置→hires(默认最高档) */
export function resolvePolicy(mode) {
  if (mode === "aac" || mode === "lossless" || mode === "hires") return mode;
  if (mode === "prefer") return "lossless";
  if (mode === "strict") return "hires";
  if (mode === "original") return "aac";
  return "hires";
}

/** 在线无损(内置 amdl 引擎)按当前安装包随附的平台目标启用:
 *  主仓包支持 macOS Apple Silicon 与 Windows x64/ARM64;
 *  Linux & macOS Intel 专用仓包支持 Linux x64 与 macOS Intel。 */
export function onlineLosslessSupported(targets = BUNDLED_AMDL_TARGETS) {
  if (typeof host !== "object" || host === null) return false;
  return isLosslessPlatformBundled(host.platform, host.arch, targets);
}

/** 清理本地 ALAC 目录输入:去首尾空白,并剥离 Windows「复制文件地址」带入的一对首尾引号。 */
export function normalizeAlacDirectory(raw) {
  let value = typeof raw === "string" ? raw.trim() : "";
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

/** 档位 → 在线 ALAC 采样率上限(苹果音乐官方参数) */
function losslessMaxRate(mode) {
  return mode === "hires" ? 192000 : 48000;
}

const cacheKey = "appleMusicPlaybackCache";
const playbackCacheFile = "playback-cache-v1.json";
const cacheLimit = 3000;
const pluginSourceId = "jdxb.apple-music";
const pendingFallbackTtlMs = 15 * 60 * 1000;
const fallbackToastDedupMs = 30 * 1000;
const pendingFallbackLimit = 64;
let playback;
let local;
// 全局单实例在线无损 sidecar(避免 Windows 并发启动双 amdl.exe 争用 amdl.db/文件锁)
let sharedSidecar;
let sidecarClosing = Promise.resolve();
let preserveSidecarDepth = 0;
let authSidecarDepth = 0;
let sidecarSignInEpoch = 0;
const signInEpochWaiters = new Set();
// 按当前 host 实例记住 WebView2 缺失状态（真实运行时随宿主生命周期保持，不被 resetPlayback 清空）
let webViewUnavailableHost;

function isProcessPermissionDenied(cause) {
  const message = String(cause?.message ?? "");
  // YesPlayMusic 3.2.0 host.spawn. Other launch errors do not imply a disabled switch.
  return /^(?:spawn: )?starting programs is not allowed(?:: allow it for this plugin in Settings)?$/i.test(message);
}

// Manual tokens and AAC-only packages do not run the login helper. Ask the
// host to start the bundled playback helper in its immediate-exit mode.
export function playbackPermissionDenied() {
  if (!isHelperPlatformBundled(host.platform, host.arch)) return false;
  try {
    const process = host.spawn(helperProgram(), ["--check-permission"]);
    try { process?.closeStdin?.(); } catch {}
    try {
      const waiting = process?.wait?.();
      if (waiting && typeof waiting.catch === "function") void waiting.catch(() => {});
    } catch {}
    return false;
  } catch (cause) {
    return isProcessPermissionDenied(cause);
  }
}

function bumpSignInEpoch() {
  sidecarSignInEpoch++;
  for (const wake of signInEpochWaiters) wake();
  signInEpochWaiters.clear();
  return sidecarSignInEpoch;
}

async function raceDeadline(promise, deadline, message = "timeout") {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error(message);
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function awaitSidecarClosing(maxMs = 2500) {
  let timer;
  try {
    await Promise.race([
      sidecarClosing.catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, maxMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function killSidecar(helper) {
  if (!helper) return;
  helper.cancelled = true;
  if (helper.state?.alacHelper === helper) helper.state.alacHelper = undefined;
  if (sharedSidecar === helper) sharedSidecar = undefined;
  if (playback?.alacHelper === helper) playback.alacHelper = undefined;
  const proc = helper.process;
  const exited = helper.exited;
  if (proc) {
    if (typeof proc.closeStdin === "function") {
      try {
        proc.closeStdin();
      } catch {
        /* 已关闭 */
      }
      if (exited) {
        const fallbackTimer = setTimeout(() => {
          try {
            proc.kill?.();
          } catch {
            /* 已退出 */
          }
        }, 2200);
        void exited.finally(() => clearTimeout(fallbackTimer));
      } else {
        try {
          proc.kill?.();
        } catch {
          /* 已退出 */
        }
      }
    } else {
      try {
        proc.kill?.();
      } catch {
        /* 已退出 */
      }
    }
  }
  if (exited) {
    const prev = sidecarClosing;
    sidecarClosing = Promise.allSettled([prev, exited]).then(() => {});
  }
}

/** 标记当前单实例 sidecar 为登录后热保留状态，防止并发 testConnection / 过期 signIn 误杀。 */
export function markSidecarRetained() {
  if (sharedSidecar) sharedSidecar.retained = true;
}

/** 为一次 amdl 登录分配代次，确保并发或过期浏览器轮询互不干扰。 */
export function beginAmdlSignIn() {
  return bumpSignInEpoch();
}

/** 检查登录代次是否仍为当前有效代次。 */
export function isAmdlSignInCurrent(epoch) {
  return epoch === sidecarSignInEpoch;
}

/** 登记一次活跃认证/探测调用，防止并发 testConnection 误杀进行中的登录 sidecar。 */
export function beginAuthSidecarUse() {
  authSidecarDepth++;
}

/** 释放一次活跃认证/探测调用计数。 */
export function endAuthSidecarUse() {
  authSidecarDepth = Math.max(0, authSidecarDepth - 1);
}

/** 解除在线无损 5 分钟跳过窗口（测试连接探针成功或 amdl 重新登录成功后调用）。 */
export function clearLosslessSkip() {
  if (!playback) return;
  playback.losslessSkipUntil = 0;
  playback.losslessSkipReason = "";
}

/** 在账号切换/登出联动窗口内临时保留已运行的 sidecar,避免 Windows 强杀后立刻冷启动争用 amdl.db。 */
export async function withPreservedSidecar(fn) {
  preserveSidecarDepth++;
  try {
    return await fn();
  } finally {
    preserveSidecarDepth--;
  }
}

function hasHostFiles() {
  return (
    typeof host?.files?.readText === "function" &&
    typeof host?.files?.write === "function"
  );
}

function clearPersistedPlaybackCache() {
  if (typeof host?.files?.remove === "function") {
    try {
      host.files.remove(playbackCacheFile);
    } catch {
      // Ignore missing playback cache file.
    }
  }
  try {
    host.storage?.remove?.(cacheKey);
  } catch {
    // Ignore storage removal errors.
  }
}

function loadPersistedPlaybackCache(accountId, storefront) {
  const validFor = (data) =>
    data?.accountId === accountId &&
    data.storefront === storefront &&
    Array.isArray(data.songs)
      ? data.songs
      : null;

  if (hasHostFiles()) {
    try {
      const raw = host.files.readText(playbackCacheFile);
      if (raw) {
        const entries = validFor(JSON.parse(raw));
        if (entries) {
          try {
            if (host.storage?.get?.(cacheKey) !== undefined) {
              host.storage.remove?.(cacheKey);
            }
          } catch {
            // Keep working even if legacy cleanup fails.
          }
          return entries;
        }
      }
    } catch {
      // Ignore damaged playback cache file and start fresh.
    }
    try {
      const legacy = host.storage?.get?.(cacheKey);
      if (legacy !== undefined) {
        const entries = validFor(legacy);
        if (entries) {
          try {
            host.files.write(
              playbackCacheFile,
              JSON.stringify({ accountId, storefront, songs: entries }),
            );
          } catch {
            // Best-effort migration to host.files.
          }
        }
        host.storage.remove?.(cacheKey);
        return entries ?? [];
      }
    } catch {
      // Ignore legacy read/migration failures.
    }
    return [];
  }

  const persisted = host.storage?.get?.(cacheKey);
  return validFor(persisted) ?? [];
}

function persistPlaybackCache(state) {
  const payload = {
    accountId: state.account.id,
    storefront: state.account.storefront,
    songs: [...state.songs],
  };
  if (hasHostFiles()) {
    host.files.write(playbackCacheFile, JSON.stringify(payload));
    if (host.storage?.get?.(cacheKey) !== undefined) {
      host.storage.remove?.(cacheKey);
    }
    return;
  }
  host.storage.set(cacheKey, payload);
}

/** 刷新单曲音源:清除无损跳过冷却、驱逐该曲 JS/磁盘缓存及 Go sidecar 单曲计划缓存,并作废在途解析。 */
export async function refreshSong(id) {
  clearLosslessSkip();
  if (!id) return false;
  if (playback) {
    playback.refreshEpochs ??= new Map();
    // Upload cache keys survive helper restarts. A manual refresh needs a fresh key even for the same URL.
    playback.refreshEpochs.set(id, Math.max(Date.now(), (playback.refreshEpochs.get(id) ?? 0) + 1));
    for (const key of [...playback.pending.keys()]) {
      if (key.endsWith("/" + id)) playback.pending.delete(key);
    }
    if (playback.songs.delete(id)) {
      if (playback.persistTimer !== undefined) {
        clearTimeout(playback.persistTimer);
        playback.persistTimer = undefined;
      }
      try {
        persistPlaybackCache(playback);
      } catch {
        // Keep working even if host.files cannot persist immediately.
      }
    }
  } else {
    // Playback state is created lazily. Remove a persisted entry even when no
    // stream has been opened since the application started.
    try {
      const account = playbackClient();
      const entries = loadPersistedPlaybackCache(account.id, account.storefront);
      const remaining = entries.filter(([songId]) => songId !== id);
      if (remaining.length !== entries.length) {
        persistPlaybackCache({ account, songs: new Map(remaining) });
      }
    } catch {
      // The sidecar refresh below remains best effort when no session exists.
    }
  }
  const helper = playback?.alacHelper ?? sharedSidecar;
  if (!helper || helper.cancelled || typeof fetch !== "function") return false;
  try {
    const base = await raceDeadline(helper.ready, Date.now() + 1500, "timeout");
    if (!base) return false;
    const ids = [String(id)];
    const replacement = playback?.losslessAliases?.get(String(id));
    if (replacement && !ids.includes(replacement)) ids.push(replacement);
    let refreshed = false;
    for (const refreshId of ids) {
      const res = await fetch(`${base}/apple-music/amdl/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: refreshId }),
        signal: AbortSignal.timeout(1500),
      });
      if (res && typeof res.text === "function" && !res.bodyUsed) {
        await res.text().catch(() => {});
      }
      refreshed ||= Boolean(res?.ok);
    }
    return refreshed;
  } catch {
    return false;
  }
}

export function resetPlayback() {
  stopLocal();
  const previous = playback;
  playback = undefined;
  if (previous?.persistTimer !== undefined) clearTimeout(previous.persistTimer);
  previous?.helper?.process?.kill();
  if (preserveSidecarDepth === 0) {
    bumpSignInEpoch();
    killSidecar(previous?.alacHelper);
    killSidecar(sharedSidecar);
  } else if (sharedSidecar) {
    sharedSidecar.ownedByPlayback = false;
    sharedSidecar.retained = false;
  }
  clearPersistedPlaybackCache();
}

onSessionReset(resetPlayback);

export function helperProgram() {
  const x64 =
    host.arch === "amd64" || host.arch === "x64" || host.arch === "x86_64";
  const known =
    (host.platform === "windows" && (x64 || host.arch === "arm64")) ||
    (host.platform === "darwin" && (host.arch === "arm64" || x64)) ||
    (host.platform === "linux" && x64);
  if (known && !isHelperPlatformBundled(host.platform, host.arch)) {
    throw error(
      "unsupported",
      tr(
        "Wrong package for this OS. Install from jdxbb/ypm-plugin-apple-music-jdxb for Apple Silicon Mac or Windows.",
        "当前安装包不适用于此系统。Apple Silicon Mac 或 Windows 请从 jdxbb/ypm-plugin-apple-music-jdxb 安装。",
      ),
    );
  }
  if (host.platform === "windows" && (x64 || host.arch === "arm64"))
    return "bin/amhelper.exe";
  if (host.platform === "darwin" && host.arch === "arm64")
    return "bin/amhelper";
  if (host.platform === "darwin" && x64) return "bin/amhelper-macos-x64";
  if (host.platform === "linux" && x64) return "bin/amhelper-linux-x64";
  throw error(
    "unsupported",
    "Apple Music playback supports Windows x64/ARM64, macOS Apple Silicon and Intel, and Linux x64 in this plugin.",
  );
}

function checkAccount(state) {
  if (state.authOnly) return; // 登录/探测用的无会话 sidecar
  if (state.directory) {
    if (local !== state || state.directory !== normalizeAlacDirectory(host.setting("alacDirectory")))
      throw error("failed", "Quality changed. Please retry.");
    return;
  }
  if (playback !== state)
    throw error("signIn", "The Apple Music account changed.");
  state.account.check();
}

async function startHelper(state, attempt, command, config) {
  let timer;
  const isSidecar = config?.mode === "sidecar";
  try {
    if (attempt.cancelled || (isSidecar && sharedSidecar !== attempt)) {
      throw new Error("Playback helper cancelled");
    }
    let child;
    try {
      child = host.spawn(command, []);
    } catch (cause) {
      // The host reports non-executable files the same way as missing files.
      if (
        command.endsWith(".exe") ||
        !host.dir?.startsWith("/") ||
        cause?.message !== `spawn: ${command} was not found`
      ) {
        throw cause;
      }
      const repair = host.spawn("/bin/chmod", [
        "u+x",
        `${host.dir}/${command}`,
      ]);
      attempt.process = repair;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 3000);
      });
      const exitCode = await Promise.race([repair.wait(), timeout]);
      clearTimeout(timer);
      checkAccount(state);
      if (attempt.cancelled || (isSidecar && sharedSidecar !== attempt)) {
        throw new Error("Playback helper cancelled");
      }
      if (exitCode !== 0)
        throw new Error("Could not restore playback helper permission");
      attempt.process = undefined;
      child = host.spawn(command, []);
    }
    attempt.process = child;
    const onExit = () => {
      if (state.helper === attempt) state.helper = undefined;
      if (state.alacHelper === attempt) state.alacHelper = undefined;
      if (playback?.alacHelper === attempt) playback.alacHelper = undefined;
      if (sharedSidecar === attempt) sharedSidecar = undefined;
      return null;
    };
    const stopped = child.wait().then(onExit, onExit);
    attempt.exited = stopped;
    if (attempt.cancelled || (isSidecar && sharedSidecar !== attempt)) {
      throw new Error("Playback helper cancelled");
    }
    const line0 = config ?? (state.directory ? {directory:state.directory}
      : {uploads:`${host.dataDir}/uploads-${host.crypto.md5(state.account.id)}`});
    child.write(JSON.stringify(line0) + "\n");
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 10000);
    });
    const line = await Promise.race([child.readLine(), stopped, timeout]);
    checkAccount(state);
    const hello = line ? JSON.parse(line) : null;
    const active = isSidecar
      ? sharedSidecar === attempt && !attempt.cancelled
      : state.helper === attempt && !attempt.cancelled;
    if (
      !active ||
      !Number.isInteger(hello?.port) ||
      hello.port < 1 ||
      hello.port > 65535 ||
      typeof hello.secret !== "string" ||
      !/^[0-9a-f]{32}$/.test(hello.secret)
    ) {
      throw new Error("Invalid playback helper handshake");
    }
    const base = `http://127.0.0.1:${hello.port}/${hello.secret}`;
    attempt.base = base;
    diagEvent("helper", "started", {
      mode: isSidecar ? "sidecar" : state.directory ? "local" : "aac",
      cmd: command,
    });
    return base;
  } catch (cause) {
    if (state.helper === attempt) state.helper = undefined;
    if (state.alacHelper === attempt) state.alacHelper = undefined;
    if (playback?.alacHelper === attempt) playback.alacHelper = undefined;
    if (sharedSidecar === attempt) sharedSidecar = undefined;
    attempt.process?.kill();
    checkAccount(state);
    if (isProcessPermissionDenied(cause)) {
      diagEvent("helper", "start_failed", {
        mode: isSidecar ? "sidecar" : state.directory ? "local" : "aac",
        reason: "process_denied",
      }, { flush: true });
      throw Object.assign(error(
        "setup",
        "In Plugin Settings, enable “Run local programs” and click Save.",
      ), { diagnostic: "process_denied" });
    }
    diagEvent("helper", "start_failed", {
      mode: isSidecar ? "sidecar" : state.directory ? "local" : "aac",
      reason: "helper_start_failed",
    }, { flush: true });
    throw Object.assign(error(
      "setup",
      "Playback helper unavailable. Check program permission or security software.",
    ), { diagnostic: "helper_start_failed" });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function helperAttempt(state, command) {
  checkAccount(state);
  if (!state.helper) {
    const helper = {};
    state.helper = helper;
    helper.ready = startHelper(state, helper, command);
    return helper;
  }
  return state.helper;
}

async function register(state, command, path, payload, timeout) {
  for (let attempt = 0; ; attempt++) {
    const helper = helperAttempt(state, command);
    const base = await helper.ready;
    checkAccount(state);
    try {
      const response = await fetch(`${base}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeout ?? (path.startsWith("upload/") ? 35000 : 15000)),
      });
      const body = (await response.json().catch(() => null)) ?? {};
      checkAccount(state);
      if (state.helper !== helper) throw new Error("Playback helper exited");
      if (!response.ok) {
        throw Object.assign(
          error(
            "failed",
            host.t("Playback helper could not prepare this song."),
          ),
          {
            stale: body?.code === "media",
          },
        );
      }
      return { url: `${base}/${path}.m4a`, body };
    } catch (cause) {
      checkAccount(state);
      if (state.helper !== helper && attempt === 0) continue;
      if (cause?.stale === true) throw cause;
      throw error(
        "failed",
        host.t("Playback helper could not prepare this song."),
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 在线 ALAC:全局单实例纯 Go sidecar(bin/amhelper* mode:"sidecar")。
// playback 与登录/自检/登出复用同一实例,严禁 Windows 下并发启动双 amdl.exe 争用
// amdl.db / accounts/ / diagnostics.jsonl 文件锁。
// ---------------------------------------------------------------------------

async function syncSidecarConfig(base, cfg) {
  try {
    const res = await fetch(`${base}/apple-music/amdl/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cfg),
      signal: AbortSignal.timeout(3000),
    });
    drainResponse(res);
  } catch {
    // 兼容无 /amdl/config 路由的模拟 sidecar
  }
}

function alacHelperAttempt(state) {
  checkAccount(state);
  if (state.alacHelper) return state.alacHelper;
  if (sharedSidecar) {
    sharedSidecar.ownedByPlayback = true;
    state.alacHelper = sharedSidecar;
    return sharedSidecar;
  }
  const helper = { ownedByPlayback: true, cancelled: false };
  sharedSidecar = helper;
  state.alacHelper = helper;
  helper.ready = (async () => {
    await awaitSidecarClosing();
    checkAccount(state);
    if (helper.cancelled || sharedSidecar !== helper) {
      throw error("failed", host.t("Playback helper could not prepare this song."));
    }
    return startHelper(state, helper, helperProgram(), {
      mode: "sidecar",
      cacheDir: `${host.dataDir}/amserver-cache`,
      storefront: state.account.storefront,
    });
  })().catch((err) => {
    if (state.alacHelper === helper) state.alacHelper = undefined;
    if (sharedSidecar === helper) sharedSidecar = undefined;
    throw err;
  });
  return helper;
}

// ---- 无会话入口(登录/档位自检/登出用;优先复用已运行 sidecar,否则单实例拉起) ----
function authSidecarAttempt({ withDeveloperToken = false } = {}) {
  if (sharedSidecar) {
    return { helper: sharedSidecar, reused: true };
  }
  const state = { authOnly: true };
  const helper = { state, ownedByPlayback: false, retained: false, cancelled: false };
  state.alacHelper = helper;
  sharedSidecar = helper;
  helper.ready = (async () => {
    await awaitSidecarClosing();
    if (helper.cancelled || sharedSidecar !== helper) {
      throw error("setup", host.t("Lossless backend unavailable here. Use AAC."));
    }
    let developerToken = "";
    if (withDeveloperToken) {
      try {
        developerToken = await currentDeveloperToken();
      } catch {
        // 无开发者令牌时登录页的「账号连接」检查会报不可用;不影响档位自检
      }
    }
    if (helper.cancelled || sharedSidecar !== helper) {
      throw error("setup", host.t("Lossless backend unavailable here. Use AAC."));
    }
    return startHelper(state, helper, helperProgram(), {
      mode: "sidecar",
      cacheDir: `${host.dataDir}/amserver-cache`,
      audioPolicy: policy(),
      language: typeof host.language === "function" ? host.language() : "",
      developerToken,
    });
  })().catch((err) => {
    if (state.alacHelper === helper) state.alacHelper = undefined;
    if (sharedSidecar === helper) sharedSidecar = undefined;
    throw err;
  });
  return { helper, reused: false };
}

async function authBase({ withDeveloperToken = false, syncConfig = false } = {}) {
  const { helper, reused } = authSidecarAttempt({ withDeveloperToken });
  const base = await helper.ready;
  if (reused && syncConfig) {
    let developerToken = "";
    if (withDeveloperToken) {
      try {
        developerToken = await currentDeveloperToken();
      } catch {
        // 无开发者令牌不阻塞登录页
      }
    }
    await syncSidecarConfig(base, {
      audioPolicy: policy(),
      language: typeof host.language === "function" ? host.language() : "",
      ...(developerToken ? { developerToken } : {}),
    });
  }
  return base;
}

export function stopAuthSidecar({ force = false } = {}) {
  const helper = sharedSidecar;
  if (!helper) return;
  if (!force && (helper.ownedByPlayback || helper.retained || authSidecarDepth > 0)) return;
  killSidecar(helper);
}

/** 仅在 sidecar 已就绪且宿主支持 host.files 时同步脱敏引擎日志到 feedback-log.txt（不拉起新进程）。 */
export async function syncCurrentSidecarDiag(base) {
  const target = base || sharedSidecar?.base || playback?.alacHelper?.base || "";
  return syncSidecarDiag(target);
}

/** B1.5 档位自检的基准测试曲:《听见下雨的声音》(国/台区 944321451,海外区等价 1721458367)——
 *  均含 Hi-Res/无损/AAC 档位;非中/台区优先按账号 storefront 做等价映射并由 sidecar 兜底回退。 */
export const TIER_TEST_SONG = "944321451";
export const TIER_TEST_SONG_GLOBAL = "1721458367";

function tr(en, zh) {
  const out = typeof host?.t === "function" ? host.t(en) : en;
  if (out && out !== en) return out;
  return zh && /^zh/i.test(host?.language?.() ?? "") ? zh : en;
}

/**
 * 档位自检:只调 amdl resolve(不拉分段),返回实际到手参数:
 * { code:200, codec, rate, bits, quality, requested, fallback } 或 { code, message }。
 */
export async function probeTier(mode, songId, { timeoutMs = 20000, storefront } = {}) {
  const maxRate = losslessMaxRate(mode);
  const deadline = Date.now() + Math.max(3000, timeoutMs);
  const defaultProbe = songId === undefined;
  const sf = String(storefront || accountStorefront() || "").trim().toLowerCase();
  let targetId = defaultProbe ? TIER_TEST_SONG : String(songId);
  if (defaultProbe && /^[a-z]{2}$/.test(sf) && sf !== "cn" && sf !== "tw") {
    const eqBudget = Math.min(3500, Math.max(0, deadline - Date.now() - 4000));
    if (eqBudget >= 800) {
      try {
        const mapped = await raceDeadline(equivalentSongs(sf, [TIER_TEST_SONG]), Date.now() + eqBudget, "timeout");
        const replacement = mapped?.get(TIER_TEST_SONG)?.id;
        targetId = replacement || TIER_TEST_SONG_GLOBAL;
      } catch {
        targetId = TIER_TEST_SONG_GLOBAL;
      }
    } else {
      targetId = TIER_TEST_SONG_GLOBAL;
    }
  }
  const base = await raceDeadline(authBase(), deadline, "timeout");
  const remaining = deadline - Date.now();
  if (remaining <= 500) throw new Error("timeout");
  const payload = { id: targetId, maxRate };
  if (defaultProbe) payload.defaultProbe = true;
  if (/^[a-z]{2}$/.test(sf)) payload.storefront = sf;
  const res = await fetch(`${base}/apple-music/amdl/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(remaining),
  });
  const body = (await res.json().catch(() => null)) ?? { code: 502, message: "bad response" };
  const alac = body.code === 200 && String(body.codec).toLowerCase() === "alac";
  if (alac) clearLosslessSkip();
  const matches = mode === "hires"
    ? body.quality === "hires" && body.rate > 48000 && body.rate <= 192000
    : body.quality === "lossless" && body.rate > 0 && body.rate <= 48000;
  const result = body.code !== 200 ? sanitizeLosslessDetail(body.message)
    : !alac ? "non_alac" : matches ? "alac" : "tier_mismatch";
  console.log(`[lossless] stage=settings_probe tier=${mode} result=${result}`);
  diagEvent("probe", "tier", {
    tier: mode,
    sf: sf || "unknown",
    targetId,
    songId: body.songId || targetId,
    code: body.code ?? 0,
    codec: body.codec || "",
    rate: body.rate || 0,
    bits: body.bits || 0,
    quality: body.quality || "",
    verdict: result,
  }, { flush: true });
  await syncSidecarDiag(base);
  return { ...body, verdict: result };
}

const startupReasons = new Set([
  "engine_permission", "engine_missing", "engine_timeout", "data_dir_failed",
  "engine_start_failed", "engine_status_failed",
]);
const diagnosticFields = [
  /^(?:http=\d{3}|code=(?:\d{3}|\?)|codec=(?:aac|alac|empty|unknown)|budget-exceeded)$/,
  /^AMDL_HTTP_\d{3}$/,
  /^AMDL_RESOLVE_(?:authentication_failed|resolve_failed|feature_unavailable|upstream_error|upstream_rate_limited|invalid_song_id|EMPTY)$/,
  /^AMDL_(?:BAD_INIT_RANGE|BAD_SEG_RANGE|NO_SEGMENTS|NO_MOOF_IN_HEAD|KEY_MISSING|LOGIN_REQUIRED|UNAVAILABLE|TIMEOUT|TRANSPORT|INVALID_RESPONSE)$/,
  /^category=(?:account|quality|unavailable|rateLimited|network|play|unknown)$/,
  /^(?:apple_code=(?:3058|3006|3046|3062|3076|3077|5113|-1002|-29004)|source=snapshot)$/,
  /^reason=(?:store_refusal|amd_clock_rejected|session_expired|reauth_required|subscription_inactive|device_cooldown|no_playback_account|needs_login|device_limit_reached|multiple_flags|multiple_accounts|unspecified|no_account_record|status_unavailable)$/,
];

// Only emit known fields, never arbitrary exception text or response bodies.
export function sanitizeLosslessDetail(raw) {
  const text = String(raw ?? "").slice(0, 1024);
  const fields = text.split(/\s+/).map(field => field.split(":", 1)[0]).filter(field =>
    diagnosticFields.some(pattern => pattern.test(field)) ||
    (field.startsWith("reason=") && startupReasons.has(field.slice(7)))
  );
  if (/https?:\/\//i.test(text)) fields.push("<url>");
  if (/\btoken\s*[:=]/i.test(text)) fields.push("token=<redacted>");
  return fields.join(" ").slice(0, 160) || "unclassified";
}

export function playbackNotice(detail) {
  const text = String(detail ?? "");
  const code = /\bapple_code=(3006|3046|3062|3076|3077|5113|-1002|-29004)\b/.exec(text)?.[1];
  if (code) {
    if (code === "3006") return tr(
      "Playback authorization denied (3006). Sign in again and check your subscription.",
      "播放授权被拒（3006），请重新登录并检查订阅。",
    );
    if (code === "3062") return tr(
      "Playback restricted for this account (3062). Check active devices.",
      "当前账号播放受限（3062），请检查活跃设备。",
    );
    if (code === "-29004") return tr(
      "Invalid device state (-29004).",
      "设备状态异常（-29004）。",
    );
    if (code === "5113") return tr(
      "Subscription authorization failed (5113). Check your subscription and sign in.",
      "订阅授权失败（5113），请检查订阅并重新登录。",
    );
    return tr(
      "Track unavailable in your account region ({code}). Search in that region.",
      "当前账号地区无法播放该曲目（{code}），请按该地区搜索。",
    ).replace("{code}", code);
  }
  if (text.includes("apple_code=3058")) return tr(
    "Apple device limit (3058). Check computer authorizations and associated devices.",
    "Apple 设备授权受限（3058），请检查电脑授权和关联设备。",
  );
  if (text.includes("reason=amd_clock_rejected")) return tr(
    "Device or clock check failed. Check system time.",
    "设备或时间校验失败，请检查系统时间。",
  );
  if (text.includes("reason=device_cooldown")) return tr(
    "Device-limit cooldown. Try again later.",
    "设备限制冷却中，请稍后重试。",
  );
  if (text.includes("reason=no_playback_account")) return tr(
    "No playback account available.",
    "没有可用播放账号。",
  );
  if (text.includes("reason=subscription_inactive")) return tr(
    "Subscription inactive. Check your subscription.",
    "订阅未生效，请检查订阅。",
  );
  if (/reason=(session_expired|reauth_required)/.test(text)) return tr(
    "Playback authorization needs reauthentication.",
    "播放授权需要重新验证。",
  );
  if (text.includes("reason=needs_login")) return tr(
    "Account needs sign-in.",
    "账号需要重新登录。",
  );
  if (text.includes("reason=device_limit_reached")) return tr(
    "Recent device limit. Cause unconfirmed.",
    "近期有设备授权限制，原因未确认。",
  );
  if (text.includes("category=account")) return tr(
    "Playback authorization failed. Cause unknown.",
    "播放授权失败，原因未确认。",
  );
  if (text.includes("category=rateLimited") || text.includes("AMDL_HTTP_429")) return tr(
    "Too many requests. Try again soon.",
    "请求过多，请稍后重试。",
  );
  if (text.includes("category=network") || text.includes("AMDL_TIMEOUT") || text.includes("AMDL_TRANSPORT")) return tr(
    "Apple connection failed or timed out. Check your network.",
    "无法连接 Apple 或请求超时，请检查网络。",
  );
  if (text.includes("category=quality") || text.includes("category=unavailable") || text.includes("AMDL_HTTP_406")) return tr(
    "Selected lossless quality is unavailable in your account region.",
    "当前账号地区不支持所选无损音质。",
  );
  return "";
}

// YesPlayMusic sends current playback and lookahead requests through the same
// stream entry point. Only the current track should receive a user-facing
// fallback toast. If an older host has no state snapshot, retain the previous
// behavior so the stream itself is never blocked by this check.
async function isCurrentPlaybackTrack(id) {
  if (typeof host?.player?.current !== "function") return true;
  try {
    const snapshot = await host.player.current();
    const track = snapshot?.track;
    return snapshot?.playing !== false &&
      track?.source === pluginSourceId && String(track.id ?? "") === String(id);
  } catch {
    return true;
  }
}

function prunePendingFallbacks(state, now = Date.now()) {
  const pending = state?.pendingFallbacks;
  if (!(pending instanceof Map)) return;
  for (const [id, entry] of pending) {
    if (!entry?.notice || !Number.isFinite(entry.at) || now - entry.at > pendingFallbackTtlMs) {
      pending.delete(id);
    }
  }
  while (pending.size > pendingFallbackLimit) {
    const oldest = pending.keys().next().value;
    if (oldest === undefined) break;
    pending.delete(oldest);
  }
}

function rememberPendingFallback(state, id, notice, tier) {
  if (!state || !notice || id === undefined || id === null) return;
  state.pendingFallbacks ??= new Map();
  const key = String(id);
  prunePendingFallbacks(state);
  state.pendingFallbacks.delete(key);
  state.pendingFallbacks.set(key, { notice, tier, at: Date.now() });
  prunePendingFallbacks(state);
}

function clearPendingFallback(state, id) {
  state?.pendingFallbacks?.delete(String(id));
}

function showFallbackToast(state, id, notice, tier, trigger = "stream") {
  if (!state || !notice) return false;
  const key = String(id);
  state.fallbackToastShown ??= new Map();
  const now = Date.now();
  const previous = state.fallbackToastShown.get(key);
  const duplicate = previous?.notice === notice && now - previous.at < fallbackToastDedupMs;
  const result = duplicate ? "deduped" : "shown";
  diagEvent("stream", "aac_fallback_ok", {
    id: isLibrarySong(id) ? "upload" : id,
    tier,
    notice: result,
    trigger,
  }, { flush: true });
  if (duplicate) return false;
  state.fallbackToastShown.set(key, { notice, at: now });
  state.lastNotice = notice;
  console.log("[lossless] stage=stream_fallback result=aac_prepared");
  const prefix = tr("Fell back to AAC. ", "已回退 AAC。 ");
  try { host.ui?.toast?.(prefix + notice); } catch {}
  return true;
}

/**
 * Consume a fallback recorded during lookahead when the host reports that the
 * same Apple Music track has actually started playing. YesPlayMusic may reuse
 * the cached AAC stream without calling stream() again, so this callback is
 * the reliable deferred-notice path.
 */
export function notifyFallbackOnPlayback({ track, playing = false } = {}) {
  if (!playing || track?.source !== pluginSourceId || track?.id === undefined || track?.id === null) {
    return false;
  }
  const state = playback;
  if (!state?.pendingFallbacks) return false;
  prunePendingFallbacks(state);
  const key = String(track.id);
  const entry = state.pendingFallbacks.get(key);
  if (!entry) return false;
  state.pendingFallbacks.delete(key);
  return showFallbackToast(state, track.id, entry.notice, entry.tier, "playback");
}

function losslessPrepareError(detail) {
  const clean = sanitizeLosslessDetail(detail);
  const err = error("failed", host.t("Playback helper could not prepare this song."));
  return clean ? Object.assign(err, { detail: clean }) : err;
}

async function registerSongUrl(state, id, maxRate, budgetMs = 28000) {
  const deadline = Date.now() + Math.max(8000, budgetMs);
  for (let attempt = 0; ; attempt++) {
    const helper = alacHelperAttempt(state);
    const base = await raceDeadline(
      helper.ready,
      deadline,
      host.t("Playback helper could not prepare this song."),
    );
    checkAccount(state);
    const remaining = deadline - Date.now();
    if (remaining <= 500) {
      throw losslessPrepareError("budget-exceeded");
    }
    try {
      const post = (path) => fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, maxRate }),
        signal: AbortSignal.timeout(remaining),
      });
      // 0.1.18:amdl 唯一后端(无 wrapper/QEMU);失败即按语义回退 AAC
      const response = await post("/apple-music/amdl/songUrl");
      const body = (await response.json().catch(() => null)) ?? {};
      checkAccount(state);
      if (state.alacHelper !== helper) throw new Error("Sidecar exited");
      if (!response.ok || body.code !== 200) {
        const message = String(body?.message ?? "");
        if (message.startsWith("AMDL_LOGIN_REQUIRED")) {
          throw Object.assign(
            error("setup", host.t("Sign in for online lossless, then retry.")),
            { amdlLogin: true }
          );
        }
        if (message.startsWith("AMDL_UNAVAILABLE")) {
          throw Object.assign(
            error("setup", host.t("Lossless backend unavailable here. Use AAC.")),
            { amdlUnavailable: true, detail: sanitizeLosslessDetail(message) }
          );
        }
        throw losslessPrepareError(
          `http=${response.status} code=${body.code ?? "?"}${message ? " " + message : ""}`,
        );
      }
      // 严禁有损 AAC 在无损通道静默冒充 lossless
      if (String(body.codec ?? "").toLowerCase() !== "alac") {
        throw losslessPrepareError(`codec=${String(body.codec ?? "") || "empty"}`);
      }
      return {
        url: body.url,
        size: body.size,
        ...(Number.isSafeInteger(body.bitRate) && body.bitRate > 0 ? { bitRate: body.bitRate } : {}),
        ...(body.loudness && typeof body.loudness === "object" ? { loudness: body.loudness } : {}),
      };
    } catch (cause) {
      checkAccount(state);
      if (state.alacHelper !== helper && attempt === 0 && deadline - Date.now() > 4000) continue;
      if (cause?.amdlLogin || cause?.amdlUnavailable || cause?.detail) throw cause;
      throw losslessPrepareError(cause?.message ?? cause);
    }
  }
}

function isRegionalLosslessFailure(detail) {
  const text = String(detail ?? "");
  return text.includes("AMDL_HTTP_406") || /\bapple_code=(?:3046|3076|3077|-1002)\b/.test(text);
}

async function playCatalogLossless(state, id, mode, maxRate, budgetMs, checkFresh) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(8000, budgetMs);
  let equivalentRetry = false;
  let registered;
  try {
    registered = await registerSongUrl(state, id, maxRate, budgetMs);
  } catch (cause) {
    checkAccount(state);
    checkFresh();
    const remaining = deadline - Date.now();
    if (
      !isRegionalLosslessFailure(cause?.detail) ||
      remaining < 6000 ||
      !/^[a-z]{2}$/.test(state.account.storefront ?? "")
    ) {
      throw cause;
    }
    let replacement;
    try {
      const mapped = await raceDeadline(
        equivalentSongs(state.account.storefront, [id]),
        Date.now() + Math.min(4000, remaining - 3000),
        "timeout",
      );
      replacement = mapped?.get(id);
    } catch {
      diagEvent("lossless", "equivalent_lookup_fail", { id, sf: state.account.storefront });
      throw cause;
    }
    checkAccount(state);
    checkFresh();
    if (!replacement || replacement.id === id) {
      diagEvent("lossless", "equivalent_miss", { id, sf: state.account.storefront });
      throw cause;
    }
    const retryBudget = deadline - Date.now();
    if (retryBudget < 2000) throw cause;
    equivalentRetry = true;
    diagEvent("lossless", "equivalent_retry", { id, replacement: replacement.id, sf: state.account.storefront });
    state.losslessAliases ??= new Map();
    state.losslessAliases.set(String(id), String(replacement.id));
    registered = await registerSongUrl(state, replacement.id, maxRate, retryBudget);
  }
  if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
  checkAccount(state);
  checkFresh();
  if (!state.reportedAlac || state.lastNotice) {
    console.log(`[lossless] stage=stream_prepare tier=${mode} result=alac`);
    state.reportedAlac = true;
    state.lastNotice = "";
  }
  clearPendingFallback(state, id);
  state.fallbackToastShown?.delete(String(id));
  diagState({ losslessSkipActive: "no" });
  diagEvent("stream", "lossless_ok", {
    id,
    tier: mode,
    size: registered.size || 0,
    eqRetry: equivalentRetry ? "yes" : "no",
    ms: Date.now() - startedAt,
  });
  const result = {
    url: registered.url,
    type: "m4a",
    quality: "lossless",
    ...streamGain(registered.loudness),
  };
  // size / bitRate 供宿主缓存元数据与音质展示使用
  if (Number.isSafeInteger(registered.size) && registered.size > 0) result.size = registered.size;
  if (Number.isSafeInteger(registered.bitRate) && registered.bitRate > 0) result.bitRate = registered.bitRate;
  return result;
}

function losslessDisable(state, milliseconds, reason) {
  state.losslessSkipUntil = Date.now() + milliseconds;
  state.losslessSkipReason = reason;
}

/** 设置页「测试连接」:检测 sidecar + amdl 状态,返回 { base, amdlState, amdlUrl }。 */
export async function losslessStatus() {
  const account = playbackClient();
  if (!playback ||
      playback.account.id !== account.id ||
      playback.account.storefront !== account.storefront) {
    if (playback) resetPlayback();
    const entries = loadPersistedPlaybackCache(account.id, account.storefront);
    playback = {
      account,
      songs: new Map(entries),
      pending: new Map(),
      pendingFallbacks: new Map(),
      fallbackToastShown: new Map(),
    };
  }
  const state = playback;
  const helper = alacHelperAttempt(state);
  const base = await helper.ready;
  checkAccount(state);
  // 首次调用可能触发 amdl 惰性拉起(Windows Defender + ARM64 Prism 冷启动给 25s 上限)
  const response = await fetch(`${base}/apple-music/status`, {
    signal: AbortSignal.timeout(25000),
  });
  checkAccount(state);
  const body = (await response.json().catch(() => null)) ?? {};
  const amdlState = body.amdlState ?? "down";
  if (amdlState === "ready") {
    state.losslessSkipUntil = 0;
    state.losslessSkipReason = "";
  }
  return {
    base,
    amdlState,
    amdlUrl: body.amdlUrl ?? null,
    playbackCheck: amdlState === "ready" && body.loginProbe === "alac" ? "probe_passed" : "unverified",
    status: body.status
  };
}

/** 无会话 amdl 状态(signIn / testConnection 用;经单实例 sidecar) */
export async function amdlAuthStatus(opts = {}) {
  const base = await authBase(opts);
  const r = await fetch(`${base}/apple-music/status`, { signal: AbortSignal.timeout(25000) });
  const body = (await r.json().catch(() => null)) ?? {};
  const amdlState = ["ready", "login-required"].includes(body.amdlState) ? body.amdlState : "down";
  // "ready" is the legacy login state. Only a probe can verify quality.
  const loginProbe = ["alac", "non_alac", "tier_mismatch"].includes(body.loginProbe) ? body.loginProbe
    : body.loginProbe ? sanitizeLosslessDetail(body.loginProbe) : "unchecked";
  const startupReason = startupReasons.has(body.startupReason) ? body.startupReason : "";
  return { base, amdlState, loginProbe, probePending: body.loginProbe === "", startupReason, amdlUrl: body.amdlUrl ?? null };
}

function openLoginInBrowser(loginUrl) {
  if (typeof host.openURL !== "function") {
    diagEvent("auth", "open_url_unavailable", {}, { flush: true });
    throw Object.assign(
      error(
        "setup",
        "Apple Music could not open the sign-in window.",
      ),
      { diagnostic: "browser_open_unavailable" },
    );
  }
  try {
    host.openURL(loginUrl);
  } catch {
    diagEvent("auth", "open_url_failed", {}, { flush: true });
    throw Object.assign(
      error(
        "setup",
        "Apple Music could not open the sign-in window.",
      ),
      { diagnostic: "browser_open_failed" },
    );
  }
}

function isWebSignInCancelled(message) {
  return (
    /sign-?in window was closed|closed by|window.*clos/i.test(message) ||
    /(?:user\s+|sign-?in\s+.*|operation\s+)?\bcancell?ed\b/i.test(message)
  );
}

/**
 * 登录用:amdl 未登录时用宿主小登录窗(host.webSignIn)打开 sidecar 极简登录页
 * (等 amdl_login cookie),成功后刷新状态。支持 Windows 缺 WebView2 或 Linux 缺 WebKitGTK 时回退系统浏览器。
 */
export async function amdlSignIn() {
  const status = await amdlAuthStatus({ withDeveloperToken: true, syncConfig: true });
  if (status.amdlState !== "login-required") {
    return { ...status, action: status.amdlState === "ready" ? "ready" : "not-needed" };
  }
  console.log("[lossless] stage=login_route action=engine_login");
  const loginUrl = `${status.base}/login`;
  const cookiesOf = status.base.replace(/\/[0-9a-f]{32}$/, "");
  if (typeof host.webSignIn !== "function" || webViewUnavailableHost === host) {
    openLoginInBrowser(loginUrl);
    return { ...status, action: "opened-browser", hostSignInAborted: false };
  }
  try {
    await host.webSignIn({ url: loginUrl, cookiesOf, until: ["amdl_login"] });
  } catch (cause) {
    const message = String(cause?.message ?? cause ?? "");
    if (isWebSignInCancelled(message)) {
      return { ...status, action: "cancelled" };
    }
    // 宿主 YesPlayMusic v3.2.0 在 webSignIn 报错时会清空 busy 并递增 gen，
    // 按宿主实例记住缺 WebView（如 WebView2 / WebKitGTK），后续登录跳过 webSignIn 直走浏览器回退。
    webViewUnavailableHost = host;
    diagState({ webViewFallback: "yes" });
    diagEvent("auth", "webview_unavailable_fallback", {}, { flush: true });
    openLoginInBrowser(loginUrl);
    return { ...status, action: "opened-browser", hostSignInAborted: true };
  }
  const after = await amdlAuthStatus();
  return { ...after, action: after.amdlState === "ready" ? "signed-in" : "pending" };
}

/** 回退到系统浏览器打开 /login 后轮询等待 amdl 变为 ready(期间保持 sidecar 存活并校验登录代次)。 */
export async function waitForAmdlReady({ timeoutMs = 5 * 60 * 1000, intervalMs = 1000, epoch } = {}) {
  const deadline = Date.now() + timeoutMs;
  let probeDeadline = 0;
  while (Date.now() < deadline) {
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signInEpochWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, intervalMs);
      signInEpochWaiters.add(done);
    });
    if (epoch !== undefined && epoch !== sidecarSignInEpoch) {
      return { amdlState: "cancelled" };
    }
    if (!sharedSidecar) return { amdlState: "down" };
    try {
      const status = await amdlAuthStatus();
      if (epoch !== undefined && epoch !== sidecarSignInEpoch) {
        return { amdlState: "cancelled" };
      }
      if (status.amdlState === "down") return status;
      if (status.amdlState === "ready") {
        // Browser login can finish before the page posts its quality check.
        // Keep older helpers and AAC immediate, and never block login indefinitely.
        if (!status.probePending || policy() === "aac") return status;
        if (!probeDeadline) probeDeadline = Math.min(deadline, Date.now() + 14000);
        if (Date.now() + intervalMs >= probeDeadline) return status;
      }
    } catch {
      // 用户仍在浏览器内操作或瞬时超时,继续等待直到截止
    }
  }
  return { amdlState: "timeout" };
}

/** 一次登录:取 amdl 设备登录产出的 media-user-token(经单实例 sidecar)。 */
export async function amdlMediaToken() {
  const base = await authBase();
  const res = await fetch(`${base}/apple-music/amdl/token`, {
    signal: AbortSignal.timeout(20000),
  });
  const body = (await res.json().catch(() => null)) ?? {};
  if (body.code !== 200 || !body.token) {
    console.log(`[lossless] stage=account_token code=${Number.isInteger(body.code) ? body.code : "invalid_response"}`);
    throw error("setup", "amdl media-user-token unavailable");
  }
  return { token: body.token, account: body.account, region: body.region };
}

/** 登出联动:插件 signOut 时同时登出 amdl(复用已运行 sidecar 并严守宿主 30s 超时上限)。 */
export async function amdlLogout({ timeoutMs = 20000 } = {}) {
  const deadline = Date.now() + Math.max(4000, timeoutMs);
  bumpSignInEpoch();
  try {
    const base = await raceDeadline(authBase(), deadline, "timeout");
    const remaining = deadline - Date.now();
    if (remaining <= 500) throw new Error("timeout");
    const res = await fetch(`${base}/apple-music/amdl/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(remaining),
    });
    const result = await res.json().catch(() => null);
    const confirmed = res.ok && result?.code === 200 && result?.ok !== false;
    const reason = ["ambiguous", "list_error", "no_account_record", "engine_down", "still_logged_in",
      "status_unavailable", "invalid_request"].includes(result?.reason) ? result.reason : "unconfirmed";
    const outcome = confirmed ? (result.skipped ? "already_signed_out" : "ok") : reason;
    console.log(`[lossless] stage=logout result=${outcome}`);
    diagEvent("auth", "engine_logout", { result: outcome }, { flush: true });
    await syncSidecarDiag(base);
    return confirmed;
  } catch {
    console.log("[lossless] stage=logout result=unavailable");
    diagEvent("auth", "engine_logout", { result: "unavailable" }, { flush: true });
    return false;
  } finally {
    stopAuthSidecar({ force: true });
  }
}

function remember(state, id, song) {
  const { songs } = state;
  songs.delete(id);
  songs.set(id, song);
  if (songs.size > cacheLimit) songs.delete(songs.keys().next().value);
  schedulePersistence(state);
}

function schedulePersistence(state) {
  if (state.persistTimer !== undefined) return;
  state.persistTimer = setTimeout(() => {
    state.persistTimer = undefined;
    if (playback !== state) return;
    try {
      state.account.check();
      persistPlaybackCache(state);
    } catch {
      // Keep the in-memory cache if the host cannot persist it.
    }
  }, 1000);
}

function loudnessGain(lkfs) {
  if (!Number.isFinite(lkfs) || lkfs === 0) return 0;
  // YesPlayMusic uses the fallback gain directly. Target Apple Sound Check's -16 LKFS.
  return Math.round((-16 - lkfs) * 100) / 100;
}

function streamGain(loudness) {
  if (!loudness || typeof loudness !== "object") return {};
  const out = {};
  const gain = loudnessGain(loudness.lkfs);
  if (gain) {
    out.gain = gain;
    if (gain > 0 && Number.isFinite(loudness.peak) && loudness.peak > 0) {
      out.peak = loudness.peak;
    }
  }
  const albumGain = loudnessGain(loudness.albumLkfs);
  if (albumGain) {
    out.albumGain = albumGain;
    if (albumGain > 0 && Number.isFinite(loudness.albumPeak) && loudness.albumPeak > 0) {
      out.albumPeak = loudness.albumPeak;
    }
  }
  return out;
}

async function resolveCatalogSong(state, id) {
  const { request, storefront } = state.account;
  const check = () => checkAccount(state);
  try {
    return await resolveAAC(id, request, check);
  } catch (cause) {
    if (!cause?.tryEquivalent) throw cause;
    check();
    const replacement = (await equivalentSongs(storefront, [id])).get(id);
    check();
    if (!replacement || replacement.id === id) throw cause;
    return resolveAAC(replacement.id, request, check);
  }
}

// Keep the upstream selection for normal playback. Additional clear M4A
// candidates are considered only for the same personal upload.
async function playUpload(state, command, id, mode, checkFresh) {
  const deadline = Date.now() + 54000;
  const refreshEpoch = state.refreshEpochs?.get(id) ?? 0;
  const alternatives = new Set();
  const [first] = await Promise.all([
    uploadLink(id, async (...args) => {
      const response = await state.account.request(...args);
      if (mode !== "aac" && response?.songList?.length === 1) {
        for (const asset of response.songList[0].assets ?? []) {
          if (asset.metadata?.fileExtension === "m4a" &&
              /^https:\/\/[a-z0-9.-]+\.blobstore\.apple\.com\//i.test(asset.URL)) {
            alternatives.add(asset.URL);
          }
        }
      }
      return response;
    }),
    helperAttempt(state, command).ready,
  ]);
  checkFresh();
  alternatives.delete(first);
  let fallback;
  let firstFailure;
  for (const link of [first, ...alternatives].slice(0, 3)) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) break;
    checkAccount(state);
    checkFresh();
    if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
    // Helper caches uploads by ID, so never reuse the original key for another asset.
    const key = link === first && !refreshEpoch ? id
      : "i.alt_" + host.crypto.md5((refreshEpoch ? id + "/" + refreshEpoch : id) + "/" + link);
    let registered;
    try {
      registered = await register(state, command, `upload/${key}`, {url:link}, Math.min(remaining, 35000));
    } catch (cause) {
      if (cause.code !== "failed") throw cause;
      firstFailure ??= cause;
      continue;
    }
    const {url, body:{size}} = registered;
    checkFresh();
    const candidate = {url, type:"m4a"};
    if (Number.isSafeInteger(size) && size > 0) candidate.size = size;
    fallback ??= candidate;
    if (mode === "aac") return candidate;
    let alac;
    try {
      alac = await probeUpload(url, size, Math.max(1, deadline - Date.now()));
    } catch {
      // A failed metadata read must not break normal M4A playback.
    }
    checkAccount(state);
    checkFresh();
    if (alac) return {...candidate, quality:"lossless"};
  }
  if (!fallback && firstFailure) throw firstFailure;
  return fallback;
}

async function play(state, command, id, mode, checkFresh) {
  if (isLibrarySong(id)) return playUpload(state, command, id, mode, checkFresh);
  const result = { type: "m4a", quality: "high", bitRate: 256000 };
  const path = `aac/${id}`;
  let song = state.songs.get(id);
  if (song) {
    try {
      const { url, body } = await register(state, command, path, song);
      checkFresh();
      return { ...result, url, ...streamGain(body.loudness) };
    } catch (cause) {
      if (!cause?.stale) throw cause;
      checkFresh();
      state.songs.delete(id);
      schedulePersistence(state);
    }
  }
  [song] = await Promise.all([
    resolveCatalogSong(state, id),
    helperAttempt(state, command).ready,
  ]);
  checkFresh();
  const { url, body } = await register(state, command, path, song);
  checkAccount(state);
  checkFresh();
  remember(state, id, song);
  return { ...result, url, ...streamGain(body.loudness) };
}

function stopLocal() {
  const old = local;
  local = undefined;
  old?.helper?.process?.kill();
}

async function localStream(state, id) {
  const program = helperProgram();
  for (let attempt = 0; ; attempt++) {
    const helper = helperAttempt(state, program);
    const base = await helper.ready;
    checkAccount(state);
    const path = `${base}/${id}.m4a`;
    let response;
    try {
      response = await fetch(path, {method:"HEAD", signal:AbortSignal.timeout(3000)});
      checkAccount(state);
      if (state.helper !== helper) throw new Error("Local helper exited");
    } catch (cause) {
      checkAccount(state);
      if (state.helper !== helper && attempt === 0) continue;
      throw cause;
    }
    if (response.status === 404 || !response.ok) {
      drainResponse(response);
      return null;
    }
    drainResponse(response);
    const version = response.headers.get("X-File-Version");
    if (!/^[a-f0-9]+--?[a-f0-9]+$/.test(version ?? "")) return null;
    const url = path + "?v=" + version;
    const size = Number(response.headers.get("Content-Length"));
    let alac;
    try {
      alac = await probeUpload(url, size);
    } catch {
      checkAccount(state);
      if (state.helper !== helper && attempt === 0) continue;
      return null;
    }
    checkAccount(state);
    return alac ? {url, size, type:"m4a", quality:"lossless"} : null;
  }
}

async function matchLocal(directory, id, mode) {
  const state = local ??= {directory, pending:new Map()};
  if (!state.pending.has(id)) {
    const job = localStream(state, id);
    state.pending.set(id, job);
    const clear = () => { if (state.pending.get(id) === job) state.pending.delete(id); };
    void job.then(clear, clear);
  }
  try {
    return await state.pending.get(id);
  } catch {
    return null;
  } finally {
    checkAccount(state);
    if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
  }
}

// 宿主缓存键不含音质维度(source@account/trackID),设置切换后主动失效一次
let lastPolicyMode = "";
let lastPolicyDirectory = "";

export async function stream({ id }) {
  if (!isCatalogSong(id) && !isLibrarySong(id)) {
    throw error("unavailable", host.t("Apple Music cannot play this song"));
  }
  noteActive();
  const releaseStream = beginStream();
  const streamDeadline = Date.now() + 55000;
  try {
    const mode = policy();
    const directory = mode === "aac" ? "" : normalizeAlacDirectory(host.setting("alacDirectory"));
    if (local && local.directory !== directory) stopLocal();
    if (lastPolicyMode && (lastPolicyMode !== mode || lastPolicyDirectory !== directory)) {
      const tier = { aac: 0, lossless: 1, hires: 2 };
      const prevTier = tier[lastPolicyMode] ?? 1;
      const newTier = tier[mode] ?? 1;
      // 档位缓存策略(用户决定,2026-12-22):向下切档不失效缓存——宿主缓存键
      // 无档位维度,已有高档位完整缓存则直接播放(优于所选档位);无缓存或缓存
      // 不完整时宿主会重新向插件取流,自然按当前档位解析。向上切档必须失效,
      // 否则低档位缓存会挡住更高档位的重新解析。本地目录变更仍照常失效。
      if (newTier > prevTier || lastPolicyDirectory !== directory) {
        host.cache?.invalidate?.("stream");
      }
    }
    lastPolicyMode = mode;
    lastPolicyDirectory = directory;
    if (directory && isCatalogSong(id)) {
      const found = await matchLocal(directory, id, mode);
      if (found) {
        diagEvent("stream", "local_alac_hit", { id, size: found.size || 0 });
        return found;
      }
    }
    const account = playbackClient();
    const command = helperProgram();
    if (playback && (playback.account.id !== account.id ||
        playback.account.storefront !== account.storefront)) resetPlayback();
    if (!playback) {
      const entries = loadPersistedPlaybackCache(account.id, account.storefront);
      playback = {
        account,
        songs: new Map(entries),
        pending: new Map(),
        pendingFallbacks: new Map(),
        fallbackToastShown: new Map(),
      };
    }
    const state = playback;
    const streamRefreshEpoch = state.refreshEpochs?.get(id) ?? 0;
    const checkStreamFresh = () => {
      if ((state.refreshEpochs?.get(id) ?? 0) !== streamRefreshEpoch) {
        throw error("failed", host.t("Source refreshed. Replay the song."));
      }
    };

    let fallbackNotice = "";
    // AAC 与在线无损共用本机程序权限。明确拒绝时直接返回设置提示。
    if (mode !== "aac" && isCatalogSong(id)) {
      if (!onlineLosslessSupported()) {
        if (!state.losslessUnsupportedLogged) {
          state.losslessUnsupportedLogged = true;
          console.log(
            `[playback] online lossless is not supported on ${host.platform}/${host.arch}; using AAC`,
          );
        }
      } else if (state.losslessSkipUntil > Date.now()) {
        console.log(
          `[playback] ${id} skipping online lossless (backend unavailable): ` +
          `${state.losslessSkipReason}`
        );
      } else {
        const key = "alac/" + mode + "/" + id;
        let job = state.pending.get(key);
        if (!job) {
          // 严守宿主 60s stream 硬上限:为无损失败回退 AAC 预留至少 18s
          const losslessBudget = Math.min(28000, Math.max(8000, streamDeadline - Date.now() - 18000));
          job = playCatalogLossless(state, id, mode, losslessMaxRate(mode), losslessBudget, checkStreamFresh);
          state.pending.set(key, job);
          const done = () => { if (state.pending.get(key) === job) state.pending.delete(key); };
          void job.then(done, done);
        }
        try {
          return await job;
        } catch (cause) {
          checkAccount(state);
          checkStreamFresh();
          if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
          state.reportedAlac = false;
          if (cause?.diagnostic === "process_denied") {
            clearPendingFallback(state, id);
            diagEvent("stream", "lossless_fail", {
              id, tier: mode, reason: cause.diagnostic,
            }, { flush: true });
            throw cause;
          }
          const reason = cause?.amdlLogin ? "login_required" : cause?.amdlUnavailable ? "engine_down"
            : cause?.code === "setup" ? "helper_start_failed" : "prepare_failed";
          if (cause?.amdlLogin || cause?.amdlUnavailable || cause?.code === "setup") {
            losslessDisable(state, 5 * 60 * 1000, reason);
            diagState({ losslessSkipActive: reason });
          }
          const detail = cause?.detail ? ` (${cause.detail})` : "";
          fallbackNotice = playbackNotice(detail) || (cause?.amdlLogin
            ? tr("Lossless engine not signed in.", "无损引擎未登录。")
            : tr("Online lossless unavailable.", "在线无损不可用。"));
          console.log(
            `[playback] ${id} online lossless (${mode}) unavailable, falling back to AAC: ` +
            `stage=stream_prepare reason=${reason}${detail}`
          );
          diagEvent("stream", "lossless_fail", {
            id,
            tier: mode,
            reason,
            detail: cause?.detail || "",
          }, { flush: true });
          void syncCurrentSidecarDiag();
        }
      }
    }
    const key = mode + "/" + id;
    let job = state.pending.get(key);
    if (!job) {
      job = play(state, command, id, mode, checkStreamFresh);
      state.pending.set(key, job);
      const done = () => { if (state.pending.get(key) === job) state.pending.delete(key); };
      void job.then(done, done);
    }
    try {
      const result = await job;
      checkAccount(state);
      checkStreamFresh();
      if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
      if (fallbackNotice) {
        const currentTrack = await isCurrentPlaybackTrack(id);
        if (currentTrack) {
          clearPendingFallback(state, id);
          showFallbackToast(state, id, fallbackNotice, mode, "stream");
        } else {
          rememberPendingFallback(state, id, fallbackNotice, mode);
          diagEvent("stream", "aac_fallback_ok", {
            id: isLibrarySong(id) ? "upload" : id,
            tier: mode,
            notice: "suppressed_noncurrent",
            trigger: "stream",
          }, { flush: true });
        }
      } else {
        diagEvent("stream", isLibrarySong(id) ? "upload_ok" : "aac_ok", {
          id: isLibrarySong(id) ? "upload" : id,
          quality: result?.quality || "high",
          tier: mode,
        });
      }
      return result;
    } catch (aacErr) {
      if (aacErr?.diagnostic === "process_denied") clearPendingFallback(state, id);
      diagEvent("stream", isLibrarySong(id) ? "upload_fail" : "aac_fail", {
        id: isLibrarySong(id) ? "upload" : id,
        tier: mode,
        code: aacErr?.code || "error",
        status: aacErr?.status || 0,
      }, { flush: true });
      throw aacErr;
    } finally {
      checkAccount(state);
    }
  } finally {
    releaseStream();
  }
}
