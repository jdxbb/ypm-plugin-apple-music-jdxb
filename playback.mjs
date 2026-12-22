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

/** 档位 → 在线 ALAC 采样率上限(苹果音乐官方参数) */
function losslessMaxRate(mode) {
  return mode === "hires" ? 192000 : 48000;
}

const cacheKey = "appleMusicPlaybackCache";
const playbackCacheFile = "playback-cache-v1.json";
const cacheLimit = 3000;
let playback;
let local;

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
  stopAuthSidecar();
  const previous = playback;
  playback = undefined;
  if (previous?.persistTimer !== undefined) clearTimeout(previous.persistTimer);
  previous?.helper?.process?.kill();
  previous?.alacHelper?.process?.kill();
  clearPersistedPlaybackCache();
}

onSessionReset(resetPlayback);

function helperProgram() {
  const x64 =
    host.arch === "amd64" || host.arch === "x64" || host.arch === "x86_64";
  if (host.platform === "windows" && x64) return "bin/amhelper.exe";
  if (host.platform === "darwin" && host.arch === "arm64")
    return "bin/amhelper";
  if (host.platform === "darwin" && x64) return "bin/amhelper-macos-x64";
  if (host.platform === "linux" && x64) return "bin/amhelper-linux-x64";
  throw error(
    "unsupported",
    "Apple Music playback supports Windows x64, macOS Apple Silicon and Intel, and Linux x64 in this plugin.",
  );
}

function checkAccount(state) {
  if (state.authOnly) return; // 登录/探测用的无会话 sidecar
  if (state.directory) {
    if (local !== state || state.directory !== host.setting("alacDirectory").trim())
      throw error("failed", "Quality changed. Please retry.");
    return;
  }
  if (playback !== state)
    throw error("signIn", "The Apple Music account changed.");
  state.account.check();
}

async function startHelper(state, attempt, command, config) {
  let timer;
  try {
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
      if (exitCode !== 0)
        throw new Error("Could not restore playback helper permission");
      attempt.process = undefined;
      child = host.spawn(command, []);
    }
    attempt.process = child;
    const onExit = () => {
      if (state.helper === attempt) state.helper = undefined;
      if (state.alacHelper === attempt) state.alacHelper = undefined;
      if (state.authOnly && authSidecar === attempt) authSidecar = undefined;
      return null;
    };
    const stopped = child.wait().then(onExit, onExit);
    const line0 = config ?? (state.directory ? {directory:state.directory}
      : {uploads:`${host.dataDir}/uploads-${host.crypto.md5(state.account.id)}`});
    child.write(JSON.stringify(line0) + "\n");
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 5000);
    });
    const line = await Promise.race([child.readLine(), stopped, timeout]);
    checkAccount(state);
    const hello = line ? JSON.parse(line) : null;
    if (
      (state.helper !== attempt && state.alacHelper !== attempt) ||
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
    attempt.process?.kill();
    checkAccount(state);
    if (/allow/i.test(cause?.message ?? "")) {
      throw error(
        "setup",
        "Allow Apple Music to start programs in its settings, to play songs",
      );
    }
    throw error(
      "setup",
      "The Apple Music playback helper could not start. Check the plugin's permission to run programs and the helper's executable permission on macOS or Linux.",
    );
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
// 在线 ALAC:amserver sidecar 作为第二个授权外部进程(amhelper 生命周期同款)。
// 无损档先经 amdl songUrl 预检(sidecar 内部 resolve + 全曲计划),宿主拉流前即可
// 决定回退;prefer 记录降级原因,strict 直接失败。
// ---------------------------------------------------------------------------

function alacHelperAttempt(state) {
  checkAccount(state);
  if (!state.alacHelper) {
    const helper = {};
    state.alacHelper = helper;
    helper.ready = startHelper(state, helper, "bin/amserver", {
      cacheDir: `${host.dataDir}/amserver-cache`,
      storefront: state.account.storefront
    });
    return helper;
  }
  return state.alacHelper;
}

// ---- 无会话 sidecar(登录/档位自检用;不依赖账号会话,测完即停) ----
let authSidecar = undefined;

function authSidecarAttempt() {
  if (!authSidecar) {
    const state = { authOnly: true };
    const helper = { state };
    state.alacHelper = helper;
    helper.ready = (async () => {
      let developerToken = "";
      try {
        developerToken = await currentDeveloperToken();
      } catch {
        // 无开发者令牌时登录页的「账号连接」检查会报不可用;不影响档位自检
      }
      return startHelper(state, helper, "bin/amserver", {
        cacheDir: `${host.dataDir}/amserver-cache`,
        audioPolicy: policy(),
        language: typeof host.language === "function" ? host.language() : "",
        developerToken
      });
    })().catch((err) => {
      if (authSidecar === helper) authSidecar = undefined;
      throw err;
    });
    authSidecar = helper;
  }
  return authSidecar;
}

async function authBase() {
  return authSidecarAttempt().ready;
}

export function stopAuthSidecar() {
  const helper = authSidecar;
  authSidecar = undefined;
  try {
    helper?.process?.kill();
  } catch {
    /* 已退出 */
  }
}

/** B1.5 档位自检的固定测试曲:《听见下雨的声音》(周杰伦,944321451)——
 *  实测有 Hi-Res 96kHz/24bit + 无损 48kHz/24bit + AAC 全档位。 */
export const TIER_TEST_SONG = "944321451";

/**
 * 档位自检:只调 amdl resolve(不拉分段),返回实际到手参数:
 * { code:200, codec, rate, bits, quality, requested, fallback } 或 { code, message }。
 */
export async function probeTier(mode, songId = TIER_TEST_SONG) {
  const maxRate = losslessMaxRate(mode);
  const base = await authBase();
  const res = await fetch(`${base}/apple-music/amdl/probe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: songId, maxRate }),
    signal: AbortSignal.timeout(12000)
  });
  return (await res.json().catch(() => null)) ?? { code: 502, message: "bad response" };
}

async function registerSongUrl(state, id, maxRate) {
  for (let attempt = 0; ; attempt++) {
    const helper = alacHelperAttempt(state);
    const base = await helper.ready;
    checkAccount(state);
    try {
      const post = (path) => fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, maxRate }),
        signal: AbortSignal.timeout(20000)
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
            { amdlUnavailable: true }
          );
        }
        throw error("failed", "The online lossless helper could not prepare this song.");
      }
      return { url: body.url, size: body.size };
    } catch (cause) {
      checkAccount(state);
      if (state.alacHelper !== helper && attempt === 0) continue;
      if (cause?.amdlLogin || cause?.amdlUnavailable) throw cause;
      throw error("failed", "The online lossless helper could not prepare this song.");
    }
  }
}

async function playCatalogLossless(state, id, mode, maxRate) {
  const registered = await registerSongUrl(state, id, maxRate);
  if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
  checkAccount(state);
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
  // 0.1.18:amdl 唯一后端;状态就绪即解除 5 分钟跳过窗口(刚登录立即生效)
  // 首次调用可能触发 amdl 惰性拉起(冷启动),给 15s 上限
  const response = await fetch(`${base}/apple-music/status`, {
    signal: AbortSignal.timeout(15000)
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
    status: body.status
  };
}

/**
 * 登录流程(插件 signIn)用:amdl 未登录时用宿主小登录窗(host.webSignIn)打开
 * sidecar 极简登录页(等 amdl_login cookie),成功后刷新状态。
 * 返回 { action: 'ready' | 'not-needed' | 'signed-in' | 'pending' | 'cancelled' | 'opened-browser', ... }
 */
/** 无会话 amdl 状态(signIn / testConnection 用;经 auth sidecar) */
export async function amdlAuthStatus() {
  const base = await authBase();
  const r = await fetch(`${base}/apple-music/status`, { signal: AbortSignal.timeout(15000) });
  const body = (await r.json().catch(() => null)) ?? {};
  return { base, amdlState: body.amdlState ?? "down", amdlUrl: body.amdlUrl ?? null };
}

/**
 * 登录用:amdl 未登录时用宿主小登录窗(host.webSignIn)打开 sidecar 极简登录页
 * (等 amdl_login cookie),成功后刷新状态。不依赖账号会话(auth sidecar)。
 */
export async function amdlSignIn() {
  const status = await amdlAuthStatus();
  if (status.amdlState !== "login-required") {
    return { ...status, action: status.amdlState === "ready" ? "ready" : "not-needed" };
  }
  const loginUrl = `${status.base}/login`;
  const cookiesOf = status.base.replace(/\/[0-9a-f]{32}$/, "");
  if (typeof host.webSignIn !== "function") {
    host.openURL(loginUrl);
    return { ...status, action: "opened-browser" };
  }
  try {
    await host.webSignIn({ url: loginUrl, cookiesOf, until: ["amdl_login"] });
  } catch (cause) {
    const message = String(cause?.message ?? cause ?? "");
    if (/cancel|closed by|window.*clos/i.test(message)) {
      return { ...status, action: "cancelled" };
    }
    host.openURL(loginUrl);
    return { ...status, action: "opened-browser" };
  }
  const after = await amdlAuthStatus();
  return { ...after, action: after.amdlState === "ready" ? "signed-in" : "pending" };
}

/** 一次登录:取 amdl 设备登录产出的 media-user-token(经 auth sidecar)。 */
export async function amdlMediaToken() {
  const base = await authBase();
  const res = await fetch(`${base}/apple-music/amdl/token`, {
    signal: AbortSignal.timeout(12000)
  });
  const body = (await res.json().catch(() => null)) ?? {};
  if (body.code !== 200 || !body.token) {
    throw error("setup", String(body.message || "amdl media-user-token unavailable"));
  }
  return { token: body.token, account: body.account, region: body.region };
}

/** 登出联动:插件 signOut 时同时登出 amdl(失败忽略,不阻塞插件登出)。 */
export async function amdlLogout() {
  try {
    const base = await authBase();
    const res = await fetch(`${base}/apple-music/amdl/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(12000)
    });
    await res.json().catch(() => null);
  } catch {
    /* 忽略:登出联动失败不阻塞插件登出 */
  } finally {
    stopAuthSidecar();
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
  const program = helperProgram().replace("amhelper", "amlocal");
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
let lastPolicyFingerprint = "";

export async function stream({ id }) {
  if (!isCatalogSong(id) && !isLibrarySong(id)) {
    throw error("unavailable", "Apple Music won't play this song");
  }
  noteActive();
  const releaseStream = beginStream();
  try {
    const mode = policy();
    const directory = mode === "aac" ? "" : host.setting("alacDirectory").trim();
    if (local && local.directory !== directory) stopLocal();
    const fingerprint = mode + "|" + directory;
    if (lastPolicyFingerprint && lastPolicyFingerprint !== fingerprint) {
      const prev = lastPolicyFingerprint.split("|");
      const tier = { aac: 0, lossless: 1, hires: 2 };
      const prevTier = tier[prev[0]] ?? 1;
      const newTier = tier[mode] ?? 1;
      // 档位缓存策略(用户决定,2026-12-22):向下切档不失效缓存——宿主缓存键
      // 无档位维度,已有高档位完整缓存则直接播放(优于所选档位);无缓存或缓存
      // 不完整时宿主会重新向插件取流,自然按当前档位解析。向上切档必须失效,
      // 否则低档位缓存会挡住更高档位的重新解析。本地目录变更仍照常失效。
      if (newTier > prevTier || prev[1] !== directory) {
        host.cache?.invalidate?.("stream");
      }
    }
    lastPolicyFingerprint = fingerprint;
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
      if (state.losslessSkipUntil > Date.now()) {
        console.log(
          `[playback] ${id} skipping online lossless (backend unavailable): ` +
          `${state.losslessSkipReason}`
        );
      } else {
        const key = "alac/" + mode + "/" + id;
        let job = state.pending.get(key);
        if (!job) {
          job = playCatalogLossless(state, id, mode, losslessMaxRate(mode));
          state.pending.set(key, job);
          const done = () => state.pending.delete(key);
          void job.then(done, done);
        }
        try {
          return await job;
        } catch (cause) {
          checkAccount(state);
          if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
          if (cause?.amdlLogin || cause?.amdlUnavailable) {
            losslessDisable(state, 5 * 60 * 1000, cause.message);
          }
          console.log(
            `[playback] ${id} online lossless (${mode}) unavailable, falling back to AAC: ` +
            `${cause?.code ?? "failed"} ${cause?.message ?? cause}`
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
