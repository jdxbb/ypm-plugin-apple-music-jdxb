import {
  checkedApiPath,
  error,
  probeCatalogHealth,
  publicCatalog,
  requestApple,
  requestPlayback,
  sendListeningEvent,
  userAgent,
  webOrigin,
} from "./apple-api.mjs";
import { dedupeAlbumRecords } from "./album-dedupe.mjs";
import { localizeJapaneseAlbumTitles, localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { artworkUrl, toItem, toTrack } from "./models.mjs";
import { diagEvent } from "./diag.mjs";
import { notifyPlatformOnce } from "./lossless-bundle.mjs";

export { error, publicCatalog } from "./apple-api.mjs";

const sessionKey = "appleMusicAccount";
const profileKey = "appleMusicProfile";
const signedOutManualKey = "appleMusicSignedOutManualToken";
const versionCacheKey = "appleMusicPluginCacheVersion";
const similarCacheVersionKey = "appleMusicSimilarCacheVersion";
export const similarCacheVersion = "station-radio-v3";
export const pluginCacheVersion = "0.3.0";
export const ALL_DATA_CACHE_ROOTS = [
  "home",
  "browse",
  "profile",
  "hotSearches",
  "library",
  "album",
  "artist",
  "playlist",
  "lyrics",
  "similar",
];
const storefrontPath = "/v1/me/storefront";
const profileKept = 24 * 60 * 60 * 1000;
const sessionVerifyTtlMs = 6 * 60 * 60 * 1000;
const accountVerifyTimeoutMs = 6_000;
const verifyRetryDelayMs = 250;
const profileRequestTimeoutMs = 8_000;
const signInProfileTimeoutMs = 4_000;

let loginAttempt = 0;
let sessionGeneration = 0;
let profileRequest;
const sessionResetters = [];

export function onSessionReset(reset) {
  sessionResetters.push(reset);
}

function savedSession() {
  return host.storage.get(sessionKey);
}

function currentSession(id, generation) {
  const session = savedSession();
  if (session?.id !== id || generation !== sessionGeneration) {
    throw error("signIn", "The Apple Music account changed.");
  }
  return session;
}

function asAccount(session) {
  const profile = host.storage.get(profileKey);
  const region = session.storefront.toUpperCase();
  return {
    id: session.id,
    name:
      profile?.id === session.id && profile.name
        ? profile.name
        : `Apple Music (${region})`,
    ...(profile?.id === session.id && profile.imageUrl
      ? { imageUrl: profile.imageUrl }
      : {}),
  };
}

function cookieValue(cookie, name) {
  if (typeof cookie !== "string") return "";
  for (const part of cookie.split(";")) {
    const at = part.indexOf("=");
    if (at <= 0 || part.slice(0, at).trim() !== name) continue;
    const value = part.slice(at + 1).trim().replace(/^"(.*)"$/, "$1");
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return "";
}

function validUserToken(token) {
  return typeof token === "string" && /^[\x21-\x7e]{1,8192}$/.test(token);
}

function normalizeManualUserToken(raw) {
  if (typeof raw !== "string") return "";
  let value = raw.trim();
  if (!value) return "";
  const cookieMatch = value.match(/(?:^|;\s*)media-user-token\s*=\s*([^;]+)/i);
  if (cookieMatch) value = cookieMatch[1].trim();
  value = value.replace(/^"(.*)"$/, "$1").trim();
  try {
    const decoded = decodeURIComponent(value);
    if (validUserToken(decoded)) value = decoded;
  } catch {
    // Keep raw token when it contains unescaped percent sequences.
  }
  return value;
}

function readManualTokenSetting(settings) {
  const raw = settings && Object.prototype.hasOwnProperty.call(settings, "mediaUserToken")
    ? settings.mediaUserToken
    : typeof host.setting === "function"
      ? host.setting("mediaUserToken")
      : "";
  return normalizeManualUserToken(raw);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readStorefront(result) {
  const id = result?.data?.[0]?.id;
  if (typeof id !== "string" || !/^[a-z]{2}$/.test(id)) {
    throw error("failed", "Apple Music did not return a storefront.");
  }
  return id;
}

async function verifySession(userToken, { signal } = {}) {
  return readStorefront(
    await requestApple(checkedApiPath(storefrontPath).href, { userToken, signal }),
  );
}

function replaceSession(session) {
  sessionGeneration++;
  if (session) host.storage.set(sessionKey, session);
  else host.storage.remove(sessionKey);
  host.storage.remove(profileKey);
  for (const reset of sessionResetters) reset();
}

function commitSignIn(userToken, storefront, { source = "web", verifiedAt = Date.now() } = {}) {
  const session = {
    id: host.crypto.md5(userToken),
    storefront,
    userToken,
    source,
    verifiedAt,
  };
  host.storage.remove?.(signedOutManualKey);
  if (savedSession()?.id === session.id) host.storage.set(sessionKey, session);
  else replaceSession(session);
  return session;
}

async function waitProfileBriefly(session, generation) {
  let timer;
  try {
    await Promise.race([
      rememberProfile(session, generation).catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, signInProfileTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function storeProfile(session, [social, own]) {
  const attributes = social.value?.data?.[0]?.attributes;
  const name = attributes?.name?.trim();
  const signature =
    typeof attributes?.bio === "string" ? attributes.bio : undefined;
  const imageUrl = artworkUrl(
    attributes?.artwork ?? own.value?.data?.[0]?.attributes?.avatarArtwork,
    300,
  );
  if (
    name ||
    imageUrl ||
    social.status === "fulfilled" ||
    own.status === "fulfilled"
  ) {
    host.storage.set(profileKey, {
      id: session.id,
      name,
      imageUrl,
      signature,
      at: Date.now(),
    });
  }
}

/** 资料的两个 amp-api 请求(不依赖已落盘会话;供并行预取用) */
function profileRequests(userToken) {
  const signal = AbortSignal.timeout(profileRequestTimeoutMs);
  return Promise.allSettled([
    requestApple(checkedApiPath("/v1/me/social-profile").href, { userToken, signal }),
    requestApple(checkedApiPath("/v1/me/account").href, { userToken, signal }),
  ]);
}

async function rememberProfile(session, generation) {
  const kept = host.storage.get(profileKey);
  if (kept?.id === session.id && Date.now() - kept.at < profileKept) return;
  if (profileRequest?.generation === generation) return profileRequest.job;

  const client = makeClient(session, generation);
  const job = (async () => {
    const results = await Promise.allSettled([
      client.get("/v1/me/social-profile", { signal: AbortSignal.timeout(profileRequestTimeoutMs) }),
      client.get("/v1/me/account", { signal: AbortSignal.timeout(profileRequestTimeoutMs) }),
    ]);
    if (generation !== sessionGeneration) return;
    storeProfile(session, results);
  })();
  profileRequest = { generation, job };
  const done = () => {
    if (profileRequest?.job === job) profileRequest = undefined;
  };
  void job.then(done, done);
  return job;
}

function saveVerifiedSession(session, generation, storefront) {
  const latest = currentSession(session.id, generation);
  host.storage.set(sessionKey, {
    ...latest,
    storefront,
    verifiedAt: Date.now(),
  });
}

export async function account() {
  const metadataCacheKey = "appleMusicEquivalentMetadataCache";
  if (host.cache?.invalidate) {
    let dataCacheInvalidated = false;
    const similarCacheNeedsMigration = host.storage.get(similarCacheVersionKey) !== similarCacheVersion;
    if (!host.storage.get(metadataCacheKey)) {
      host.cache.invalidate(ALL_DATA_CACHE_ROOTS);
      host.storage.set(metadataCacheKey, true);
      host.storage.set(versionCacheKey, pluginCacheVersion);
      dataCacheInvalidated = true;
    } else if (host.storage.get(versionCacheKey) !== pluginCacheVersion) {
      host.cache.invalidate(ALL_DATA_CACHE_ROOTS);
      host.storage.set(versionCacheKey, pluginCacheVersion);
      dataCacheInvalidated = true;
    }
    if (similarCacheNeedsMigration && !dataCacheInvalidated) {
      host.cache.invalidate(["similar"]);
    }
    if (similarCacheNeedsMigration) {
      diagEvent("similar", "cache_migrated", {
        algorithm: similarCacheVersion,
        scope: dataCacheInvalidated ? "all" : "similar",
      }, { flush: true });
      host.storage.set(similarCacheVersionKey, similarCacheVersion);
    }
  }

  const manualToken = readManualTokenSetting();
  if (!manualToken) {
    if (host.storage.get(signedOutManualKey)) host.storage.remove?.(signedOutManualKey);
  } else if (validUserToken(manualToken) && typeof host.crypto?.md5 === "function") {
    const manualId = host.crypto.md5(manualToken);
    const ignoredId = host.storage.get(signedOutManualKey);
    const existing = savedSession();
    const generation = sessionGeneration;
    if (manualId !== ignoredId && existing?.userToken !== manualToken) {
      try {
        const storefront = await verifySession(manualToken, {
          signal: AbortSignal.timeout(accountVerifyTimeoutMs),
        });
        if (generation !== sessionGeneration) return null;
        const committed = commitSignIn(manualToken, storefront, { source: "manual" });
        void rememberProfile(committed, sessionGeneration).catch(() => {});
        return asAccount(savedSession());
      } catch (cause) {
        if (
          cause?.code === "signIn" &&
          !cause?.nonAppleBody &&
          cause?.developerTokenValid === true &&
          existing?.source === "manual" &&
          generation === sessionGeneration
        ) {
          replaceSession(null);
          return null;
        }
      }
    }
  }

  const session = savedSession();
  const generation = sessionGeneration;
  if (!session?.userToken) return null;
  if (
    Number.isFinite(session.verifiedAt) &&
    Date.now() - session.verifiedAt < sessionVerifyTtlMs
  ) {
    void rememberProfile(session, generation).catch(() => {});
    return asAccount(session);
  }

  const client = makeClient(session, generation);
  try {
    const storefront = readStorefront(
      await client.get(storefrontPath, { signal: AbortSignal.timeout(accountVerifyTimeoutMs) }),
    );
    saveVerifiedSession(session, generation, storefront);
    diagEvent("account", "verify_ok", { storefront, source: session.source || "unknown" });
    const updated = savedSession();
    if (updated && generation === sessionGeneration) {
      void rememberProfile(updated, generation).catch(() => {});
    }
  } catch (cause) {
    if (generation !== sessionGeneration) return null;
    if (cause?.code === "signIn" && !cause?.nonAppleBody) {
      const catalogOk = cause.developerTokenValid === true
        ? true
        : (await probeCatalogHealth({
          storefront: session.storefront || "us",
          signal: AbortSignal.timeout(4_000),
        })).ok;
      if (generation !== sessionGeneration) return null;
      if (catalogOk) {
        await delay(verifyRetryDelayMs);
        if (generation !== sessionGeneration) return null;
        try {
          const storefront = readStorefront(
            await client.get(storefrontPath, {
              signal: AbortSignal.timeout(accountVerifyTimeoutMs),
              skipCatalogProbe: true,
            }),
          );
          saveVerifiedSession(session, generation, storefront);
          diagEvent("account", "verify_retry_ok", { storefront });
          const updated = savedSession();
          if (updated && generation === sessionGeneration) {
            void rememberProfile(updated, generation).catch(() => {});
          }
        } catch (confirmErr) {
          if (generation !== sessionGeneration) return null;
          if (confirmErr?.code === "signIn" && !confirmErr?.nonAppleBody) {
            diagEvent("account", "session_cleared", { status: confirmErr?.status || 0, catalogOk: "yes" }, { flush: true });
            replaceSession(null);
            return null;
          }
        }
      } else {
        diagEvent("account", "verify_deferred", { status: cause?.status || 0, catalogOk: "no" });
      }
    } else {
      diagEvent("account", "verify_error", { status: cause?.status || 0, code: cause?.code || "net" });
    }
  }
  return generation === sessionGeneration && savedSession()?.userToken
    ? asAccount(savedSession())
    : null;
}

export async function signIn() {
  const attempt = ++loginAttempt;
  const manualToken = readManualTokenSetting();
  if (manualToken) {
    if (!validUserToken(manualToken)) {
      throw error(
        "signIn",
        "That isn't a media-user-token. Paste the value of the media-user-token cookie.",
      );
    }
    const storefront = await verifySession(manualToken);
    if (attempt !== loginAttempt) return null;
    const session = commitSignIn(manualToken, storefront, { source: "manual" });
    const generation = sessionGeneration;
    await waitProfileBriefly(session, generation);
    return attempt === loginAttempt && generation === sessionGeneration
      ? asAccount(savedSession())
      : null;
  }

  if (typeof host.webSignIn !== "function") {
    throw error(
      "unsupported",
      "This version of YesPlayMusic can't open the Apple Music login window.",
    );
  }

  let cookie;
  try {
    ({ cookie } = await host.webSignIn({
      url: `${webOrigin}/${accountStorefront() || "us"}/browse`,
      cookiesOf: webOrigin,
      until: ["media-user-token"],
      userAgent,
    }));
  } catch (cause) {
    if (attempt !== loginAttempt) return null;
    const message = String(cause?.message ?? cause ?? "");
    if (/cancel|closed by|window.*clos/i.test(message)) {
      throw error("signIn", "Apple Music sign-in was cancelled.");
    }
    throw error(
      "setup",
      "Apple Music could not open the sign-in window. Check your system's web view or use a Media User Token.",
    );
  }
  if (attempt !== loginAttempt) return null;

  const userToken = cookieValue(cookie ?? "", "media-user-token");
  if (!validUserToken(userToken)) {
    throw error("signIn", "Apple Music didn't sign you in.");
  }
  const storefront = await verifySession(userToken);
  if (attempt !== loginAttempt) return null;

  const session = commitSignIn(userToken, storefront, { source: "web" });
  const generation = sessionGeneration;
  await waitProfileBriefly(session, generation);
  return attempt === loginAttempt && generation === sessionGeneration
    ? asAccount(savedSession())
    : null;
}

/** 0.1.19 一次登录:用 amdl 设备登录产出的 media-user-token 建立插件会话(来源 source:"amdl")。 */
export async function signInWithToken(userToken, { source = "amdl" } = {}) {
  if (!validUserToken(userToken)) throw error("signIn", "Apple Music didn't sign you in.");
  const attempt = ++loginAttempt;
  // 验证会话(取 storefront)与预取资料并行:都是 amp-api 请求,缩短弹窗关闭到登录完成的等待
  const prefetched = (async () => {
    const kept = host.storage.get(profileKey);
    const id = host.crypto.md5(userToken);
    if (kept?.id === id && Date.now() - kept.at < profileKept) return null;
    return profileRequests(userToken);
  })().catch(() => null);
  const storefront = await verifySession(userToken);
  if (attempt !== loginAttempt) return null;
  const session = commitSignIn(userToken, storefront, { source });
  const generation = sessionGeneration;
  let timer;
  let results = null;
  try {
    results = await Promise.race([
      prefetched,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), signInProfileTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (results && attempt === loginAttempt && generation === sessionGeneration) {
    const kept = host.storage.get(profileKey);
    if (!(kept?.id === session.id && Date.now() - kept.at < profileKept)) {
      storeProfile(session, results);
    }
  }
  return attempt === loginAttempt && generation === sessionGeneration
    ? asAccount(savedSession())
    : null;
}

export function signOut() {
  loginAttempt++;
  const manual = readManualTokenSetting();
  if (manual && validUserToken(manual) && typeof host.crypto?.md5 === "function") {
    host.storage.set?.(signedOutManualKey, host.crypto.md5(manual));
  } else {
    host.storage.remove?.(signedOutManualKey);
  }
  replaceSession(null);
}

export async function testConnection({ settings = {}, deadline } = {}) {
  const signal =
    typeof deadline === "number" && Number.isFinite(deadline)
      ? AbortSignal.timeout(Math.max(4000, Math.min(18000, deadline - Date.now())))
      : undefined;
  const manualToken = readManualTokenSetting(settings);
  if (manualToken) {
    if (!validUserToken(manualToken)) {
      throw error(
        "signIn",
        "That isn't a media-user-token. Paste the value of the media-user-token cookie.",
      );
    }
    const storefront = await verifySession(manualToken, { signal });
    // 0.1.19:点「测试连接」同时完成登录(建立 manual 会话);保存设置后宿主刷新账号即显示已登录
    const session = commitSignIn(manualToken, storefront, { source: "manual" });
    void rememberProfile(session, sessionGeneration).catch(() => {});
    return host.t("Apple Music account connection succeeded.");
  }
  const session = savedSession();
  if (session?.userToken) {
    await makeClient(session, sessionGeneration).get(storefrontPath, { signal });
    return host.t("Apple Music account connection succeeded.");
  }
  const storefront = /^[a-z]{2}$/i.test(settings.storefront ?? "")
    ? settings.storefront.toLowerCase()
    : "us";
  await publicCatalog(`/v1/catalog/${storefront}/charts?types=songs&limit=1`, { signal });
  return host.t(
    "Apple Music catalog connection succeeded. Sign in for personal features.",
  );
}

export function appleApiLanguage() {
  const raw = typeof host?.language === "function" ? String(host.language() ?? "").trim() : "";
  const lower = raw.toLowerCase();
  if (!raw || lower === "zh" || lower === "zh-cn" || lower === "zh-hans" || lower === "zh-hans-cn") return "zh-Hans-CN";
  if (lower === "zh-tw" || lower === "zh-hk" || lower === "zh-mo" || lower.startsWith("zh-hant")) return "zh-Hant-TW";
  return /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(raw) ? raw : "en-US";
}

function replayTimezoneOffset() {
  const mins = -new Date().getTimezoneOffset();
  const sign = mins >= 0 ? "+" : "-";
  const abs = Math.abs(mins);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

async function hydrateReplayResources(client, kind, ids, include = "") {
  const byId = new Map();
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return byId;
  const library = kind.startsWith("library-");
  const get = library || kind === "playlists" ? client.get : publicCatalog;
  const base = library ? `/v1/me/library/${kind.slice(8)}` : `/v1/catalog/${client.storefront}/${kind}`;
  for (let offset = 0; offset < unique.length; offset += 100) {
    const batch = unique.slice(offset, offset + 100);
    const params = new URLSearchParams({ ids: batch.join(",") });
    if (include) params.set("include", include);
    const res = await get(`${base}?${params}`).catch((err) => {
      if (err?.code === "unavailable" || err?.status === 404) return null;
      return null;
    });
    for (const item of res?.data ?? []) {
      if (item?.id && item.attributes) byId.set(item.id, item);
    }
  }
  if (kind === "songs") {
    const missing = unique.filter((id) => !byId.has(id) && /^\d+$/.test(id));
    for (let offset = 0; offset < missing.length; offset += 100) {
      const batch = missing.slice(offset, offset + 100);
      const params = new URLSearchParams({ "filter[equivalents]": batch.join(","), include: "artists,albums" });
      const res = await publicCatalog(`/v1/catalog/${client.storefront}/songs?${params}`).catch(() => null);
      const loaded = new Map((res?.data ?? []).filter((item) => item?.type === "songs").map((item) => [item.id, item]));
      const equivalents = res?.meta?.filters?.equivalents ?? {};
      for (const id of batch) {
        const match = Array.isArray(equivalents[id])
          ? equivalents[id].find((item) => item?.type === "songs" && loaded.has(item.id))
          : null;
        if (match) byId.set(id, loaded.get(match.id));
      }
    }
  }
  return byId;
}

export async function fetchReplayPeriods(client) {
  const params = new URLSearchParams({
    "omit[resource]": "autos",
    "fields[music-summaries]": "period,year,month,name",
    period: "year,all-time",
    with: "emptyCurrentYear",
    "format[resources]": "map",
    platform: "web",
    l: appleApiLanguage(),
    timezone: replayTimezoneOffset(),
  });
  const body = await client.get(`/v1/me/music-summaries/search?${params}`).catch(() => null);
  const resources = body?.resources && typeof body.resources === "object" ? body.resources : null;
  const resolveRef = (ref) => {
    if (!ref || typeof ref !== "object") return null;
    const mapped = ref.type && ref.id ? resources?.[ref.type]?.[ref.id] : null;
    return mapped ?? ref;
  };
  const years = new Set();
  let hasAllTime = false;
  for (const raw of body?.data ?? []) {
    const entry = resolveRef(raw);
    if (!entry) continue;
    const period = String(entry.attributes?.period ?? "").toLowerCase();
    const id = String(entry.id ?? "").toLowerCase();
    if (period === "all-time" || id === "all-time") {
      hasAllTime = true;
      continue;
    }
    const yearVal = Number(entry.attributes?.year ?? (/^year-(\d{4})$/.exec(id)?.[1] ?? 0));
    if (Number.isInteger(yearVal) && yearVal >= 2015 && yearVal <= 2100) {
      years.add(yearVal);
    }
  }
  const sortedYears = [...years].sort((a, b) => b - a);
  diagEvent("replay", "periods", {
    years: sortedYears.join(",") || "none",
    allTime: hasAllTime ? "yes" : "no",
  });
  return { years: sortedYears, hasAllTime };
}

function replaySummaryPath(target) {
  if (target === "all-time") {
    const params = new URLSearchParams({
      "omit[resource]": "autos",
      views: "top-songs,top-albums,top-artists",
      "include[music-summaries]": "playlist",
      "include[song-period-summaries]": "song",
      "include[album-period-summaries]": "album",
      "include[artist-period-summaries]": "artist",
      "limit[top-songs]": "15",
      "limit[top-albums]": "10",
      "limit[top-artists]": "10",
      "format[resources]": "map",
      platform: "web",
      l: appleApiLanguage(),
    });
    return `/v1/me/music-summaries/all-time?${params}`;
  }
  if (/^\d{4}$/.test(String(target ?? ""))) {
    const params = new URLSearchParams({
      "omit[resource]": "autos",
      views: "top-songs,top-albums,top-artists,top-playlists",
      "include[music-summaries]": "playlist",
      "include[song-period-summaries]": "song",
      "include[album-period-summaries]": "album",
      "include[artist-period-summaries]": "artist",
      "include[playlist-period-summaries]": "playlist",
      "limit[top-songs]": "15",
      "limit[top-albums]": "10",
      "limit[top-artists]": "10",
      "limit[top-playlists]": "10",
      "format[resources]": "map",
      platform: "web",
      l: appleApiLanguage(),
    });
    return `/v1/me/music-summaries/year-${target}?${params}`;
  }
  return "/v1/me/music-summaries?filter%5Byear%5D=latest&views=top-songs,top-albums,top-artists";
}

export async function fetchReplay(client, { target = "latest", allowLatestFallback = false } = {}) {
  if (allowLatestFallback && target !== "latest") {
    const replay = await fetchReplay(client, { target });
    return replay ?? fetchReplay(client);
  }
  const body = await client.get(replaySummaryPath(target)).catch(() => null);
  client.check();
  const extractSummary = (payload) => {
    const resMap = payload?.resources && typeof payload.resources === "object" ? payload.resources : null;
    const resolve = (ref) => {
      if (!ref || typeof ref !== "object") return null;
      const mapped = ref.type && ref.id ? resMap?.[ref.type]?.[ref.id] : null;
      return mapped ?? ref;
    };
    const found = (payload?.data ?? []).map(resolve).find((item) => item?.type === "music-summaries");
    return found ? { summary: found, resolve } : null;
  };
  const parsed = extractSummary(body);
  if (!parsed) return null;
  const { summary, resolve } = parsed;
  const period = String(summary.attributes?.period ?? (target === "all-time" ? "all-time" : "year")).toLowerCase();
  const year = summary.attributes?.year ?? (/^\d{4}$/.test(String(target ?? "")) ? Number(target) : undefined);
  const views = summary.views ?? {};
  const unwrap = (entry, rels, types) => {
    const node = resolve(entry);
    if (!node) return null;
    if (types.includes(node.type)) {
      return { resource: node, plays: node.attributes?.playCount };
    }
    for (const rel of rels) {
      const linked = (node.relationships?.[rel]?.data ?? [])
        .map(resolve)
        .find((item) => types.includes(item?.type));
      if (linked) {
        return {
          resource: linked,
          plays: node.attributes?.playCount ?? linked.attributes?.playCount,
        };
      }
    }
    return null;
  };
  const rawSongs = (views["top-songs"]?.data ?? [])
    .map((entry) => unwrap(entry, ["song", "songs"], ["songs", "library-songs"]))
    .filter(Boolean);
  const rawAlbums = dedupeAlbumRecords((views["top-albums"]?.data ?? [])
    .map((entry) => unwrap(entry, ["album", "albums"], ["albums", "library-albums"]))
    .filter(Boolean));
  const rawArtists = (views["top-artists"]?.data ?? [])
    .map((entry) => unwrap(entry, ["artist", "artists"], ["artists", "library-artists"]))
    .filter(Boolean);
  const rawTopPlaylists = (views["top-playlists"]?.data ?? [])
    .map((entry) => unwrap(entry, ["playlist", "playlists"], ["playlists", "library-playlists"]))
    .filter(Boolean);
  const rawReplayPlaylist = (summary.relationships?.playlist?.data ?? [])
    .map(resolve)
    .find((item) => item?.type === "playlists" || item?.type === "library-playlists") ?? null;

  const needsSong = (r) => !r.attributes?.name || !r.attributes?.artwork || (r.type === "songs" && !r.attributes?.playParams);
  const needsItem = (r) => !r.attributes?.name || !r.attributes?.artwork;
  const allPlaylists = [
    ...(rawReplayPlaylist ? [rawReplayPlaylist] : []),
    ...rawTopPlaylists.map(({ resource }) => resource),
  ];

  const [songsMap, libSongsMap, albumsMap, libAlbumsMap, artistsMap, libArtistsMap, playlistsMap, libPlaylistsMap] = await Promise.all([
    hydrateReplayResources(client, "songs", rawSongs.filter(({ resource: r }) => r.type === "songs" && needsSong(r)).map(({ resource: r }) => r.id), "artists,albums"),
    hydrateReplayResources(client, "library-songs", rawSongs.filter(({ resource: r }) => r.type === "library-songs" && needsSong(r)).map(({ resource: r }) => r.id), "catalog,artists,albums"),
    hydrateReplayResources(client, "albums", rawAlbums.filter(({ resource: r }) => r.type === "albums" && needsItem(r)).map(({ resource: r }) => r.id), "artists"),
    hydrateReplayResources(client, "library-albums", rawAlbums.filter(({ resource: r }) => r.type === "library-albums" && needsItem(r)).map(({ resource: r }) => r.id), "catalog,artists"),
    hydrateReplayResources(client, "artists", rawArtists.filter(({ resource: r }) => r.type === "artists" && needsItem(r)).map(({ resource: r }) => r.id)),
    hydrateReplayResources(client, "library-artists", rawArtists.filter(({ resource: r }) => r.type === "library-artists" && needsItem(r)).map(({ resource: r }) => r.id), "catalog"),
    hydrateReplayResources(client, "playlists", allPlaylists.filter((r) => r.type === "playlists" && needsItem(r)).map((r) => r.id)),
    hydrateReplayResources(client, "library-playlists", allPlaylists.filter((r) => r.type === "library-playlists" && needsItem(r)).map((r) => r.id)),
  ]);
  client.check();

  const tracks = [];
  for (const found of rawSongs) {
    const map = found.resource.type === "library-songs" ? libSongsMap : songsMap;
    const hydrated = map.get(found.resource.id) ?? found.resource;
    const track = toTrack(hydrated, client.storefront);
    if (!track.name) continue;
    if (Number.isInteger(found.plays) && found.plays > 0) track.plays = found.plays;
    tracks.push(track);
  }
  const albums = [];
  for (const found of rawAlbums) {
    const map = found.resource.type === "library-albums" ? libAlbumsMap : albumsMap;
    const hydrated = map.get(found.resource.id) ?? found.resource;
    const item = toItem(hydrated, client.storefront);
    if (item.name) albums.push(item);
  }
  const artists = [];
  for (const found of rawArtists) {
    const map = found.resource.type === "library-artists" ? libArtistsMap : artistsMap;
    const hydrated = map.get(found.resource.id) ?? found.resource;
    const item = toItem(hydrated, client.storefront);
    if (!item.name) continue;
    artists.push({
      artist: item,
      plays: Number.isInteger(found.plays) && found.plays > 0 ? found.plays : 0,
    });
  }
  const topPlaylists = [];
  for (const found of rawTopPlaylists) {
    const map = found.resource.type === "library-playlists" ? libPlaylistsMap : playlistsMap;
    const hydrated = map.get(found.resource.id) ?? found.resource;
    const item = toItem(hydrated, client.storefront);
    if (item.name) topPlaylists.push(item);
  }
  let replayPlaylist = null;
  if (rawReplayPlaylist) {
    const map = rawReplayPlaylist.type === "library-playlists" ? libPlaylistsMap : playlistsMap;
    const hydrated = map.get(rawReplayPlaylist.id) ?? rawReplayPlaylist;
    const item = toItem(hydrated, client.storefront);
    if (item.name) replayPlaylist = item;
  }
  if (!tracks.length && !albums.length && !artists.length && !topPlaylists.length && !replayPlaylist) return null;
  return {
    period,
    year: period === "all-time" ? "" : (typeof year === "number" || typeof year === "string" ? String(year) : ""),
    tracks,
    albums,
    artists,
    topPlaylists,
    ...(replayPlaylist ? { playlist: replayPlaylist } : {}),
  };
}

export async function profile() {
  void notifyPlatformOnce();
  const session = requireSession("Sign in to browse your Apple Music library.");
  const generation = sessionGeneration;
  const client = makeClient(session, generation);
  // library.mjs imports this module for the personal client. Load its count
  // helpers after account initialization to keep that dependency one-way.
  const { favoriteAlbumsTotal, favoriteSongsTotal } = await import("./library.mjs");
  const favoritesMode = host.setting("libraryMode") !== "full";
  const playlistRequest = client.get("/v1/me/library/playlists?limit=100").catch(() => null);
  const songsCountRequest = favoritesMode
    ? playlistRequest.then((page) => favoriteSongsTotal(client, page?.data))
    : client.get("/v1/me/library/songs?limit=1").catch(() => null);
  const albumsCountRequest = favoritesMode
    ? favoriteAlbumsTotal(client)
    : client.get("/v1/me/library/albums?limit=1").catch(() => null);
  const [, replayResult, playlistResult, songsCountResult, albumsCountResult] = await Promise.allSettled([
    rememberProfile(session, generation),
    fetchReplay(client),
    playlistRequest,
    songsCountRequest,
    albumsCountRequest,
  ]);
  const { name, imageUrl } = asAccount(currentSession(session.id, generation));
  const saved = host.storage.get(profileKey);
  const replay = replayResult.status === "fulfilled" ? replayResult.value : null;
  if (replay?.tracks?.length) {
    await localizeJapaneseTrackTitles(replay.tracks, session.storefront);
  }
  if (replay?.albums?.length) {
    await localizeJapaneseAlbumTitles(replay.albums, replay.tracks ?? [], session.storefront, { client });
  }
  client.check();
  const ownPlaylists = playlistResult.status === "fulfilled"
    ? (playlistResult.value?.data ?? [])
      .filter((entry) => entry?.type === "library-playlists" && entry.id && entry.attributes)
      .map((entry) => toItem(entry, session.storefront))
      .filter((item) => item.mine)
    : [];
  const metaTotal = (settled) => {
    const value = settled?.status === "fulfilled" ? settled.value : null;
    const total = typeof value === "number" ? value : value?.meta?.total;
    return Number.isInteger(total) && total > 0 ? total : 0;
  };
  const songsTotal = metaTotal(songsCountResult);
  const albumsTotal = metaTotal(albumsCountResult);
  const playlistsTotal = Math.max(metaTotal(playlistResult), ownPlaylists.length);
  const stats = [];
  if (songsTotal > 0) stats.push({ label: host.t("Songs"), value: songsTotal, link: "songs" });
  if (albumsTotal > 0) stats.push({ label: host.t("Albums"), value: albumsTotal, link: "albums" });
  if (playlistsTotal > 0) stats.push({ label: host.t("Playlists"), value: playlistsTotal, link: "playlists" });
  const facts = [
    {
      label: host.t("Account storefront"),
      value: session.storefront.toUpperCase(),
    },
  ];
  if (replay?.year) {
    facts.push({ label: host.t("Replay"), value: replay.year });
  }
  return {
    name,
    imageUrl,
    ...(saved?.id === session.id && saved.signature
      ? { signature: saved.signature }
      : {}),
    facts,
    ...(stats.length ? { stats } : {}),
    ...(ownPlaylists.length ? { playlists: ownPlaylists } : {}),
    ...(replay?.artists.length ? { topArtists: replay.artists } : {}),
    ...(replay?.tracks.length
      ? {
          topTracks: {
            title: replay.year ? `${host.t("Replay")} ${replay.year}` : host.t("Replay"),
            tracks: replay.tracks,
          },
        }
      : {}),
  };
}

function requireSession(message) {
  const session = savedSession();
  if (!session?.userToken) throw error("signIn", message);
  return session;
}

function makeClient(session, generation = sessionGeneration) {
  const check = () => currentSession(session.id, generation);
  const auth = {
    check,
    userToken: session.userToken,
    probeStorefront: session.storefront || "us",
  };
  const request = (method, path, body, signal, extra) =>
    requestApple(checkedApiPath(path).href, {
      ...auth,
      ...extra,
      method,
      body,
      signal: signal ?? extra?.signal,
    });
  return {
    id: session.id,
    storefront: session.storefront,
    check,
    get: (path, { signal, skipCatalogProbe } = {}) =>
      request("GET", path, undefined, signal, { skipCatalogProbe }),
    post: (path, body, extra) => request("POST", path, body, undefined, extra),
    put: (path, body, extra) => request("PUT", path, body, undefined, extra),
    patch: (path, body, extra) => request("PATCH", path, body, undefined, extra),
    delete: (path, extra) => request("DELETE", path, undefined, undefined, extra),
  };
}

export function playbackClient() {
  const session = requireSession("Sign in to play Apple Music songs.");
  const generation = sessionGeneration;
  const check = () => currentSession(session.id, generation);
  return {
    id: session.id,
    storefront: session.storefront,
    check,
    request(endpoint, body) {
      return requestPlayback(endpoint, {
        method: "POST",
        body,
        userToken: session.userToken,
        probeStorefront: session.storefront || "us",
        check,
      });
    },
  };
}

export function listeningClient() {
  const session = requireSession("Sign in to play Apple Music songs.");
  const generation = sessionGeneration;
  const check = () => {
    currentSession(session.id, generation);
    if (host.setting("listeningHistory") !== "true") {
      throw error("unsupported", "Listening history sync is disabled.");
    }
  };
  return {
    storefront: session.storefront,
    send: (event) =>
      sendListeningEvent(event, { userToken: session.userToken, check }),
  };
}

export function personalClient() {
  return makeClient(
    requireSession("Sign in to browse your Apple Music library."),
  );
}

export function hasSession() {
  return Boolean(savedSession()?.userToken);
}

export function accountStorefront() {
  return savedSession()?.storefront ?? "";
}

export function accountProfileName() {
  const session = savedSession();
  if (!session?.id) return "";
  const profile = host.storage.get(profileKey);
  return profile?.id === session.id && typeof profile.name === "string"
    ? profile.name.trim()
    : "";
}
