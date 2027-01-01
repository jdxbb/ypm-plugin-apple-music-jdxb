// Apple Music lyrics & multi-source lyrics enrichment / translation completion.
// - Apple TTML endpoint & structure reference: LYJW131/mygo-music-apple-music (AGPL-3.0-only).
// - Multi-source ranking, early-settle collection, cross-source LCS translation borrowing,
//   ISRC origin-title & lyric-snippet fallback, Han variant conversion, and on-device + online
//   machine translation ported from Yudaotor/lyrimuse (GPL-3.0).

import { roundHadNetworkError } from "./net-guard.mjs";
import { diagEvent } from "./diag.mjs";
import { noteActive } from "./stats.mjs";
import { notifyFallbackOnPlayback } from "./playback.mjs";
import { cancelOtherSongs, selectAI, translateAI, resetAI, aiModelName } from "./lyrics-ai.mjs";
import { accountStorefront, hasSession, onSessionReset, personalClient, publicCatalog } from "./account.mjs";
import { catalogStorefront, equivalentSongs } from "./catalog.mjs";
import { resetJapaneseTitleCache } from "./jp-titles.mjs";
import { isCatalogSong, isLibrarySong } from "./models.mjs";
import { convertLyricsVariant, convertTranslationsVariant } from "./lyrics-han.mjs";
import {
  evictLyricsForTrack,
  getCachedLyrics,
  lyricsCacheKey,
  lyricsRotationCacheKey,
  peekLyricsProvenance,
  putCachedLyrics,
  resetLyricsCache,
} from "./lyrics-cache.mjs";
import {
  activeLyricsPreference,
  metadataIdentities,
  observeLyricsPlayback,
  rememberRefreshPreference,
  resetLyricsPreferenceState,
  sourceIsDemoted,
} from "./lyrics-preference.mjs";
import {
  clearTrackMetaCache,
  extractSongResourceMeta,
  getCachedTrackMeta,
  rememberTrackMeta,
} from "./lyrics-meta.mjs";
import {
  attachTranslationLRC,
  baseLang,
  containsHan,
  fitLyricsBudget,
  inferLyricsSourceLang,
  isTimedLRC,
  isTraditionalChineseTag,
  kanaRatio,
  linesToLRC,
  linesTranslationsToLRC,
  parseTTMLDetailed,
  stripLineTranslations,
} from "./lyrics-format.mjs";
import {
  borrowedTranslation,
  classifyLinesTranslationCoverage,
  classifyTranslationCoverage,
  isInstrumentalTrack,
  lyricsBodySimilarity,
  lyricsNeedTranslation,
  normLoose,
  rankLyricCandidates,
  scoreLyricCandidate,
  usableValueAdd,
} from "./lyrics-match.mjs";
import {
  extractTranslatableWork,
  canHedgeOnDeviceTranslate,
  fetchAMLLCandidate,
  fetchDeezerCandidate,
  fetchKugouCandidate,
  fetchKuwoCandidate,
  fetchLRCLIBCandidate,
  fetchMiguCandidate,
  fetchNetEaseByArtistDuration,
  fetchNetEaseByLyrics,
  fetchNetEaseCandidate,
  fetchQQCandidate,
  fetchSodaCandidate,
  machineTranslateStructuredLines,
  resetProviderState,
  startHedgeOnDeviceTranslate,
  startPartialCompletionTranslate,
  TRANSLATE_TOTAL_BUDGET_MS,
  withProviderSlot,
} from "./lyrics-providers.mjs";

const PRIORITY_ORDER = ["amll", "netease", "qq", "kugou", "soda", "kuwo", "migu", "deezer", "lrclib", "apple"];
const LYRICS_TOTAL_BUDGET_MS = 9000;
const AI_TRANSLATE_WINDOW_MS = 3000;
const AI_MT_RESERVE_MS = 2500;
const ROUND1_HARD_DEADLINE_MS = 2000;
const PLAIN_LRC_GRACE_MS = 300;
const ROUND2_DEADLINE_MS = 2000;
const HEDGE_LOCAL_TRANSLATE_DELAY_MS = 500;
const APPLE_ANCHOR_MIN_SIM = 0.30;
const SKIP_ROUND2_MIN_SIM = 0.45;
const MAX_ORIGIN_CACHE = 400;

const inflightLyrics = new Map();
const originMetaCache = new Map();
let temporaryLyricsToastAt = 0;
const TEMPORARY_LYRICS_TOAST_THROTTLE_MS = 5_000;


const sourceId = "jdxb.apple-music";

function diagnosticMetaKey(spec = {}) {
  const identities = metadataIdentities(spec);
  const weak = identities[identities.length - 1] || identities[0] || "";
  if (!weak) return "";
  let digest = "";
  try {
    if (typeof host?.crypto?.md5 === "function") digest = String(host.crypto.md5(weak));
  } catch {
    // Fall through to the local non-cryptographic fallback.
  }
  if (!digest) {
    let hash = 2166136261;
    for (let i = 0; i < weak.length; i++) {
      hash ^= weak.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    digest = (hash >>> 0).toString(16).padStart(8, "0");
  }
  return `meta-${digest.slice(0, 16)}`;
}

function statusLine(key) {
  return { lines: [{start:0, text:t(key)}] };
}

function lyricsErrorStatus(err) {
  const code = String(err?.code ?? "");
  const message = String(err?.message ?? "");
  if (code === "signIn" || code === "unsupported") return "";
  if (/lyrics settings changed|apple music account changed/i.test(message)) return "";
  if (code === "unavailable" || Number(err?.status) === 404) return "No lyrics available";
  return "Lyrics temporarily unavailable";
}

function isTransientAppleError(err) {
  const code = String(err?.code ?? "");
  const name = String(err?.name ?? "");
  const message = String(err?.message ?? "");
  if (code === "signIn" || code === "unsupported" || code === "unavailable" || code === "cancelled") return false;
  if (name === "AbortError") return false;
  if (name === "TimeoutError") return true;
  const status = Number(err?.status);
  if ([408, 425, 429].includes(status) || status >= 500) return true;
  if (status > 0) return false;
  return err instanceof TypeError || err instanceof Error
    || /network|fetch|timed out|timeout|temporar|offline/i.test(message);
}

function temporaryLyricsError() {
  return Object.assign(new Error(t("Lyrics temporarily unavailable")), { code: "temporary" });
}

// Capture provenance for privacy-safe diagnostics: source ids, translated line count and
// whether the AI translator produced lines (or was tried without producing any). No text.
function recordLyricsTrace(trace, value) {
  if (!trace || !value) return;
  trace.lyricSource = String(value.lyricSource ?? "");
  trace.translationSource = String(value.translationSource ?? "");
  trace.aiUsed = Boolean(value.aiUsed);
  trace.aiTried = Boolean(value.aiTried);
  trace.aiModel = String(value.aiModel ?? "");
}

function lyricsDiagFields(trace, res) {
  const lines = Array.isArray(res?.lines) ? res.lines : [];
  const translation = String(trace?.translationSource ?? "");
  const cachedAi = translation.split("+").map(aiModelName).find(Boolean) || "";
  const usedModel = (trace?.aiUsed && trace?.aiModel) || cachedAi;
  const fields = {
    lyric: trace?.lyricSource || "none",
    translation: translation || "none",
    ai: usedModel || "none",
    translated: lines.filter((line) => line?.translation && String(line.translation).trim()).length,
  };
  if (!usedModel && trace?.aiTried && trace?.aiModel) fields.aiTry = trace.aiModel;
  return fields;
}

function cacheValueForLyrics(value, preference) {
  if (!preference) return value;
  if (Array.isArray(value)) return { lines: value, refreshPinned: true };
  return { ...(value ?? {}), refreshPinned: true };
}

function evictActivatedLyrics(track) {
  if (!track?.id) return;
  evictLyricsForTrack({
    id: track.id,
    title: track.name ?? "",
    artists: Array.isArray(track.artists) ? track.artists : [],
  }, inflightLyrics);
  try {
    host.cache?.invalidate?.("lyrics/" + track.id);
  } catch {
    // Ignore host cache invalidation errors.
  }
}

function observePlaybackForLyrics(track, playing, position) {
  const activated = observeLyricsPlayback({ track, playing, position }, sourceId);
  if (activated?.key && track?.id) {
    diagEvent("lyrics", "rotation_activated", {
      id: isCatalogSong(track.id) ? track.id : "library",
      key: diagnosticMetaKey({
        title: track.name,
        artists: track.artists,
        album: track.album,
        duration: track.duration,
      }),
      token: activated.token,
      original: activated.originalSources?.join("+"),
      translation: activated.translationSources?.join("+"),
    });
    evictActivatedLyrics(track);
  }
  return activated;
}

// YesPlayMusic reports playback state after a short settling delay, while it
// starts loading the new song's lyrics immediately. Read the current snapshot
// before resolving lyrics so a pending refresh preference is active for the
// first request of the new playback generation.
async function syncPlaybackBeforeLyricsRequest() {
  if (typeof host?.player?.current !== "function") return null;
  try {
    const snapshot = await host.player.current();
    if (!snapshot?.track) return null;
    return observePlaybackForLyrics(snapshot.track, snapshot.playing, snapshot.position);
  } catch {
    return null;
  }
}

async function isCurrentSong(id) {
  try {
    const {track} = await host.player.current();
    return track?.source === sourceId && String(track.id) === id;
  } catch { return false; }
}

export function playback({track, playing = false, position = 0} = {}) {
  observePlaybackForLyrics(track, playing, position);
  const own = track?.source === sourceId;
  cancelOtherSongs(own ? String(track.id) : "");
  if (own) {
    notifyFallbackOnPlayback({ track, playing });
    noteActive();
  }
}

// Queue eviction as soon as prefetch finishes. Waiting for playback can be too late:
// the host may already have read the cached machine translation by then.
function expirePrefetch(id) {
  host.cache?.invalidate?.("lyrics/" + id);
}

onSessionReset(() => {
  resetAI();
  clearTrackMetaCache();
  resetProviderState();
  resetLyricsCache({ clearDisk: false });
  resetLyricsPreferenceState({ clearStored: true });
  resetJapaneseTitleCache({ clearDisk: false });
  inflightLyrics.clear();
  originMetaCache.clear();
  temporaryLyricsToastAt = 0;
});

function readSetting(key) {
  return typeof host?.setting === "function" ? String(host.setting(key) ?? "").trim() : "";
}

function hostLocale() {
  return typeof host?.language === "function" ? (host.language() || "en") : "en";
}

function t(key) {
  return typeof host?.t === "function" ? host.t(key) : key;
}

function resolveLyricsMode() {
  const value = readSetting("lyricsMode");
  if (value === "apple-only" || value === "priority" || value === "smart") return value;
  return "smart";
}

function resolveChineseVariant() {
  const value = readSetting("lyricsChineseVariant");
  if (value === "simplified" || value === "traditional") return value;
  return "off";
}

function resolveAutoTranslateMode() {
  const value = readSetting("lyricsAutoTranslate");
  if (value === "auto" || value === "local" || value === "online" || value === "off") return value;
  const legacy = readSetting("lyricsMachineTranslate");
  if (legacy === "false") return "off";
  if (legacy === "true") return "auto";
  return "auto";
}

function resolveShowSourceTag(lineCount) {
  const value = readSetting("lyricsSourceTag");
  if (value === "off" || value === "false") return false;
  if (value === "on" || value === "true") return true;
  // When running without manifest defaults (e.g. standalone unit stubs), avoid altering
  // minimal 1-line fixtures while still enabling the badge for full songs.
  return lineCount >= 2;
}

function resolveTargetTranslationLang() {
  const raw = readSetting("lyricsTranslationLang");
  if (raw === "off") return "";
  if (raw && raw !== "auto") return raw;
  const locale = hostLocale();
  const base = baseLang(locale);
  if (base === "zh") return isTraditionalChineseTag(locale) ? "zh-Hant" : "zh";
  return base || "en";
}

function appleLyricsLanguageParam() {
  const settingLang = readSetting("lyricsTranslationLang");
  const source = settingLang && settingLang !== "auto" && settingLang !== "off"
    ? settingLang
    : hostLocale();
  return {
    en: "en-US",
    zh: "zh-Hans-CN",
    "zh-CN": "zh-Hans-CN",
    "zh-Hans": "zh-Hans-CN",
    "zh-Hant": "zh-Hant-TW",
    "zh-TW": "zh-Hant-TW",
    "zh-HK": "zh-Hant-HK",
    ja: "ja-JP",
    ko: "ko-KR",
    es: "es-ES",
    fr: "fr-FR",
    de: "de-DE",
    pt: "pt-BR",
    it: "it-IT",
    ru: "ru-RU",
    ar: "ar-SA",
    vi: "vi-VN",
    th: "th-TH",
    id: "id-ID",
    nl: "nl-NL",
    pl: "pl-PL",
    tr: "tr-TR",
  }[source] ?? source;
}

function lyricsParams(targetLang = null) {
  const language = appleLyricsLanguageParam();
  const params = new URLSearchParams({
    "l[lyrics]": language,
    extend: "ttmlLocalizations",
    "l[script]": "en-Latn",
  });
  const parseLanguage = targetLang === "" ? "" : (targetLang || language);
  return { language: parseLanguage, params };
}

const SOURCE_LABELS = {
  apple: "Apple Music",
  amll: "AMLL",
  netease: "NetEase Cloud Music",
  qq: "QQ Music",
  kugou: "Kugou Music",
  soda: "Soda Music",
  kuwo: "Kuwo Music",
  migu: "Migu Music",
  deezer: "Deezer",
  lrclib: "LRCLIB",
  "macos-local": "macOS On-Device Translation",
  edge: "Microsoft Translate",
  google: "Google Translate",
  mymemory: "MyMemory Translate",
  deepseek: "DeepSeek Flash",
  gpt: "GPT-5.4 mini",
  gemini: "Gemini 3.6 Flash",
};

function formatSingleSource(code) {
  const key = String(code ?? "").trim();
  if (!key) return "";
  if (key.includes("+")) {
    return key
      .split("+")
      .map((part) => formatSingleSource(part))
      .filter(Boolean)
      .join(" + ");
  }
  const label = SOURCE_LABELS[key];
  return label ? t(label) : key;
}

export function formatSourceBadge(lyricSource, translationSource = "") {
  const ls = formatSingleSource(lyricSource);
  if (!ls) return "";
  const ts = formatSingleSource(translationSource);
  if (ts && translationSource !== lyricSource) {
    return t("Lyrics: {source} · Translation: {translation}")
      .replace("{source}", ls)
      .replace("{translation}", ts);
  }
  return t("Lyrics source: {source}").replace("{source}", ls);
}

function finalizeLines(
  lines,
  { chineseVariant = "off", targetLang = "", lyricSource = "", translationSource = "" } = {},
) {
  if (!Array.isArray(lines) || !lines.length) return [];
  let prepared = lines;
  let hasBadge = false;
  if (lyricSource && resolveShowSourceTag(lines.length)) {
    const badge = formatSourceBadge(lyricSource, translationSource);
    if (badge) {
      const firstStart = Number(lines[0]?.start) || 0;
      const badgeEnd = firstStart > 0 ? Math.min(firstStart, 1) : 0;
      prepared = [{ start: 0, end: badgeEnd, text: badge }, ...lines];
      hasBadge = true;
    }
  }
  let converted = convertLyricsVariant(prepared, chineseVariant, {
    preserveBadgeIndex: hasBadge ? 0 : -1,
  });
  // When user explicitly selects Traditional Chinese translation while leaving Chinese script
  // conversion off, convert Chinese translations (only) to Traditional so zh community lyrics match.
  if (chineseVariant === "off" && baseLang(targetLang) === "zh" && isTraditionalChineseTag(targetLang)) {
    converted = convertTranslationsVariant(converted, "traditional");
  }
  return fitLyricsBudget(converted);
}

async function readAppleLyrics(client, id, params, language) {
  const path = `/v1/catalog/${client.storefront}/songs/${id}`;
  for (const kind of ["syllable-lyrics", "lyrics"]) {
    let response;
    try {
      response = await client.get(`${path}/${kind}?${params}`);
    } catch (err) {
      if (err?.code === "unavailable" || err?.status === 404) continue;
      throw err;
    }
    const attributes = response?.data?.[0]?.attributes;
    for (const document of [attributes?.ttmlLocalizations, attributes?.ttml]) {
      if (typeof document !== "string" || !document) continue;
      const parsed = parseTTMLDetailed(document, language, { amll: false });
      if (parsed.lines.length) return parsed;
    }
  }
  return null;
}

async function fetchAppleForSongId(client, id, params, language) {
  const direct = await readAppleLyrics(client, id, params, language);
  if (direct) return { parsed: direct, resolvedId: id };
  const equivalent = (await equivalentSongs(client.storefront, [id])).get(id);
  client.check();
  if (!equivalent || equivalent.id === id) return null;
  const equiv = await readAppleLyrics(client, equivalent.id, params, language);
  return equiv ? { parsed: equiv, resolvedId: equivalent.id } : null;
}

async function resolveTrackMeta(id, client) {
  const cached = getCachedTrackMeta(id);
  if (cached?.title) return cached;
  if (isCatalogSong(id)) {
    const storefront = client?.storefront || catalogStorefront();
    let res;
    try {
      res = await publicCatalog(`/v1/catalog/${storefront}/songs/${id}`);
    } catch (err) {
      if (err?.code === "unavailable" || Number(err?.status) === 404) return null;
      throw err;
    }
    client?.check();
    const meta = extractSongResourceMeta(res?.data?.[0]);
    if (meta) {
      rememberTrackMeta(id, meta);
      return { id, ...meta };
    }
  } else if (isLibrarySong(id) && client) {
    let res;
    try {
      res = await client.get(`/v1/me/library/songs/${id}?include=catalog`);
    } catch (err) {
      if (err?.code === "unavailable" || Number(err?.status) === 404) return null;
      throw err;
    }
    client.check();
    const meta = extractSongResourceMeta(res?.data?.[0]);
    if (meta) {
      rememberTrackMeta(id, meta);
      return { id, ...meta };
    }
  }
  return null;
}

function appleToCandidate(parsed, meta, { identityFromLocalClient = true } = {}) {
  return {
    source: "apple",
    identityFromLocalClient,
    title: meta?.title ?? "",
    artist: Array.isArray(meta?.artists) ? meta.artists.join(" / ") : "",
    album: meta?.album ?? "",
    durationSecs: meta?.duration > 0 ? meta.duration / 1000 : 0,
    lyrics: parsed.lrc,
    tr: parsed.tr,
    trLang: parsed.trLang,
    hasWordTiming: parsed.hasWordTiming,
    lines: parsed.lines,
  };
}

function appleSatisfiesRequest(parsed, targetLang, sourceLang = "") {
  if (!parsed?.lines?.length) return false;
  if (!targetLang) return true;
  if (!lyricsNeedTranslation(parsed.lrc, targetLang, { sourceLang })) return true;
  return usableValueAdd(parsed.lrc, parsed.tr, parsed.trLang, targetLang, { sourceLang });
}

// ============================================================================
// Origin Storefront Title Resolution (Port of Lyrimuse origintitle.go)
// Resolves romanized/localized catalog titles (e.g. "Hitsu Zetsu" -> "筆舌",
// "Sparkle (movie ver.)" -> "スパークル (movie ver.)") via Apple Music ISRC
// lookup on the track's origin storefront (`?filter[isrc]=...`).
// ============================================================================

const ISRC_COUNTRY_STOREFRONTS = {
  JP: ["jp"],
  KR: ["kr"],
  CN: ["cn"],
  TW: ["tw", "hk"],
  HK: ["hk", "tw"],
  TH: ["th"],
  RU: ["ru"],
};

const LOCALE_ORIGIN_STOREFRONTS = {
  ja: ["jp"],
  ko: ["kr"],
  zh: ["cn", "tw", "hk"],
  th: ["th"],
  ru: ["ru"],
};

function titleHasStorefrontNativeScript(title, sf) {
  const s = String(title ?? "");
  if (sf === "jp") return /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(s);
  if (sf === "kr") return /\p{Script=Hangul}/u.test(s);
  if (sf === "cn" || sf === "tw" || sf === "hk") return containsHan(s);
  if (sf === "th") return /\p{Script=Thai}/u.test(s);
  if (sf === "ru") return /\p{Script=Cyrillic}/u.test(s);
  return false;
}

function candidateOriginStorefronts(meta, baseLrc = "") {
  const list = [];
  const add = (sfs) => {
    for (const sf of sfs ?? []) {
      if (sf && !list.includes(sf)) list.push(sf);
    }
  };
  const isrc = String(meta?.isrc ?? "").trim().toUpperCase();
  if (/^[A-Z]{2}[A-Z0-9]{10}$/.test(isrc)) {
    add(ISRC_COUNTRY_STOREFRONTS[isrc.slice(0, 2)]);
  }
  const localeBase = baseLang(meta?.audioLocale ?? "");
  if (localeBase) {
    add(LOCALE_ORIGIN_STOREFRONTS[localeBase]);
  }
  if (baseLrc) {
    if (kanaRatio(baseLrc) > 0.05) add(["jp"]);
    else if (/\p{Script=Hangul}/u.test(baseLrc)) add(["kr"]);
    else if (containsHan(baseLrc) && !containsHan(meta?.title ?? "")) add(["cn", "tw", "hk"]);
  }
  const title = String(meta?.title ?? "");
  return list.filter((sf) => !titleHasStorefrontNativeScript(title, sf));
}

function rememberOriginCache(key, value) {
  if (originMetaCache.has(key)) originMetaCache.delete(key);
  originMetaCache.set(key, value);
  while (originMetaCache.size > MAX_ORIGIN_CACHE) {
    originMetaCache.delete(originMetaCache.keys().next().value);
  }
}

function pickClosestCatalogSong(songs, durationMs) {
  const list = (Array.isArray(songs) ? songs : []).filter((s) => s?.type === "songs" && s?.attributes?.name);
  if (!list.length) return null;
  if (!durationMs || durationMs <= 0 || list.length === 1) return list[0];
  let best = list[0];
  let bestDiff = Math.abs((Number(best.attributes?.durationInMillis) || 0) - durationMs);
  for (let i = 1; i < list.length; i++) {
    const diff = Math.abs((Number(list[i].attributes?.durationInMillis) || 0) - durationMs);
    if (diff < bestDiff) {
      best = list[i];
      bestDiff = diff;
    }
  }
  return best;
}

async function lookupAppleCatalogSongPublic(query, { allowCrossScriptOrigin = false } = {}) {
  const sf = accountStorefront() || catalogStorefront();
  const term = [query.title, query.artists?.[0] ?? ""].filter(Boolean).join(" ").trim();
  if (!term) return null;
  const searchParams = new URLSearchParams({ term, types: "songs", limit: "10" });
  const response = await publicCatalog(`/v1/catalog/${sf}/search?${searchParams}`).catch(() => null);
  const songs = response?.results?.songs?.data ?? [];
  const candidates = songs
    .map((song) => ({ song, score: scoreAppleCatalogCandidate(query, song) }))
    .filter((entry) => entry.score >= 75)
    .sort((a, b) => b.score - a.score);
  if (candidates.length) {
    if (candidates.length > 1) {
      const [first, second] = candidates;
      const d1 = first.song.attributes?.durationInMillis ?? 0;
      const d2 = second.song.attributes?.durationInMillis ?? 0;
      if (first.score - second.score <= 3 && d1 && d2 && Math.abs(d1 - d2) > 5000) {
        return null;
      }
    }
    return candidates[0].song;
  }
  if (!allowCrossScriptOrigin || !query.duration || !query.artists?.length) return null;

  // Cross-script origin discovery (e.g. querying CN storefront for "Sparkle (movie ver.) RADWIMPS"
  // returns Apple's canonical native-script entry "スパークル (movie ver.)" with exact artist & duration).
  const queryFlags = qualifiersOf(query.title, query.album);
  const qArtists = artistTokens(query.artists);
  const crossMatches = [];
  for (const song of songs) {
    const a = song?.attributes;
    if (song?.type !== "songs" || !isCatalogSong(song.id) || !a?.name || a.hasLyrics === false) continue;
    // Must be native non-Latin script (Japanese/Korean/Chinese/Thai/Cyrillic) so we only adopt cross-script canonical titles.
    if (!/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Han}\p{Script=Thai}\p{Script=Cyrillic}]/u.test(a.name)) {
      continue;
    }
    const candFlags = qualifiersOf(a.name, a.albumName);
    let flagsOk = true;
    for (const f of candFlags) if (!queryFlags.has(f)) flagsOk = false;
    for (const f of queryFlags) if (!candFlags.has(f)) flagsOk = false;
    if (!flagsOk) continue;
    const cArtists = artistTokens([a.artistName]);
    if (!qArtists.some((qa) => cArtists.some((ca) => ca === qa || ca.includes(qa) || qa.includes(ca)))) continue;
    const cDur = Number(a.durationInMillis) || 0;
    const diff = cDur > 0 ? Math.abs(cDur - query.duration) : Infinity;
    if (diff > 3000) continue;
    crossMatches.push({ song, diff });
  }
  crossMatches.sort((a, b) => a.diff - b.diff);
  return crossMatches[0]?.song ?? null;
}

async function resolveOriginCatalogMeta({ meta, appleId = "", baseLrc = "", allowPublicSearch = false }) {
  if (!meta?.title) return null;
  let workingMeta = meta;
  let workingAppleId = appleId || meta.catalogId || "";

  // If we don't have ISRC yet, try fetching Apple catalog metadata by song ID or (in Round 2)
  // public catalog search so cross-script romanized tracks resolve via exact ISRC or canonical native title.
  if (!workingMeta.isrc) {
    if (workingAppleId && isCatalogSong(workingAppleId)) {
      const sf = accountStorefront() || catalogStorefront();
      const res = await publicCatalog(`/v1/catalog/${sf}/songs/${workingAppleId}`).catch(() => null);
      const found = extractSongResourceMeta(res?.data?.[0]);
      if (found) {
        workingMeta = {
          ...workingMeta,
          isrc: found.isrc || workingMeta.isrc || "",
          audioLocale: found.audioLocale || workingMeta.audioLocale || "",
          catalogId: found.catalogId || workingAppleId,
        };
      }
    } else if (allowPublicSearch && !containsHan(workingMeta.title) && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(workingMeta.title)) {
      const song = await lookupAppleCatalogSongPublic(workingMeta, { allowCrossScriptOrigin: true });
      const found = extractSongResourceMeta(song);
      if (found) {
        workingAppleId = song.id;
        // If Apple's catalog search directly returned the native-script canonical title (e.g. CN storefront
        // already stores "スパークル (movie ver.)"), we can use it right away without an extra JP hop!
        if (found.title && normLoose(found.title) !== normLoose(workingMeta.title)) {
          return {
            originMeta: {
              ...workingMeta,
              title: found.title,
              artists: found.artists.length ? found.artists : workingMeta.artists,
              album: found.album || workingMeta.album,
              duration: workingMeta.duration || found.duration,
              isrc: found.isrc || "",
              audioLocale: found.audioLocale || "",
              catalogId: song.id,
            },
            originAppleId: song.id,
            originSf: accountStorefront() || catalogStorefront(),
          };
        }
        workingMeta = {
          ...workingMeta,
          isrc: found.isrc || "",
          audioLocale: found.audioLocale || "",
          catalogId: song.id,
        };
      }
    }
  }

  const storefronts = candidateOriginStorefronts(workingMeta, baseLrc);
  if (!storefronts.length) return null;

  const isrc = String(workingMeta.isrc ?? "").trim().toUpperCase();
  const cacheKey = `${isrc || workingAppleId || normLoose(workingMeta.title)}|${storefronts.join(",")}`;
  if (originMetaCache.has(cacheKey)) {
    return originMetaCache.get(cacheKey);
  }

  for (const originSf of storefronts) {
    let song = null;
    if (isrc) {
      const res = await publicCatalog(
        `/v1/catalog/${originSf}/songs?filter%5Bisrc%5D=${encodeURIComponent(isrc)}`,
      ).catch(() => null);
      song = pickClosestCatalogSong(res?.data, workingMeta.duration);
    }
    if (!song && workingAppleId && isCatalogSong(workingAppleId)) {
      const res = await publicCatalog(`/v1/catalog/${originSf}/songs/${workingAppleId}`).catch(() => null);
      song = pickClosestCatalogSong(res?.data, workingMeta.duration);
    }
    const originMeta = extractSongResourceMeta(song);
    if (originMeta?.title && normLoose(originMeta.title) !== normLoose(workingMeta.title)) {
      const result = {
        originMeta: {
          ...workingMeta,
          title: originMeta.title,
          artists: originMeta.artists.length ? originMeta.artists : workingMeta.artists,
          album: originMeta.album || workingMeta.album,
          duration: workingMeta.duration || originMeta.duration,
          isrc: originMeta.isrc || isrc,
          audioLocale: originMeta.audioLocale || workingMeta.audioLocale || "",
          catalogId: song.id,
        },
        originAppleId: song.id,
        originSf,
      };
      rememberOriginCache(cacheKey, result);
      return result;
    }
  }

  rememberOriginCache(cacheKey, null);
  return null;
}

// ============================================================================
// Fast Early-Settle Parallel Collector (0 ms settle on first verified translation;
// never aborts remaining translation-capable sources on untranslated arrival;
// never lets LRCLIB tail-block once all translation-capable sources finish with an original)
// ============================================================================

async function collectProvidersEarly(providerFactories, {
  outcome,
  meta = null,
  appleParsed = null,
  targetLang = "",
  sourceLang = "",
  mode = "smart",
  preference = null,
  deadlineMs = ROUND1_HARD_DEADLINE_MS,
  onPartialCandidate = null,
  signal = null,
} = {}) {
  const entries = (providerFactories ?? []).map((item) =>
    typeof item === "function"
      ? { name: "", canTranslate: true, fn: item }
      : { name: String(item?.name ?? ""), canTranslate: item?.canTranslate !== false, fn: item.fn },
  );
  if (!entries.length || deadlineMs <= 0 || signal?.aborted) return [];
  const effectiveSource = sourceLang || meta?.audioLocale || "";
  const needTr = Boolean(targetLang && (!appleParsed || lyricsNeedTranslation(appleParsed.lrc, targetLang, { sourceLang: effectiveSource })));

  return new Promise((resolve) => {
    const collected = [];
    const roundAbort = typeof AbortController === "function" ? new AbortController() : null;
    let remaining = entries.length;
    let remainingTranslators = entries.filter((e) => e.canTranslate).length;
    const entryIsDemoted = (entry) => Boolean(
      preference && (
        sourceIsDemoted(entry?.name, preference, "original") ||
        (needTr && sourceIsDemoted(entry?.name, preference, "translation"))
      ),
    );
    let remainingPreferred = entries.filter((entry) => !entryIsDemoted(entry)).length;
    let hasValidOriginal = false;
    let hasDemotedValidCandidate = false;
    let settled = false;
    let graceTimer = null;
    const hardTimer = setTimeout(() => finish(), deadlineMs);
    const onOuterAbort = () => finish();

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onOuterAbort);
      }
      // Immediately abort losing/trailing provider fetches so the YesPlayMusic host's
      // 8-slot fetch pool is freed right away for playback stream() and next tracks.
      try {
        roundAbort?.abort();
      } catch {
        // Ignore abort listener errors.
      }
      resolve(collected);
    };

    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        finish();
        return;
      }
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    const scheduleGrace = (ms) => {
      if (settled) return;
      if (!graceTimer) {
        graceTimer = setTimeout(() => finish(), ms);
      }
    };

    const evaluateCandidate = (cand) => {
      if (!cand?.lyrics || !isTimedLRC(cand.lyrics)) return;
      const originalDemoted = sourceIsDemoted(cand.source, preference, "original");
      const translationSource = cand.trFrom || (cand.tr ? cand.source : "");
      const translationDemoted = sourceIsDemoted(translationSource, preference, "translation");
      const demotedForRequest = originalDemoted || (needTr && translationDemoted);
      // Priority mode respects PRIORITY_ORDER rather than racing to the first responder.
      if (mode === "priority") return;

      if (appleParsed?.lrc && needTr) {
        // Apple already has verified original lyrics; settle IMMEDIATELY (0 ms) ONLY when
        // a provider delivers a strict 1:1 FULL verified translation of the SAME song.
        // If a provider covers all sentences semantically via N:1 line-split groups (`semanticTier === "full"`
        // while `tier !== "full"`), keep waiting for a line-break-aligned donor (e.g. QQ matching Apple's
        // splits) and DO NOT trigger partial MT (no lines are missing semantically!).
        // Only genuinely partial translations (`semanticTier === "partial"`) kick off partial MT.
        if (cand.tr && baseLang(cand.trLang) === baseLang(targetLang)) {
          if (lyricsBodySimilarity(appleParsed.lrc, cand.lyrics) < APPLE_ANCHOR_MIN_SIM) return;
          const borrowed = borrowedTranslation(appleParsed.lrc, cand.lyrics, cand.tr, { allowPartial: true });
          if (!borrowed.ok) return;
          const cov = classifyTranslationCoverage(appleParsed.lrc, borrowed.tr, cand.trLang, targetLang, {
            coveredStamps: borrowed.coveredStamps,
            sourceLang: effectiveSource,
          });
          if (cov.tier === "full") {
            if (demotedForRequest) {
              hasDemotedValidCandidate = true;
            } else {
              finish();
            }
            return;
          }
          if (cov.semanticTier === "partial" && !demotedForRequest) {
            onPartialCandidate?.({ cand, borrowedTr: borrowed.tr, coveredStamps: borrowed.coveredStamps, cov });
          }
          if (cov.semanticTier === "partial" && demotedForRequest) hasDemotedValidCandidate = true;
        }
        return;
      }

      // No Apple original lyrics yet: check score sanity before settling.
      const quickScore = meta
        ? scoreLyricCandidate(meta, cand, { targetLang })
        : 100;
      if (quickScore < 100) return;
      hasValidOriginal = true;
      if (demotedForRequest) hasDemotedValidCandidate = true;

      if (needTr) {
        const cov = classifyTranslationCoverage(cand.lyrics, cand.tr, cand.trLang, targetLang, {
          sourceLang: effectiveSource,
        });
        // Settle IMMEDIATELY (0 ms) ONLY on a strict 1:1 full verified translation.
        // Genuinely partial translations keep waiting for remaining full-translation sources
        // while triggering immediate background partial completion.
        if (cov.tier === "full") {
          if (!demotedForRequest) finish();
        } else if (cov.semanticTier === "partial") {
          if (!demotedForRequest) onPartialCandidate?.({ cand, borrowedTr: "", coveredStamps: [], cov });
        }
        return;
      }

      // No translation needed (e.g. native Chinese song or translation off):
      // settle immediately on word-timed lyrics, or wait briefly (300ms) for a word-timed upgrade.
      if (cand.hasWordTiming) {
        if (!demotedForRequest) finish();
      } else {
        if (!demotedForRequest) scheduleGrace(PLAIN_LRC_GRACE_MS);
      }
    };

    const onProviderDone = (entry) => {
      if (settled) return;
      remaining--;
      if (entry.canTranslate) remainingTranslators--;
      if (!entryIsDemoted(entry)) remainingPreferred--;
      if (remaining <= 0) {
        if (outcome) outcome.complete = !outcome.failed && !roundHadNetworkError(roundAbort?.signal);
        finish();
        return;
      }
      // Once every translation-capable provider has finished and we already have a valid original,
      // don't let a trailing untranslated source (LRCLIB) stall the pipeline.
      if (mode !== "priority" && needTr && !appleParsed?.lrc && remainingTranslators <= 0 && hasValidOriginal) {
        finish();
      }
      if (mode !== "priority" && remainingPreferred <= 0 && hasDemotedValidCandidate) {
        finish();
      }
    };

    for (const entry of entries) {
      Promise.resolve()
        .then(() => entry.fn(roundAbort?.signal ?? null))
        .then(
          (cand) => {
            if (settled) return;
            if (cand) {
              collected.push(cand);
              evaluateCandidate(cand);
            }
            onProviderDone(entry);
          },
          () => {
            if (outcome) outcome.failed = true;
            onProviderDone(entry);
          },
        );
    }
  });
}

async function fetchThirdPartyCandidates(meta, {
  outcome,
  appleId = "",
  originAppleId = "",
  appleParsed = null,
  targetLang = "",
  sourceLang = "",
  mode = "smart",
  preference = null,
  deadlineMs = ROUND1_HARD_DEADLINE_MS,
  onPartialCandidate = null,
} = {}) {
  return withProviderSlot(async () => {
    const effectiveSource = sourceLang || meta?.audioLocale || "";
    const needTrOnly = Boolean(
      appleParsed?.lrc && targetLang && lyricsNeedTranslation(appleParsed.lrc, targetLang, { sourceLang: effectiveSource }),
    );
    const targetIsZh = !targetLang || baseLang(targetLang) === "zh";
    const pruneChineseOnly = Boolean(targetLang && !targetIsZh && mode !== "priority");

    const factories = [];
    const amllIds = [...new Set([appleId, originAppleId].filter(Boolean))];
    for (const id of amllIds) {
      factories.push({
        name: "amll",
        canTranslate: true,
        fn: (signal) => fetchAMLLCandidate(meta, { appleId: id, targetLang, signal }),
      });
    }

    if (needTrOnly && pruneChineseOnly) {
      // Apple already provides original lyrics and target language is non-Chinese:
      // domestic CN providers (NetEase/QQ/Kugou/Soda/Kuwo/Migu) only carry Chinese translations
      // and LRCLIB has none. Query only multi-lingual community sources (AMLL + Deezer) so we
      // finish fast (~0.2-0.5s) and hand off cleanly to on-device / web translation without
      // saturating the host's 8-slot HTTP pool.
      factories.push({
        name: "deezer",
        canTranslate: true,
        fn: (signal) => fetchDeezerCandidate(meta, { targetLang, signal }),
      });
    } else {
      const domesticCanTranslate = !pruneChineseOnly;
      factories.push(
        { name: "netease", canTranslate: domesticCanTranslate, fn: (signal) => fetchNetEaseCandidate(meta, { signal }) },
        { name: "qq", canTranslate: domesticCanTranslate, fn: (signal) => fetchQQCandidate(meta, { signal }) },
      );
      if (pruneChineseOnly) {
        // Put Deezer right after NetEase/QQ when searching for non-Chinese translations without Apple lyrics,
        // so AMLL + Deezer finish quickly and let collectProvidersEarly settle as soon as any valid original arrives.
        factories.push({ name: "deezer", canTranslate: true, fn: (signal) => fetchDeezerCandidate(meta, { targetLang, signal }) });
      }
      factories.push(
        { name: "kugou", canTranslate: domesticCanTranslate, fn: (signal) => fetchKugouCandidate(meta, { signal }) },
        { name: "soda", canTranslate: domesticCanTranslate, fn: (signal) => fetchSodaCandidate(meta, { signal }) },
        { name: "kuwo", canTranslate: domesticCanTranslate, fn: (signal) => fetchKuwoCandidate(meta, { signal }) },
        { name: "migu", canTranslate: domesticCanTranslate, fn: (signal) => fetchMiguCandidate(meta, { signal }) },
      );
      if (!pruneChineseOnly) {
        factories.push({ name: "deezer", canTranslate: true, fn: (signal) => fetchDeezerCandidate(meta, { targetLang, signal }) });
      }
      // LRCLIB never provides translations; skip it when we already have Apple's lyrics and only need translation.
      if (!needTrOnly || mode === "priority") {
        factories.push({ name: "lrclib", canTranslate: false, fn: (signal) => fetchLRCLIBCandidate(meta, { signal }) });
      }
    }

    return collectProvidersEarly(factories, {
      outcome,
      meta,
      appleParsed,
      targetLang,
      sourceLang: effectiveSource,
      mode,
      preference,
      deadlineMs: Math.min(ROUND1_HARD_DEADLINE_MS, deadlineMs),
      onPartialCandidate,
    });
  });
}

// Port of Lyrimuse origintitle.go + titlereverse.go (Round 2):
// When Round 1 still lacks lyrics or a usable translation, recover the native title via
// Apple ISRC origin storefront lookup, NetEase sung-lyric snippet search (type=1006),
// and guarded artist+duration search (with body/album/title verification).
async function fetchRound2TranslationRecovery({
  meta,
  baseLines,
  baseLrc,
  authoritativeBaseLrc = "",
  appleId,
  targetLang,
  mode = "smart",
  preference = null,
  originAlreadyTried = false,
  deadlineMs = ROUND2_DEADLINE_MS,
  onPartialCandidate = null,
}) {
  if (!meta?.title || deadlineMs < 300) return { candidates: [], verifiedAltTitles: [] };
  const round2DeadlineAt = Date.now() + Math.min(ROUND2_DEADLINE_MS, deadlineMs);
  const verifiedAltTitles = [];
  const tasks = [];
  const targetIsZh = !targetLang || baseLang(targetLang) === "zh";
  const pruneChineseOnly = Boolean(targetLang && !targetIsZh && mode !== "priority");

  // Path A: NetEase lyric-snippet search (type=1006) — verified by lyric body overlap >= 0.30.
  if (baseLines?.length >= 4 && (!pruneChineseOnly || !baseLrc)) {
    tasks.push({
      name: "netease-snippet",
      canTranslate: !pruneChineseOnly,
      fn: async (signal) => {
        const cand = await fetchNetEaseByLyrics(baseLines, meta, { signal });
        if (cand?.title) verifiedAltTitles.push(cand.title);
        return cand;
      },
    });
  }

  // Path A2: Guarded NetEase artist + exact duration match (requires body similarity >= 0.30
  // when authoritativeBaseLrc exists, or title/album/alias/qualifier evidence when absent).
  if (!pruneChineseOnly || !baseLrc) {
    tasks.push({
      name: "netease-duration",
      canTranslate: !pruneChineseOnly,
      fn: (signal) => fetchNetEaseByArtistDuration(meta, { baseLrc: authoritativeBaseLrc, signal }),
    });
  }

  // Path B: Origin storefront ISRC lookup (if not already resolved before Round 1).
  if (!originAlreadyTried) {
    tasks.push({
      name: "origin-isrc",
      canTranslate: true,
      fn: async (signal) => {
        if (signal?.aborted) return null;
        const originInfo = await resolveOriginCatalogMeta({
          meta,
          appleId,
          baseLrc,
          allowPublicSearch: true,
        });
        if (signal?.aborted || !originInfo?.originMeta?.title) return null;
        verifiedAltTitles.push(originInfo.originMeta.title);
        const remaining = round2DeadlineAt - Date.now();
        if (remaining < 200) return null;
        const altQuery = originInfo.originMeta;
        const subFactories = [];
        if (originInfo.originAppleId && originInfo.originAppleId !== appleId) {
          subFactories.push({
            name: "amll",
            canTranslate: true,
            fn: (subSignal) => fetchAMLLCandidate(altQuery, { appleId: originInfo.originAppleId, targetLang, signal: subSignal }),
          });
        }
        if (!pruneChineseOnly || !baseLrc) {
          const domesticCanTranslate = !pruneChineseOnly;
          subFactories.push(
            { name: "netease", canTranslate: domesticCanTranslate, fn: (subSignal) => fetchNetEaseCandidate(altQuery, { signal: subSignal }) },
            { name: "qq", canTranslate: domesticCanTranslate, fn: (subSignal) => fetchQQCandidate(altQuery, { signal: subSignal }) },
            { name: "kugou", canTranslate: domesticCanTranslate, fn: (subSignal) => fetchKugouCandidate(altQuery, { signal: subSignal }) },
            { name: "soda", canTranslate: domesticCanTranslate, fn: (subSignal) => fetchSodaCandidate(altQuery, { signal: subSignal }) },
            { name: "kuwo", canTranslate: domesticCanTranslate, fn: (subSignal) => fetchKuwoCandidate(altQuery, { signal: subSignal }) },
            { name: "migu", canTranslate: domesticCanTranslate, fn: (subSignal) => fetchMiguCandidate(altQuery, { signal: subSignal }) },
          );
        }
        if (!subFactories.length) return null;
        const found = await collectProvidersEarly(subFactories, {
          meta: altQuery,
          appleParsed: baseLrc ? { lrc: baseLrc } : null,
          targetLang,
          mode,
          preference,
          deadlineMs: remaining,
          onPartialCandidate,
          signal,
        });
        return (
          found.find((c) => classifyTranslationCoverage(c.lyrics, c.tr, c.trLang, targetLang).tier === "full") ??
          found.find((c) => classifyTranslationCoverage(c.lyrics, c.tr, c.trLang, targetLang).tier === "partial") ??
          found[0] ??
          null
        );
      },
    });
  }

  if (!tasks.length) return { candidates: [], verifiedAltTitles };
  const candidates = await withProviderSlot(() =>
    collectProvidersEarly(tasks, {
      meta,
      appleParsed: baseLrc ? { lrc: baseLrc } : null,
      targetLang,
      mode,
      preference,
      deadlineMs: Math.max(200, round2DeadlineAt - Date.now()),
      onPartialCandidate,
    }),
  );
  return { candidates, verifiedAltTitles: [...new Set(verifiedAltTitles)] };
}

function stripMismatchedTranslations(lines, tr, trLang, targetLang, trFrom = "", coveredStamps = []) {
  const trMatchesTarget = Boolean(targetLang && trLang && baseLang(trLang) === baseLang(targetLang));
  if (!targetLang || !trMatchesTarget) {
    return {
      lines: stripLineTranslations(lines),
      tr: "",
      trLang: "",
      trFrom: "",
      coveredStamps: [],
    };
  }
  return {
    lines,
    tr,
    trLang,
    trFrom,
    coveredStamps: Array.isArray(coveredStamps) ? coveredStamps : [],
  };
}

function pickFromCandidates(meta, candidates, { appleParsed, targetLang, sourceLang = "", mode, preference = null }) {
  if (!candidates.length) {
    return { lines: [], lrc: "", tr: "", trLang: "", coveredStamps: [], winner: null, ranked: [] };
  }
  const effectiveSource = sourceLang || meta?.audioLocale || "";
  const ranked = rankLyricCandidates(meta ?? { title: "" }, candidates, {
    targetLang,
    mode,
    priorityOrder: PRIORITY_ORDER,
    preference,
  });
  const valid = ranked.filter((c) => c.score >= 0);
  const preferred = valid.filter((candidate) => (
    !candidate.originalDemoted && (!targetLang || !candidate.translationDemoted)
  ));
  const selectionPool = preferred.length ? preferred : valid;
  let winner = selectionPool[0] ?? null;

  // In smart mode when the track needs a translation, NEVER let an untranslated or heavily
  // line-split-mismatched candidate (e.g. Kugou 35 lines borrowing 20-line NetEase -> 45.7% 1:1)
  // beat a valid candidate that ALREADY has a strict 1:1 FULL translation (e.g. NetEase 20/20)!
  // Within the same translation quality tier, higher score still wins (Apple word-timed + 1:1 borrow
  // > QQ/Soda word-timed + native tr > NetEase line-timed + native tr).
  if (mode !== "priority" && targetLang && selectionPool.length > 1) {
    const needsTr = selectionPool.some((c) => lyricsNeedTranslation(c.lyrics, targetLang, { sourceLang: effectiveSource }));
    if (needsTr) {
      const annotated = selectionPool.map((c) => ({
        c,
        cov: classifyTranslationCoverage(c.lyrics, c.tr, c.trLang, targetLang, {
          coveredStamps: c.trCoveredStamps,
          sourceLang: effectiveSource,
        }),
      }));
      const full1to1 = annotated.find((e) => e.cov.tier === "full");
      if (full1to1) {
        winner = full1to1.c;
      } else {
        const semanticFull = annotated.find((e) => e.cov.semanticTier === "full");
        if (semanticFull) winner = semanticFull.c;
      }
    }
  }

  if (winner) {
    let lines = winner.lines ?? [];
    if (winner.trFrom && winner.tr) {
      lines = attachTranslationLRC(stripLineTranslations(lines), winner.tr, 150);
    }
    const cleaned = stripMismatchedTranslations(
      lines,
      winner.tr,
      winner.trLang,
      targetLang,
      winner.trFrom,
      winner.trCoveredStamps,
    );
    return {
      lines: cleaned.lines,
      lrc: winner.lyrics,
      tr: cleaned.tr,
      trLang: cleaned.trLang,
      coveredStamps: cleaned.coveredStamps,
      winner: cleaned.trFrom === winner.trFrom ? winner : { ...winner, tr: cleaned.tr, trLang: cleaned.trLang, trFrom: cleaned.trFrom },
      ranked,
    };
  }
  if (appleParsed?.lines?.length) {
    const cleaned = stripMismatchedTranslations(
      appleParsed.lines,
      appleParsed.tr,
      appleParsed.trLang,
      targetLang,
    );
    return {
      lines: cleaned.lines,
      lrc: appleParsed.lrc,
      tr: cleaned.tr,
      trLang: cleaned.trLang,
      coveredStamps: [],
      winner: null,
      ranked,
    };
  }
  return { lines: [], lrc: "", tr: "", trLang: "", coveredStamps: [], winner: null, ranked };
}

function resolveSourcesFromPick(picked, { appleParsed, targetLang, sourceLang = "" }) {
  if (picked.winner) {
    const lyricSource = picked.winner.source || "";
    const chosenLrc = picked.lrc || linesToLRC(picked.lines);
    const chosenTr = picked.tr || linesTranslationsToLRC(picked.lines);
    let translationSource = "";
    if (targetLang) {
      if (picked.winner.trFrom && picked.tr) {
        translationSource = picked.winner.trFrom;
      } else if (chosenTr) {
        const cov = classifyTranslationCoverage(chosenLrc, chosenTr, picked.trLang, targetLang, {
          coveredStamps: picked.coveredStamps,
          sourceLang,
        });
        if (cov.tier !== "none" || cov.semanticTier !== "none") {
          translationSource = lyricSource;
        }
      }
    }
    return { lyricSource, translationSource };
  }
  if (appleParsed?.lines?.length) {
    const hasTr = Boolean(
      targetLang &&
      appleParsed.tr &&
      classifyTranslationCoverage(appleParsed.lrc, appleParsed.tr, appleParsed.trLang, targetLang, { sourceLang }).tier !== "none",
    );
    return { lyricSource: "apple", translationSource: hasTr ? "apple" : "" };
  }
  return { lyricSource: "", translationSource: "" };
}

function findBestPartialCandidate(picked, { appleParsed, targetLang, sourceLang = "" }) {
  if (!targetLang) return null;
  if (picked?.lines?.length) {
    const lrc = picked.lrc || linesToLRC(picked.lines);
    const tr = picked.tr || linesTranslationsToLRC(picked.lines);
    const cov = classifyTranslationCoverage(lrc, tr, picked.trLang, targetLang, {
      coveredStamps: picked.coveredStamps,
      sourceLang,
    });
    if (cov.semanticTier === "partial") {
      const { lyricSource, translationSource } = resolveSourcesFromPick(picked, { appleParsed, targetLang, sourceLang });
      return {
        lines: picked.lines,
        lyricSource: lyricSource || "apple",
        translationSource: translationSource || lyricSource || "",
        coverage: cov.directCoverage,
        coveredStamps: picked.coveredStamps ?? [],
      };
    }
  }
  let best = null;
  for (const c of picked?.ranked ?? []) {
    if (!c || c.score < 0 || !c.lines?.length) continue;
    const tr = c.tr || linesTranslationsToLRC(c.lines);
    const cov = classifyTranslationCoverage(c.lyrics, tr, c.trLang, targetLang, {
      coveredStamps: c.trCoveredStamps,
      sourceLang,
    });
    if (cov.semanticTier !== "partial") continue;
    if (!best || cov.directCoverage > best.coverage) {
      const rawLines = c.trFrom && c.tr ? attachTranslationLRC(stripLineTranslations(c.lines), c.tr, 150) : c.lines;
      best = {
        lines: rawLines,
        lyricSource: c.source || "",
        translationSource: c.trFrom || c.source || "",
        coverage: cov.directCoverage,
        coveredStamps: c.trCoveredStamps ?? [],
      };
    }
  }
  return best;
}

function aiCacheMode(translateMode, ai) {
  return ai ? translateMode + "|ai-v2:" + ai.model : translateMode;
}

async function resolveMultiSourceLines({
  ai,
  meta,
  appleParsed = null,
  appleId = "",
  identityFromLocalClient = true,
  mode,
  targetLang,
  translateMode,
  preference = null,
  check,
}) {
  const outcome = {complete:false, failed:false};
  const totalDeadlineAt = Date.now() + LYRICS_TOTAL_BUDGET_MS;
  const remainingBudget = () => Math.max(0, totalDeadlineAt - Date.now());
  const sourceLang = meta?.audioLocale || "";

  const candidates = [];
  if (appleParsed?.lines?.length) {
    candidates.push(appleToCandidate(appleParsed, meta, { identityFromLocalClient }));
  }

  let searchMeta = meta;
  let scoreMeta = meta;
  let originAppleId = "";
  let originAlreadyTried = false;

  const appleTrCov = appleParsed?.lines?.length && targetLang
    ? classifyTranslationCoverage(appleParsed.lrc, appleParsed.tr, appleParsed.trLang, targetLang, { sourceLang })
    : { tier: "none", semanticTier: "none", coverage: 0 };
  const appleNeedsTr = Boolean(
    appleParsed?.lines?.length &&
    targetLang &&
    lyricsNeedTranslation(appleParsed.lrc, targetLang, { sourceLang }) &&
    appleTrCov.tier !== "full",
  );
  // Never spawn on-device amtranslate hedge when user chose "online" (Web only) or "off".
  const canHedge = Boolean(
    !ai &&
    mode !== "apple-only" &&
    appleNeedsTr &&
    appleTrCov.tier === "none" &&
    (translateMode === "auto" || translateMode === "local") &&
    canHedgeOnDeviceTranslate(targetLang),
  );

  let hedgeTimer = null;
  let hedgeJob = null;
  let hedgeAborted = false;
  let partialJob = null;
  let partialJobState = null;

  const cancelHedge = () => {
    hedgeAborted = true;
    if (hedgeTimer) {
      clearTimeout(hedgeTimer);
      hedgeTimer = null;
    }
    if (hedgeJob) {
      hedgeJob.cancel();
      hedgeJob = null;
    }
  };

  const cancelPartial = () => {
    if (partialJob) {
      partialJob.cancel();
      partialJob = null;
    }
  };

  const startPartialFill = ({ baseLines, lyricSource, translationSource, coverage = 0, coveredStamps = [] }) => {
    if (partialJobState || !Array.isArray(baseLines) || !baseLines.length || !targetLang) return;
    // Cancel full-translation hedge to avoid spawning two concurrent amtranslate workers.
    cancelHedge();
    partialJobState = { baseLines, lyricSource, translationSource, coverage, coveredStamps };
    if (translateMode !== "off" && mode !== "apple-only") {
      const deadlineAt = Math.min(totalDeadlineAt, Date.now() + TRANSLATE_TOTAL_BUDGET_MS);
      if (deadlineAt - Date.now() >= 300) {
        partialJob = startPartialCompletionTranslate(baseLines, targetLang, {
          mode: translateMode,
          deadlineAt,
          skipStamps: coveredStamps,
          sourceLang,
        });
      }
    }
  };

  const handlePartialCandidate = ({ cand, borrowedTr = "", coveredStamps = [], cov }) => {
    if (mode === "priority" || !targetLang || !cand || partialJobState) return;
    if (cov?.semanticTier !== "partial") return;
    let baseLines = null;
    let lyricSource = "";
    let translationSource = "";
    if (appleParsed?.lines?.length && borrowedTr) {
      baseLines = attachTranslationLRC(stripLineTranslations(appleParsed.lines), borrowedTr, 150);
      lyricSource = "apple";
      translationSource = cand.source || "";
    } else if (cand.lines?.length) {
      baseLines = cand.lines;
      lyricSource = cand.source || "";
      translationSource = cand.trFrom || cand.source || "";
    }
    if (!baseLines) return;
    startPartialFill({
      baseLines,
      lyricSource,
      translationSource,
      coverage: cov?.directCoverage ?? cov?.coverage ?? 0,
      coveredStamps,
    });
  };

  try {
    // If Apple's own official translation is partial, kick off background partial completion
    // immediately while Round 1/2 still search for a full community translation.
    if (appleNeedsTr && appleTrCov.tier === "partial") {
      startPartialFill({
        baseLines: appleParsed.lines,
        lyricSource: "apple",
        translationSource: "apple",
        coverage: appleTrCov.coverage,
        coveredStamps: [],
      });
    }

    // Fast-path Round 1 cross-script origin lookup: when we ALREADY know the track's origin
    // script differs from its localized title (via ISRC, audioLocale, or Apple's native kana/hangul
    // lyrics), reuse cached jp-titles altTitle if present, otherwise resolve via Apple ISRC lookup.
    if (mode !== "apple-only" && meta?.title) {
      const preOriginHints = candidateOriginStorefronts(meta, appleParsed?.lrc ?? "");
      const knownNativeAlt = preOriginHints.length
        ? (meta.altTitles ?? []).find((alt) => preOriginHints.some((sf) => titleHasStorefrontNativeScript(alt, sf)))
        : "";
      if (knownNativeAlt && normLoose(knownNativeAlt) !== normLoose(meta.title)) {
        originAlreadyTried = true;
        searchMeta = { ...meta, title: knownNativeAlt };
      } else if (preOriginHints.length && (meta.isrc || (appleId && isCatalogSong(appleId)))) {
        originAlreadyTried = true;
        const originInfo = await resolveOriginCatalogMeta({
          meta,
          appleId,
          baseLrc: appleParsed?.lrc ?? "",
          allowPublicSearch: false,
        });
        check?.();
        if (originInfo?.originMeta?.title) {
          searchMeta = originInfo.originMeta;
          originAppleId = originInfo.originAppleId || "";
          scoreMeta = {
            ...meta,
            altTitles: [...new Set([...(meta.altTitles ?? []), originInfo.originMeta.title])],
          };
        }
      }

      // Schedule 500ms delayed hedged macOS local translation so 99%+ fast community hits
      // never spawn/SIGKILL amtranslate, while untranslated tracks hide local translate latency behind Round 1/2!
      if (canHedge) {
        hedgeTimer = setTimeout(() => {
          hedgeTimer = null;
          if (hedgeAborted || partialJobState) return;
          const hedgeDeadline = Math.min(totalDeadlineAt, Date.now() + TRANSLATE_TOTAL_BUDGET_MS);
          if (hedgeDeadline - Date.now() >= 400) {
            hedgeJob = startHedgeOnDeviceTranslate(stripLineTranslations(appleParsed.lines), targetLang, {
              deadlineAt: hedgeDeadline,
              sourceLang,
            });
          }
        }, HEDGE_LOCAL_TRANSLATE_DELAY_MS);
      }

      const round1Budget = Math.min(ROUND1_HARD_DEADLINE_MS, remainingBudget());
      if (round1Budget >= 200) {
        const thirdParty = await fetchThirdPartyCandidates(searchMeta, {
          outcome,
          appleId,
          originAppleId,
          appleParsed,
          targetLang,
          sourceLang,
          mode,
          preference,
          deadlineMs: round1Budget,
          onPartialCandidate: handlePartialCandidate,
        });
        check?.();
        candidates.push(...thirdParty);
      }
    }

    let picked = pickFromCandidates(scoreMeta, candidates, { appleParsed, targetLang, sourceLang, mode, preference });

    const hasFullTr = (p) => {
      if (!targetLang || !p?.lines?.length) return true;
      const lrc = p.lrc || linesToLRC(p.lines);
      const tr = p.tr || linesTranslationsToLRC(p.lines);
      const cov = classifyTranslationCoverage(lrc, tr, p.trLang, targetLang, {
        coveredStamps: p.coveredStamps,
        sourceLang,
      });
      return (
        cov.tier === "full" ||
        cov.semanticTier === "full" ||
        !lyricsNeedTranslation(lrc, targetLang, { sourceLang })
      );
    };

    if (hasFullTr(picked)) {
      cancelHedge();
      cancelPartial();
    }

    // Round-2 recovery when Round 1 returned no lyrics OR still lacks a FULL translation.
    // Smart skip: if Apple original exists, Round 1 already confirmed the exact same song
    // (3-gram sim >= 0.45) on a community source, and no unresolved cross-script hint remains,
    // skip redundant Round 2 and proceed straight to partial/full translation.
    const round1ConfirmedSameSong = Boolean(
      appleParsed?.lrc &&
      candidates.some(
        (c) => c.source !== "apple" && c.lyrics && lyricsBodySimilarity(appleParsed.lrc, c.lyrics) >= SKIP_ROUND2_MIN_SIM,
      ),
    );
    const hasUnresolvedCrossScriptHint = Boolean(
      !originAlreadyTried && candidateOriginStorefronts(meta, appleParsed?.lrc ?? "").length > 0,
    );
    // When targetLang is non-Chinese and we already have original lyrics (>= 3 lines),
    // Round 2 NetEase snippet/duration recovery cannot yield non-Chinese translations.
    // Skip it (unless an unresolved cross-script origin storefront still needs AMLL lookup)
    // and move straight to on-device / web translation.
    const skipRound2ForNonZhTr = Boolean(
      targetLang &&
      baseLang(targetLang) !== "zh" &&
      mode !== "priority" &&
      picked.lines.length >= 3 &&
      !hasUnresolvedCrossScriptHint,
    );
    const needsRound2 =
      mode !== "apple-only" &&
      meta?.title &&
      remainingBudget() >= 500 &&
      (
        picked.lines.length === 0 ||
        (
          picked.lines.length >= 3 &&
          !hasFullTr(picked) &&
          !skipRound2ForNonZhTr &&
          (!round1ConfirmedSameSong || hasUnresolvedCrossScriptHint)
        )
      );

    if (needsRound2) {
      const extra = await fetchRound2TranslationRecovery({
        meta,
        baseLines: appleParsed?.lines?.length ? appleParsed.lines : picked.lines,
        baseLrc: appleParsed?.lrc || picked.lrc || linesToLRC(picked.lines),
        authoritativeBaseLrc: appleParsed?.lrc || "",
        appleId,
        targetLang,
        mode,
        preference,
        originAlreadyTried,
        deadlineMs: Math.min(ROUND2_DEADLINE_MS, remainingBudget()),
        onPartialCandidate: handlePartialCandidate,
      });
      check?.();
      if (extra.candidates.length) {
        candidates.push(...extra.candidates);
        const mergedAlt = [...new Set([...(scoreMeta.altTitles ?? []), ...extra.verifiedAltTitles])];
        scoreMeta = mergedAlt.length ? { ...scoreMeta, altTitles: mergedAlt } : scoreMeta;
        picked = pickFromCandidates(scoreMeta, candidates, { appleParsed, targetLang, sourceLang, mode, preference });
      }
    }

    // Never let the hedge timer fire after search phases have already finished.
    if (hedgeTimer) {
      clearTimeout(hedgeTimer);
      hedgeTimer = null;
    }

    let chosenLines = picked.lines;
    const chosenLrc = picked.lrc || linesToLRC(chosenLines);
    const chosenTr = picked.tr || linesTranslationsToLRC(chosenLines);
    let { lyricSource, translationSource } = resolveSourcesFromPick(picked, { appleParsed, targetLang, sourceLang });

    const chosenCov = targetLang && chosenLines.length
      ? classifyTranslationCoverage(chosenLrc, chosenTr, picked.trLang, targetLang, {
          coveredStamps: picked.coveredStamps,
          sourceLang,
        })
      : { tier: "full", semanticTier: "full", coverage: 1 };
    const stillNeedsTranslation = Boolean(
      chosenLines.length &&
      mode !== "apple-only" &&
      targetLang &&
      chosenCov.tier !== "full" &&
      chosenCov.semanticTier !== "full" &&
      lyricsNeedTranslation(chosenLrc, targetLang, { sourceLang }),
    );

    if (!stillNeedsTranslation) {
      cancelHedge();
      cancelPartial();
      return { lines: chosenLines, lyricSource, translationSource, completeMiss: !chosenLines.length && outcome.complete };
    }

    // Priority 2 (after all full community sources failed, strictly BEFORE full machine translation):
    // Genuinely partial community/official translation — complete ONLY missing lines via MT if enabled
    // (skipping any N:1 borrow-group sub-lines in `coveredStamps`), and fall back intact if MT fails.
    const rankedPartial = findBestPartialCandidate(picked, { appleParsed, targetLang, sourceLang });
    const partialChoice = rankedPartial || (
      partialJobState
        ? {
            lines: partialJobState.baseLines,
            lyricSource: partialJobState.lyricSource,
            translationSource: partialJobState.translationSource,
            coverage: partialJobState.coverage,
            coveredStamps: partialJobState.coveredStamps ?? [],
          }
        : null
    );

    if (partialChoice) {
      cancelHedge();
      let finalPartialLines = partialChoice.lines;
      let finalLyricSource = partialChoice.lyricSource || lyricSource;
      let finalTrSource = partialChoice.translationSource || finalLyricSource;

      if (translateMode !== "off") {
        const sameAsRunning = Boolean(
          partialJob &&
          partialJobState &&
          partialJobState.lyricSource === finalLyricSource &&
          partialJobState.translationSource === finalTrSource,
        );
        let mt = null;
        if (sameAsRunning) {
          mt = await partialJob.promise;
          partialJob = null;
          check?.();
        } else {
          const budget = Math.min(TRANSLATE_TOTAL_BUDGET_MS, remainingBudget());
          if (budget >= 300) {
            cancelPartial();
            mt = await machineTranslateStructuredLines(finalPartialLines, targetLang, {
              mode: translateMode,
              deadlineAt: Date.now() + budget,
              partialFill: true,
              skipStamps: partialChoice.coveredStamps,
              sourceLang,
            }).catch(() => ({ lines: finalPartialLines, providers: [] }));
            check?.();
          } else {
            cancelPartial();
          }
        }
        if (mt?.providers?.length) {
          finalPartialLines = mt.lines;
          finalTrSource = finalTrSource
            ? `${finalTrSource}+${mt.providers.join("+")}`
            : mt.providers.join("+");
        }
      } else {
        cancelPartial();
      }
      return {
        lines: finalPartialLines,
        lyricSource: finalLyricSource,
        translationSource: finalTrSource,
      };
    }

    // Priority 3: No full or partial translation available -> strip any mismatched-language
    // translations and run full on-device/online machine translation for `targetLang`.
    cancelPartial();
    chosenLines = stripLineTranslations(chosenLines);
    translationSource = "";
    if (translateMode === "off") {
      cancelHedge();
      return { lines: chosenLines, lyricSource, translationSource };
    }

    let hedgeResult = null;
    if (hedgeJob) {
      if (appleParsed?.lines && lyricSource === "apple") {
        hedgeResult = await hedgeJob.promise;
        hedgeJob = null;
        check?.();
      } else {
        cancelHedge();
      }
    }
    const translateBudget = Math.min(TRANSLATE_TOTAL_BUDGET_MS, remainingBudget());
    const deadlineAt = Date.now() + Math.max(0, translateBudget);
    let aiUsed = false;
    let aiTried = false;
    let cacheable = true;
    // Only this branch has no usable platform translation. Keep partialChoice above AI-free.
    if (ai && chosenCov.tier === "none" && chosenCov.semanticTier !== "partial") {
      const ensureCurrent = () => {
        check?.();
        if (!ai.current() || resolveLyricsMode() !== mode || resolveAutoTranslateMode() !== translateMode ||
            resolveTargetTranslationLang() !== targetLang) throw new Error("Lyrics settings changed");
      };
      ensureCurrent();
      const work = extractTranslatableWork(chosenLines, targetLang, {sourceLang});
      const end = Math.min(Date.now() + AI_TRANSLATE_WINDOW_MS, deadlineAt - AI_MT_RESERVE_MS);
      const result = await translateAI(ai, work.uniqueTexts, targetLang, end, ensureCurrent, {
        title: meta?.title,
        artists: meta?.artists,
        album: meta?.album,
        sourceLang: inferLyricsSourceLang(chosenLrc, sourceLang),
      });
      aiTried = true;
      ensureCurrent();
      cacheable = result.every(Boolean);
      for (let i=0; i<work.workIndices.length; i++) {
        const value = result[work.workToUnique[i]];
        if (!value) continue;
        const pos = work.workIndices[i];
        chosenLines[pos] = {...chosenLines[pos], translation:value};
        aiUsed = true;
      }
      if (aiUsed) translationSource = ai.id;
      if (aiUsed && cacheable) {
        return {lines:chosenLines,lyricSource,translationSource,aiUsed,aiTried,aiModel:ai.model};
      }
    }
    if (deadlineAt-Date.now() >= 300 || hedgeResult) {
      const mt = await machineTranslateStructuredLines(chosenLines, targetLang, {
        mode: translateMode, deadlineAt, hedgeResult, partialFill: aiUsed, sourceLang,
      }).catch(() => ({ lines: chosenLines, providers: [] }));
      check?.();
      if (mt?.providers?.length) {
        chosenLines = mt.lines;
        translationSource = [translationSource,...mt.providers].filter(Boolean).join("+");
      }
    }
    const debugResult = { lines: chosenLines, lyricSource, translationSource, cacheable, needsAI: true };
    return { lines: chosenLines, lyricSource, translationSource, cacheable, needsAI: true, aiUsed, aiTried, aiModel: ai?.model || "" };
  } catch (err) {
    cancelHedge();
    cancelPartial();
    throw err;
  }
}

async function runLyricsForId(id, ai, deferred, isCurrent, trace = null) {
  const mode = resolveLyricsMode();
  const targetLang = resolveTargetTranslationLang();
  const translateMode = resolveAutoTranslateMode();
  const chineseVariant = resolveChineseVariant();

  if (!hasSession()) return {};
  if (!isCatalogSong(id) && !(mode !== "apple-only" && isLibrarySong(id))) return {};

  const sf = accountStorefront() || catalogStorefront();
  const cacheKey = lyricsCacheKey({
    kind: "id",
    id: `${sf}:${id}${deferred ? "|deferred" : ""}`,
    mode,
    targetLang,
    translateMode: aiCacheMode(translateMode, ai),
  });
  const rotationCacheKey = lyricsRotationCacheKey({
    kind: "id",
    id: `${sf}:${id}`,
    mode,
    targetLang,
    translateMode,
  });
  const preference = activeLyricsPreference({ id }, sourceId);
  let rotationSelectionLogged = false;
  const putCurrentLyrics = (value) => {
    if (!isCurrent()) return;
    if (preference && !rotationSelectionLogged) {
      rotationSelectionLogged = true;
      diagEvent("lyrics", "rotation_selected", {
        id: isCatalogSong(id) ? id : "library",
        original: value?.lyricSource,
        translation: value?.translationSource,
      });
    }
    const cacheValue = cacheValueForLyrics(value, preference);
    putCachedLyrics(cacheKey, cacheValue);
    if (preference) putCachedLyrics(rotationCacheKey, cacheValue);
  };
  const cached = preference ? null : (getCachedLyrics(rotationCacheKey) || getCachedLyrics(cacheKey));
  if (cached?.lines?.length) {
    if (deferred && cached.needsAI) expirePrefetch(id);
    const lines = finalizeLines(cached.lines, {
      chineseVariant,
      targetLang,
      lyricSource: cached.lyricSource,
      translationSource: cached.translationSource,
    });
    recordLyricsTrace(trace, cached);
    return lines.length ? { lines } : {};
  }

  // Three-layer Lyrimuse instrumental short-circuit (0 network requests when cached metadata
  // already reports Apple audioLocale === "zxx" (hasLyrics !== true) or explicit instrumental title).
  const cachedMeta = getCachedTrackMeta(id);
  const cachedInst = isInstrumentalTrack(cachedMeta, { allowAppleOfficialLyrics: true });
  if (cachedInst.instrumental) return statusLine("Instrumental");

  const client = personalClient();
  const { language, params } = lyricsParams(targetLang);

  let appleParsed = null;
  let resolvedAppleId = isCatalogSong(id) ? id : "";
  let appleTransientError = null;

  if (isCatalogSong(id)) {
    try {
      const found = await fetchAppleForSongId(client, id, params, language);
      if (found) {
        appleParsed = found.parsed;
        resolvedAppleId = found.resolvedId;
      }
    } catch (err) {
      if (mode === "smart" && isTransientAppleError(err)) {
        appleTransientError = err;
      } else if (isTransientAppleError(err)) {
        throw temporaryLyricsError();
      } else {
        throw err;
      }
    }
  }

  // If title claimed instrumental and Apple reported hasLyrics === true, only official Apple lyrics count;
  // when Apple returns none, skip all community providers & machine translation.
  if (cachedInst.titleInstrumental && !appleParsed) return statusLine("Instrumental");

  const sourceLangHint = cachedMeta?.audioLocale || "";
  const appleHasTr = Boolean(
    targetLang &&
    appleParsed?.tr &&
    classifyTranslationCoverage(appleParsed.lrc, appleParsed.tr, appleParsed.trLang, targetLang, {
      sourceLang: sourceLangHint,
    }).tier !== "none",
  );
  const cleanAppleLines = appleParsed?.lines?.length
    ? (appleHasTr ? appleParsed.lines : stripLineTranslations(appleParsed.lines))
    : [];

  if (mode === "apple-only") {
    const raw = cleanAppleLines;
    const lyricSource = raw.length ? "apple" : "";
    const translationSource = raw.length && appleHasTr ? "apple" : "";
    recordLyricsTrace(trace, { lyricSource, translationSource });
    if (raw.length) putCurrentLyrics({ lines: raw, lyricSource, translationSource });
    const lines = finalizeLines(raw, { chineseVariant, targetLang, lyricSource, translationSource });
    if (lines.length) return { lines };
    const meta = cachedMeta ?? await resolveTrackMeta(resolvedAppleId, client);
    client.check();
    return statusLine(isInstrumentalTrack(meta).instrumental ? "Instrumental" : "No lyrics available");
  }
  if (mode === "smart" && appleParsed && appleSatisfiesRequest(appleParsed, targetLang, sourceLangHint)) {
    const lyricSource = "apple";
    const translationSource = appleHasTr ? "apple" : "";
    recordLyricsTrace(trace, { lyricSource, translationSource });
    putCurrentLyrics({ lines: cleanAppleLines, lyricSource, translationSource });
    const lines = finalizeLines(cleanAppleLines, { chineseVariant, targetLang, lyricSource, translationSource });
    return lines.length ? { lines } : {};
  }

  let meta;
  try {
    meta = await resolveTrackMeta(resolvedAppleId || id, client);
  } catch (err) {
    if (!isTransientAppleError(err)) throw err;
    if (appleTransientError) meta = cachedMeta;
    else throw temporaryLyricsError();
  }
  if (appleTransientError && !meta) throw appleTransientError;
  // Cold-start instrumental guard: if Apple returned no lyrics and freshly fetched track metadata
  // reports audioLocale === "zxx" (hasLyrics !== true) or an instrumental title, skip all 9 sources & MT.
  if (!appleParsed && meta && isInstrumentalTrack(meta).instrumental) {
    return statusLine("Instrumental");
  }
  if (!meta) {
    const raw = cleanAppleLines;
    const lyricSource = raw.length ? "apple" : "";
    const translationSource = raw.length && appleHasTr ? "apple" : "";
    recordLyricsTrace(trace, { lyricSource, translationSource });
    if (raw.length) putCurrentLyrics({ lines: raw, lyricSource, translationSource });
    const lines = finalizeLines(raw, { chineseVariant, targetLang, lyricSource, translationSource });
    if (lines.length) return { lines };
    throw temporaryLyricsError();
  }

  const result = await resolveMultiSourceLines({
    ai,
    meta,
    appleParsed,
    appleId: resolvedAppleId,
    identityFromLocalClient: true,
    mode,
    targetLang,
    translateMode,
    preference,
    check: () => client.check(),
  });
  if (ai && !ai.current()) throw new Error("Lyrics settings changed");
  recordLyricsTrace(trace, result);
  if (appleTransientError) {
    // The fallback is useful for this request, while the prior host result may
    // have been a temporary failure. Remove that stale entry and avoid putting
    // the degraded result in the plugin's persistent lyric cache.
    try { host.cache?.invalidate?.("lyrics/" + id); } catch { /* best effort */ }
    result.cacheable = false;
  }
  if (result.lines.length && (result.cacheable !== false || preference)) putCurrentLyrics(result);
  const lines = finalizeLines(result.lines, {
    chineseVariant,
    targetLang,
    lyricSource: result.lyricSource,
    translationSource: result.translationSource,
  });
  if (deferred && result.needsAI) expirePrefetch(id);
  if (!lines.length) {
    if (appleTransientError) throw appleTransientError;
    // A complete miss is permanent only when Apple explicitly says the track
    // has no lyrics. Provider failures without that flag must stay retryable.
    if (result.completeMiss && meta?.hasLyrics === false) return statusLine("No lyrics available");
    throw temporaryLyricsError();
  }
  return lines.length ? { lines } : {};
}

export async function lyrics({ id } = {}) {
  const key = String(id ?? "").trim();
  if (!key || !hasSession()) return {};
  await syncPlaybackBeforeLyricsRequest();
  noteActive();
  let ai = selectAI(resolveLyricsMode(), resolveAutoTranslateMode(), resolveTargetTranslationLang());
  let deferred = false;
  if (ai && readSetting("disableAiLyricsPrefetch") === "true") {
    const allowed = () => isCurrentSong(key);
    if (await allowed()) ai = {...ai, allowed, songId:key};
    else { ai = null; deferred = true; }
  }
  const inflightKey = `id|${deferred}|${key}|${resolveLyricsMode()}|${resolveTargetTranslationLang()}|${aiCacheMode(resolveAutoTranslateMode(),ai)}|${resolveChineseVariant()}|${readSetting("lyricsSourceTag")}`;
  if (inflightLyrics.has(inflightKey)) return inflightLyrics.get(inflightKey);
  const startedAt = Date.now();
  const trace = {};
  const job = runLyricsForId(key, ai, deferred, () => inflightLyrics.get(inflightKey) === job, trace)
    .then((res) => {
      diagEvent("lyrics", "id_done", {
        id: isCatalogSong(key) ? key : "library",
        mode: resolveLyricsMode(),
        ...lyricsDiagFields(trace, res),
        lines: res?.lines?.length ?? 0,
        ms: Date.now() - startedAt,
      });
      return res;
    })
    .catch(async (err) => {
      diagEvent("lyrics", "id_fail", {
        id: isCatalogSong(key) ? key : "library",
        code: err?.code || "error",
        status: err?.status || 0,
        ms: Date.now() - startedAt,
      });
      const status = lyricsErrorStatus(err);
      if (status === "Lyrics temporarily unavailable") {
        if (!deferred && await isCurrentSong(key)
            && inflightLyrics.get(inflightKey) === job
            && Date.now() - temporaryLyricsToastAt >= TEMPORARY_LYRICS_TOAST_THROTTLE_MS) {
          temporaryLyricsToastAt = Date.now();
          try { host.ui?.toast?.(t(status)); } catch { /* best effort */ }
        }
        return Promise.reject(err);
      }
      return status ? statusLine(status) : Promise.reject(err);
    })
    .finally(() => {
      if (inflightLyrics.get(inflightKey) === job) inflightLyrics.delete(inflightKey);
    });
  inflightLyrics.set(inflightKey, job);
  return job;
}

// Strict Apple catalog candidate matching for lookupLyrics (preserved from 0.1.0-0.1.8).
const versionQualifiers = [
  ["live", /\b(?:live|concert|unplugged)\b|现场|現場|演唱会|演唱會/iu],
  ["instrumental", /\b(?:instrumental|karaoke|off\s*vocal|minus\s*one)\b|伴奏|纯音乐|純音樂|消音/iu],
  ["cover", /\b(?:cover|tribute)\b|翻唱/iu],
  ["acoustic", /\bacoustic\b|不插电|不插電/iu],
  ["remix", /\b(?:remix|club\s*mix|dj\s*mix|mashup)\b|混音/iu],
  ["tempo", /\b(?:sped\s*up|slowed|nightcore|8d)\b/iu],
];

function qualifiersOf(...texts) {
  const joined = texts.filter(Boolean).join(" ");
  const flags = new Set();
  for (const [name, pattern] of versionQualifiers) {
    if (pattern.test(joined)) flags.add(name);
  }
  return flags;
}

function normalizeText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u2018\u2019'`"]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function baseTitle(value) {
  const stripped = String(value ?? "")
    .normalize("NFKC")
    .replace(/\s*[\(\[（【][^)\]）】]*(?:feat\.?|ft\.?|remaster(?:ed)?|deluxe|bonus|version|edit|single|album|mono|stereo)[^)\]）】]*[\)\]）】]/giu, "")
    .replace(/\s*-\s*(?:remaster(?:ed)?|single|radio edit|album version).*$/iu, "");
  return normalizeText(stripped);
}

function artistTokens(list) {
  return [...new Set(
    list
      .flatMap((name) => String(name ?? "").split(/\s*(?:,|&|\/|、|feat\.?|ft\.?|×|x\s+)\s*/iu))
      .map(normalizeText)
      .filter(Boolean),
  )];
}

function scoreAppleCatalogCandidate(query, song) {
  const a = song?.attributes;
  if (song?.type !== "songs" || !isCatalogSong(song.id) || !a?.name) return -1;

  const queryFlags = qualifiersOf(query.title, query.album);
  const candFlags = qualifiersOf(a.name, a.albumName);
  for (const flag of candFlags) {
    if (!queryFlags.has(flag)) return -1;
  }
  for (const flag of queryFlags) {
    if (!candFlags.has(flag)) return -1;
  }

  const qTitle = normalizeText(query.title);
  const cTitle = normalizeText(a.name);
  const qBase = baseTitle(query.title);
  const cBase = baseTitle(a.name);
  let score = 0;
  if (qTitle && qTitle === cTitle) score += 50;
  else if (qBase && qBase === cBase) score += 40;
  else return -1;

  const qArtists = artistTokens(query.artists);
  const cArtists = artistTokens([a.artistName]);
  if (qArtists.length) {
    const exact = qArtists.filter((qa) => cArtists.some((ca) => ca === qa || ca.includes(qa) || qa.includes(ca)));
    if (!exact.length) return -1;
    score += exact.length === qArtists.length ? 35 : 22;
  }

  const qDuration = Number(query.duration) || 0;
  const cDuration = Number(a.durationInMillis) || 0;
  if (qDuration > 0 && cDuration > 0) {
    const diff = Math.abs(cDuration - qDuration);
    if (diff > 10_000) return -1;
    if (diff <= 1500) score += 20;
    else if (diff <= 4000) score += 10;
  } else if (!qArtists.length) {
    return -1;
  }

  const qAlbum = normalizeText(query.album);
  const cAlbum = normalizeText(a.albumName);
  if (qAlbum && cAlbum) {
    if (qAlbum === cAlbum || baseTitle(query.album) === baseTitle(a.albumName)) score += 15;
    else if (cAlbum.includes(qAlbum) || qAlbum.includes(cAlbum)) score += 8;
  } else if (!qArtists.length) {
    return -1;
  }

  if (a.hasLyrics === true) score += 5;
  return score;
}

async function lookupAppleOfficial(query, targetLang = null) {
  if (!hasSession()) return { parsed: null, songId: "", songMeta: null };
  const client = personalClient();
  const storefront = client.storefront || catalogStorefront();
  const term = [query.title, query.artists[0] ?? ""].filter(Boolean).join(" ").trim();
  const searchParams = new URLSearchParams({ term, types: "songs", limit: "10" });
  const response = await publicCatalog(`/v1/catalog/${storefront}/search?${searchParams}`).catch(() => null);
  client.check();
  const candidates = (response?.results?.songs?.data ?? [])
    .map((song) => ({ song, score: scoreAppleCatalogCandidate(query, song) }))
    .filter((entry) => entry.score >= 75)
    .sort((a, b) => b.score - a.score);
  if (!candidates.length) return { parsed: null, songId: "", songMeta: null };
  if (candidates.length > 1) {
    const [first, second] = candidates;
    const d1 = first.song.attributes?.durationInMillis ?? 0;
    const d2 = second.song.attributes?.durationInMillis ?? 0;
    if (first.score - second.score <= 3 && d1 && d2 && Math.abs(d1 - d2) > 5000) {
      return { parsed: null, songId: "", songMeta: null };
    }
  }
  const song = candidates[0].song;
  const songId = song.id;
  const songMeta = extractSongResourceMeta(song);
  if (song.attributes?.hasLyrics === false) {
    return { parsed: null, songId, songMeta };
  }
  const { language, params } = lyricsParams(targetLang);
  const parsed = await readAppleLyrics(client, songId, params, language).catch(() => null);
  return { parsed, songId, songMeta };
}

async function runLookupLyrics(query, {
  mode,
  targetLang,
  translateMode,
  chineseVariant,
  putCurrentLyrics,
  ai,
  preference = null,
  trace = null,
}) {
  // Explicit instrumental title/album short-circuit (0 network requests).
  if (isInstrumentalTrack(query).instrumental) return null;

  let appleParsed = null;
  let appleId = "";
  let songMeta = null;
  let check;
  if (hasSession()) {
    const client = personalClient();
    check = () => client.check();
    ({ parsed: appleParsed, songId: appleId, songMeta } = await lookupAppleOfficial(query, targetLang));
  }

  // If Apple catalog identified this recording as audioLocale === "zxx" (no vocals, hasLyrics !== true),
  // skip all third-party lyrics providers & machine translation.
  if (!appleParsed && songMeta && isInstrumentalTrack(songMeta).instrumental) {
    return null;
  }

  const sourceLangHint = songMeta?.audioLocale || "";
  const appleHasTr = Boolean(
    targetLang &&
    appleParsed?.tr &&
    classifyTranslationCoverage(appleParsed.lrc, appleParsed.tr, appleParsed.trLang, targetLang, {
      sourceLang: sourceLangHint,
    }).tier !== "none",
  );
  const cleanAppleLines = appleParsed?.lines?.length
    ? (appleHasTr ? appleParsed.lines : stripLineTranslations(appleParsed.lines))
    : [];

  if (mode === "apple-only") {
    const raw = cleanAppleLines;
    const lyricSource = raw.length ? "apple" : "";
    const translationSource = raw.length && appleHasTr ? "apple" : "";
    recordLyricsTrace(trace, { lyricSource, translationSource });
    if (raw.length) putCurrentLyrics({ lines: raw, lyricSource, translationSource });
    const lines = finalizeLines(raw, { chineseVariant, targetLang, lyricSource, translationSource });
    return lines.length ? { lines } : null;
  }
  if (mode === "smart" && appleParsed && appleSatisfiesRequest(appleParsed, targetLang, sourceLangHint)) {
    const lyricSource = "apple";
    const translationSource = appleHasTr ? "apple" : "";
    recordLyricsTrace(trace, { lyricSource, translationSource });
    putCurrentLyrics({ lines: cleanAppleLines, lyricSource, translationSource });
    const lines = finalizeLines(cleanAppleLines, { chineseVariant, targetLang, lyricSource, translationSource });
    return lines.length ? { lines } : null;
  }

  if (!query.artists.length && !query.album && !query.duration) {
    const raw = cleanAppleLines;
    const lyricSource = raw.length ? "apple" : "";
    const translationSource = raw.length && appleHasTr ? "apple" : "";
    recordLyricsTrace(trace, { lyricSource, translationSource });
    if (raw.length) putCurrentLyrics({ lines: raw, lyricSource, translationSource });
    const lines = finalizeLines(raw, { chineseVariant, targetLang, lyricSource, translationSource });
    return lines.length ? { lines } : null;
  }

  const enrichedQuery = songMeta
    ? {
        ...query,
        isrc: songMeta.isrc || "",
        audioLocale: songMeta.audioLocale || "",
        catalogId: appleId || songMeta.catalogId || "",
      }
    : query;

  const result = await resolveMultiSourceLines({
    ai,
    meta: enrichedQuery,
    appleParsed,
    appleId,
    identityFromLocalClient: Boolean(appleParsed && appleId),
    mode,
    targetLang,
    translateMode,
    preference,
    check,
  });
  if (ai && !ai.current()) throw new Error("Lyrics settings changed");
  recordLyricsTrace(trace, result);
  if (result.lines.length && result.cacheable !== false) putCurrentLyrics(result);
  const lines = finalizeLines(result.lines, {
    chineseVariant,
    targetLang,
    lyricSource: result.lyricSource,
    translationSource: result.translationSource,
  });
  return lines.length ? { lines } : null;
}

export async function lookupLyrics({ title = "", artists = [], album = "", duration = 0 } = {}) {
  const cleanTitle = String(title ?? "").trim();
  const cleanArtists = Array.isArray(artists) ? artists.map((a) => String(a ?? "").trim()).filter(Boolean) : [];
  const cleanAlbum = String(album ?? "").trim();
  if (!cleanTitle) return null;

  const mode = resolveLyricsMode();
  const targetLang = resolveTargetTranslationLang();
  const translateMode = resolveAutoTranslateMode();
  const ai = selectAI(mode, translateMode, targetLang);
  const chineseVariant = resolveChineseVariant();

  if (mode === "apple-only" && !hasSession()) return null;
  await syncPlaybackBeforeLyricsRequest();
  noteActive();

  const query = {
    title: cleanTitle,
    artists: cleanArtists,
    album: cleanAlbum,
    duration: Number(duration) || 0,
  };
  const diagnosticKey = diagnosticMetaKey(query);

  const cacheKey = lyricsCacheKey({
    kind: "meta",
    title: cleanTitle,
    artists: cleanArtists,
    album: cleanAlbum,
    duration: query.duration,
    mode,
    targetLang,
    translateMode: aiCacheMode(translateMode, ai),
  });
  const rotationCacheKey = lyricsRotationCacheKey({
    kind: "meta",
    title: cleanTitle,
    artists: cleanArtists,
    album: cleanAlbum,
    duration: query.duration,
    mode,
    targetLang,
    translateMode,
  });
  const preference = activeLyricsPreference({
    title: cleanTitle,
    artists: cleanArtists,
    album: cleanAlbum,
    duration: query.duration,
  }, sourceId);
  let rotationSelectionLogged = false;
  const cached = preference ? null : (getCachedLyrics(rotationCacheKey) || getCachedLyrics(cacheKey));
  if (cached?.lines?.length) {
    const lines = finalizeLines(cached.lines, {
      chineseVariant,
      targetLang,
      lyricSource: cached.lyricSource,
      translationSource: cached.translationSource,
    });
    return lines.length ? { lines } : null;
  }

  const inflightKey = `${cacheKey}|${chineseVariant}|${readSetting("lyricsSourceTag")}`;
  if (inflightLyrics.has(inflightKey)) return inflightLyrics.get(inflightKey);
  const startedAt = Date.now();
  const putCurrentLyrics = value => {
    if (inflightLyrics.get(inflightKey) !== job) return;
    if (preference && !rotationSelectionLogged) {
      rotationSelectionLogged = true;
      diagEvent("lyrics", "rotation_selected", {
        kind: "meta",
        key: diagnosticKey,
        original: value?.lyricSource,
        translation: value?.translationSource,
      });
    }
    const cacheValue = cacheValueForLyrics(value, preference);
    putCachedLyrics(cacheKey, cacheValue);
    if (preference) putCachedLyrics(rotationCacheKey, cacheValue);
  };
  const trace = {};
  const job = runLookupLyrics(query, {
    mode,
    targetLang,
    translateMode,
    chineseVariant,
    putCurrentLyrics,
    ai,
    preference,
    trace,
  })
    .then((res) => {
      diagEvent("lyrics", "lookup_done", {
        mode,
        key: diagnosticKey,
        ...lyricsDiagFields(trace, res),
        lines: res?.lines?.length ?? 0,
        ms: Date.now() - startedAt,
      });
      return res;
    })
    .catch((err) => {
      diagEvent("lyrics", "lookup_fail", {
        mode,
        key: diagnosticKey,
        code: err?.code || "error",
        status: err?.status || 0,
        ms: Date.now() - startedAt,
      });
      throw err;
    })
    .finally(() => {
      if (inflightLyrics.get(inflightKey) === job) inflightLyrics.delete(inflightKey);
    });
  inflightLyrics.set(inflightKey, job);
  return job;
}

export function refreshLyrics(track = {}) {
  const id = String(track?.id ?? "").trim();
  const provenance = peekLyricsProvenance({
    id,
    title: track?.name ?? "",
    artists: Array.isArray(track?.artists) ? track.artists : [],
  });
  const preference = rememberRefreshPreference(track, provenance, sourceId);
  diagEvent("lyrics", "refresh_preference", {
    id: isCatalogSong(id) ? id : "library",
    key: diagnosticMetaKey({
      title: track?.name,
      artists: track?.artists,
      album: track?.album,
      duration: track?.duration,
    }),
    recorded: preference ? "yes" : "no",
    original: preference?.originalSources?.join("+"),
    translation: preference?.translationSources?.join("+"),
  });
  const removed = evictLyricsForTrack({
    id,
    title: track?.name ?? "",
    artists: Array.isArray(track?.artists) ? track.artists : [],
  }, inflightLyrics);
  if (id) {
    try {
      host.cache?.invalidate?.("lyrics/" + id);
    } catch {
      // Ignore host cache invalidation errors.
    }
  }
  return removed;
}
