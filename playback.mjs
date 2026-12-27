import { error, playbackClient, onSessionReset } from "./account.mjs";
import { currentDeveloperToken } from "./apple-api.mjs";
import { equivalentSongs } from "./catalog.mjs";
import { resolveAAC, uploadLink } from "./mygo-playback.mjs";

import { isCatalogSong, isLibrarySong } from "./models.mjs";

import { probeUpload } from "./alac.mjs";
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

/** 在线无损(内置 amdl 引擎)随包支持 macOS Apple Silicon 与 Windows x64/ARM64(ARM64 经 Win11 x64 模拟层)。 */
export function onlineLosslessSupported() {
  if (typeof host !== "object" || host === null) return false;
  const x64 =
    host.arch === "amd64" || host.arch === "x64" || host.arch === "x86_64";
  if (host.platform === "darwin" && host.arch === "arm64") return true;
  if (host.platform === "windows" && (x64 || host.arch === "arm64")) return true;
  return false;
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

function helperProgram() {
  const x64 =
    host.arch === "amd64" || host.arch === "x64" || host.arch === "x86_64";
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
    return `http://127.0.0.1:${hello.port}/${hello.secret}`;
  } catch (cause) {
    if (state.helper === attempt) state.helper = undefined;
    if (state.alacHelper === attempt) state.alacHelper = undefined;
    if (playback?.alacHelper === attempt) playback.alacHelper = undefined;
    if (sharedSidecar === attempt) sharedSidecar = undefined;
    attempt.process?.kill();
    checkAccount(state);
    if (/allow/i.test(cause?.message ?? "")) {
      throw Object.assign(error(
        "setup",
        "Allow Apple Music to start programs in its settings, to play songs",
      ), { diagnostic: "process_denied" });
    }
    throw Object.assign(error(
      "setup",
      "The Apple Music playback helper could not start. Check the plugin's permission to run programs, executable permission on macOS/Linux, or antivirus/Defender on Windows.",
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
            "The Apple Music playback helper could not prepare this song.",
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
        "The Apple Music playback helper could not prepare this song.",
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
      throw error("failed", "The online lossless helper could not prepare this song.");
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
      throw error("setup", "The amdl backend is unavailable on this platform. Use AAC quality.");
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
      throw error("setup", "The amdl backend is unavailable on this platform. Use AAC quality.");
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

/** B1.5 档位自检的固定测试曲:《听见下雨的声音》(周杰伦,944321451)——
 *  实测有 Hi-Res 96kHz/24bit + 无损 48kHz/24bit + AAC 全档位。 */
export const TIER_TEST_SONG = "944321451";

/**
 * 档位自检:只调 amdl resolve(不拉分段),返回实际到手参数:
 * { code:200, codec, rate, bits, quality, requested, fallback } 或 { code, message }。
 */
export async function probeTier(mode, songId = TIER_TEST_SONG, { timeoutMs = 20000 } = {}) {
  const maxRate = losslessMaxRate(mode);
  const deadline = Date.now() + Math.max(3000, timeoutMs);
  const base = await raceDeadline(authBase(), deadline, "timeout");
  const remaining = deadline - Date.now();
  if (remaining <= 500) throw new Error("timeout");
  const res = await fetch(`${base}/apple-music/amdl/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: songId, maxRate }),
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
  /^reason=(?:needs_login|device_limit_reached|multiple_flags|multiple_accounts|unspecified|no_account_record|status_unavailable)$/,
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
  const zh = /^zh/i.test(host.language?.() ?? "");
  if (detail.includes("reason=needs_login")) return zh ? "播放会话失效，请退出后重新登录。" : "Playback session expired. Sign out and sign in again.";
  if (detail.includes("reason=device_limit_reached")) return zh ? "设备授权已达上限。" : "Device authorization limit reached.";
  if (detail.includes("category=account")) return zh ? "播放授权失败，具体原因未确认。" : "Playback authorization failed. Cause unknown.";
  return "";
}

function losslessPrepareError(detail) {
  const clean = sanitizeLosslessDetail(detail);
  const err = error("failed", "The online lossless helper could not prepare this song.");
  return clean ? Object.assign(err, { detail: clean }) : err;
}

async function registerSongUrl(state, id, maxRate, budgetMs = 28000) {
  const deadline = Date.now() + Math.max(8000, budgetMs);
  for (let attempt = 0; ; attempt++) {
    const helper = alacHelperAttempt(state);
    const base = await raceDeadline(
      helper.ready,
      deadline,
      "The online lossless helper could not prepare this song.",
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
            error("setup", "Online lossless needs a sign-in. Use the plugin's Sign In button, then try again."),
            { amdlLogin: true }
          );
        }
        if (message.startsWith("AMDL_UNAVAILABLE")) {
          throw Object.assign(
            error("setup", "The amdl backend is unavailable on this platform. Use AAC quality."),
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
      return { url: body.url, size: body.size };
    } catch (cause) {
      checkAccount(state);
      if (state.alacHelper !== helper && attempt === 0 && deadline - Date.now() > 4000) continue;
      if (cause?.amdlLogin || cause?.amdlUnavailable || cause?.detail) throw cause;
      throw losslessPrepareError(cause?.message ?? cause);
    }
  }
}

async function playCatalogLossless(state, id, mode, maxRate, budgetMs) {
  const registered = await registerSongUrl(state, id, maxRate, budgetMs);
  if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
  checkAccount(state);
  if (!state.reportedAlac || state.lastNotice) {
    console.log(`[lossless] stage=stream_prepare tier=${mode} result=alac`);
    state.reportedAlac = true;
    state.lastNotice = "";
  }
  const result = { url: registered.url, type: "m4a", quality: "lossless" };
  // size 供宿主缓存元数据使用(Size 归真;缺失时宿主记录 0)
  if (Number.isSafeInteger(registered.size) && registered.size > 0) result.size = registered.size;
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
    playback = { account, songs: new Map(entries), pending: new Map() };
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

/**
 * 登录用:amdl 未登录时用宿主小登录窗(host.webSignIn)打开 sidecar 极简登录页
 * (等 amdl_login cookie),成功后刷新状态。支持 Windows 缺 WebView2 时回退系统浏览器。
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
    host.openURL(loginUrl);
    return { ...status, action: "opened-browser", hostSignInAborted: false };
  }
  try {
    await host.webSignIn({ url: loginUrl, cookiesOf, until: ["amdl_login"] });
  } catch (cause) {
    const message = String(cause?.message ?? cause ?? "");
    if (/cancel|closed by|window.*clos/i.test(message)) {
      return { ...status, action: "cancelled" };
    }
    // 宿主 YesPlayMusic v3.2.0 在 webSignIn 报错时会清空 busy 并递增 gen，
    // 按宿主实例记住缺 WebView2，后续登录跳过 webSignIn 直走浏览器回退。
    webViewUnavailableHost = host;
    host.openURL(loginUrl);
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
    return confirmed;
  } catch {
    console.log("[lossless] stage=logout result=unavailable");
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

function streamGain(loudness) {
  const lkfs = loudness?.lkfs;
  if (!Number.isFinite(lkfs) || lkfs === 0) return {};
  // YesPlayMusic uses the fallback gain directly. Target Apple Sound Check's -16 LKFS.
  const gain = Math.round((-16 - lkfs) * 100) / 100;
  if (!gain) return {};
  const peak = loudness?.peak;
  return gain > 0 && Number.isFinite(peak) && peak > 0
    ? { gain, peak }
    : { gain };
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
async function playUpload(state, command, id, mode) {
  const deadline = Date.now() + 54000;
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
  alternatives.delete(first);
  let fallback;
  let firstFailure;
  for (const link of [first, ...alternatives].slice(0, 3)) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) break;
    checkAccount(state);
    if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
    // Helper caches uploads by ID, so never reuse the original key for another asset.
    const key = link === first ? id : "i.alt_" + host.crypto.md5(id + "/" + link);
    let registered;
    try {
      registered = await register(state, command, `upload/${key}`, {url:link}, Math.min(remaining, 35000));
    } catch (cause) {
      if (cause.code !== "failed") throw cause;
      firstFailure ??= cause;
      continue;
    }
    const {url, body:{size}} = registered;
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
    if (alac) return {...candidate, quality:"lossless"};
  }
  if (!fallback && firstFailure) throw firstFailure;
  return fallback;
}

async function play(state, command, id, mode) {
  if (isLibrarySong(id)) return playUpload(state, command, id, mode);
  const result = { type: "m4a", quality: "high", bitRate: 256000 };
  const path = `aac/${id}`;
  let song = state.songs.get(id);
  if (song) {
    try {
      const { url, body } = await register(state, command, path, song);
      return { ...result, url, ...streamGain(body.loudness) };
    } catch (cause) {
      if (!cause?.stale) throw cause;
      state.songs.delete(id);
      schedulePersistence(state);
    }
  }
  [song] = await Promise.all([
    resolveCatalogSong(state, id),
    helperAttempt(state, command).ready,
  ]);
  const { url, body } = await register(state, command, path, song);
  checkAccount(state);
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
    const clear = () => state.pending.delete(id);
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
    throw error("unavailable", "Apple Music won't play this song");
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
      if (found) return found;
    }
    const account = playbackClient();
    const command = helperProgram();
    if (playback && (playback.account.id !== account.id ||
        playback.account.storefront !== account.storefront)) resetPlayback();
    if (!playback) {
      const entries = loadPersistedPlaybackCache(account.id, account.storefront);
      playback = { account, songs: new Map(entries), pending: new Map() };
    }
    const state = playback;

    // 在线 ALAC(lossless/hires 两档,失败一律记录原因并回退 AAC)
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
          job = playCatalogLossless(state, id, mode, losslessMaxRate(mode), losslessBudget);
          state.pending.set(key, job);
          const done = () => state.pending.delete(key);
          void job.then(done, done);
        }
        try {
          return await job;
        } catch (cause) {
          checkAccount(state);
          if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
          state.reportedAlac = false;
          const reason = cause?.amdlLogin ? "login_required" : cause?.amdlUnavailable ? "engine_down"
            : cause?.diagnostic === "process_denied" ? "process_denied"
            : cause?.code === "setup" ? "helper_start_failed" : "prepare_failed";
          if (cause?.amdlLogin || cause?.amdlUnavailable || cause?.code === "setup") {
            losslessDisable(state, 5 * 60 * 1000, reason);
          }
          const detail = cause?.detail ? ` (${cause.detail})` : "";
          const notice = playbackNotice(detail);
          if (notice && state.lastNotice !== notice) {
            state.lastNotice = notice;
            try { host.ui?.toast?.(notice); } catch {}
          }
          console.log(
            `[playback] ${id} online lossless (${mode}) unavailable, falling back to AAC: ` +
            `stage=stream_prepare reason=${reason}${detail}`
          );
        }
      }
    }
    const key = mode + "/" + id;
    let job = state.pending.get(key);
    if (!job) {
      job = play(state, command, id, mode);
      state.pending.set(key, job);
      const done = () => state.pending.delete(key);
      void job.then(done, done);
    }
    try {
      const result = await job;
      if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
      return result;
    } finally {
      checkAccount(state);
    }
  } finally {
    releaseStream();
  }
}
