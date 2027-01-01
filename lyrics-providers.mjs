// Multi-source lyrics providers and opt-in online machine translation fallback.
// Ported from Yudaotor/lyrimuse (GPL-3.0):
// - amllttml.go, netease.go, neteasefallback.go, qq.go, qqfallback.go,
//   kugou.go, kugoufallback.go, soda.go, sodasuggest.go, kuwo.go, migu.go,
//   migumrc.go, deezer.go, lrclib.go, sourcefallback.go, translate_google.go, translate.go.

import { isTranslatePlatformBundled } from "./lossless-bundle.mjs";
import { toSimplified } from "./lyrics-han.mjs";
import { lyricsFetch, resetNetGuardForTest } from "./net-guard.mjs";
import {
  base64ToBytes,
  bytesToUtf8,
  decryptKRC,
  decryptMiguMRC,
  decryptQRC,
  utf8ToBase64,
} from "./lyrics-crypto.mjs";
import {
  adoptBakedTranslation,
  adoptKuwoBakedTranslation,
  attachTranslationLRC,
  baseLang,
  cleanQQAuxiliaryLRC,
  containsHan,
  decodeLyricEntities,
  formatLRCTime,
  inferLyricsSourceLang,
  isCreditOnlyLRC,
  isInstrumentalPlaceholderLyric,
  isLeadingTitleHeaderLine,
  isNonTranslatableLyricLine,
  isRelaxedCreditLine,
  isTimedLRC,
  isTraditionalChineseTag,
  lineNeedsTranslation,
  lineTranslated,
  linesToLRC,
  linesTranslationsToLRC,
  lyricSpeakerLabels,
  lyricSplitLabel,
  neteaseV1LyricLines,
  normalizeLyricText,
  parseKRCContent,
  parseLRC,
  parseMiguMRCContent,
  parseQRCContent,
  parseTTMLDetailed,
  parseYRC,
  stripMiguMetaLines,
  stripNeteaseEscapedApostrophes,
  targetScripts,
  translationScript,
  yrcMergeWhitespaceTokens,
} from "./lyrics-format.mjs";
import {
  albumMatchScore,
  borrowedTranslation,
  localIsInstrumentalVersion,
  lyricsBodySimilarity,
  lyricSourceArtistMatches,
  lyricTitleAccepted,
  normLoose,
  sourceDurationFits,
  stripDashVersionTail,
  stripParens,
  titleSearchContradicts,
  versionTagsRejected,
} from "./lyrics-match.mjs";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const EDGE_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0";
const LRCLIB_UA = "AppleMusicYPMPlugin/0.1.10 (https://github.com/qier222/YesPlayMusic)";

const PROVIDER_TIMEOUT_MS = 2200;
const AMLL_TIMEOUT_MS = 2000;
const AMLL_404_GRACE_MS = 300;
const DEEZER_TIMEOUT_MS = 1800;
const DEEZER_BREAKER_THRESHOLD = 2;
const DEEZER_BREAKER_COOLDOWN_MS = 30 * 60 * 1000;
const DEEZER_JWT_FALLBACK_TTL_MS = 5 * 60 * 1000;
const DEEZER_JWT_RENEW_MARGIN_MS = 45 * 1000;
const DEEZER_JWT_FAIL_COOLDOWN_MS = 60 * 1000;

export const TRANSLATE_TOTAL_BUDGET_MS = 5500;
const ON_DEVICE_TRANSLATE_TIMEOUT_MS = 4000;
const ON_DEVICE_SKIP_COOLDOWN_MS = 30 * 60 * 1000;
const ON_DEVICE_TIMEOUT_COOLDOWN_MS = 2 * 60 * 1000;
const EDGE_TRANSLATE_TIMEOUT_MS = 2000;
const EDGE_TRANSLATE_CONCURRENCY = 3;
const GOOGLE_TRANSLATE_TIMEOUT_MS = 2500;
const MYMEMORY_TRANSLATE_TIMEOUT_MS = 2500;
const MYMEMORY_TRANSLATE_CONCURRENCY = 2;
const ONLINE_COOLDOWN_SHORT_MS = 2 * 60 * 1000;
const ONLINE_COOLDOWN_LONG_MS = 15 * 60 * 1000;
const MAX_CONCURRENT_PROVIDER_JOBS = 2;

// Primary AMLL mirrors raced in wave 1 (fastly + cdn, 2 slots instead of 4 so domestic-blocked
// raw.githubusercontent.com never stalls the host's 8-slot fetch pool).
const AMLL_PRIMARY_BASES = [
  "https://fastly.jsdelivr.net/gh/amll-dev/amll-ttml-db@main",
  "https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main",
];
const AMLL_FALLBACK_BASES = [
  "https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main",
];
const AMLL_API_BASE = "https://api.amll.dev";
const AMLL_API_PARAMS = {
  "am-lyrics": "appleMusicId",
  "ncm-lyrics": "ncmMusicId",
  "qq-lyrics": "qqMusicId",
};

const NETEASE_HOSTS = [
  "music.163.com",
  "interface.music.163.com",
  "interface3.music.163.com",
];
const NETEASE_SEARCH_PATHS = ["/api/search/get", "/api/search/get/web"];

const QQ_WEB_HOSTS = ["c.y.qq.com", "shc.y.qq.com"];
const QQ_CLIENT_SEARCH_HOSTS = ["shc.y.qq.com", "c.y.qq.com"];
const QQ_MUSICU_HOSTS = ["u.y.qq.com", "u6.y.qq.com"];
const QQ_COMM_BASE = {
  ct: 11,
  cv: "1003006",
  v: "1003006",
  os_ver: "15",
  phonetype: "24122RKC7C",
  rom: "Redmi/miro/miro:15/AE3A.240806.005/OS2.0.105.0.VOMCNXM:user/release-keys",
  tmeAppID: "qqmusiclight",
  nettype: "NETWORK_WIFI",
  udid: "0",
};
const QQ_SESSION_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const QQ_SESSION_RETRY_MS = 2 * 60 * 1000;

const KUGOU_LYRIC_HOSTS = ["krcs.kugou.com", "lyrics.kugou.com"];
const KUGOU_DOWNLOAD_HOSTS = ["lyrics.kugou.com", "krcs.kugou.com"];

const SODA_SUG_HOSTS = ["api.qishui.com", "beta-luna.douyin.com"];
const SODA_SEO_HOSTS = ["beta-luna.douyin.com", "api.qishui.com"];
const SODA_AID = "386088";

const KUWO_SEARCH_ENDPOINTS = [
  "https://search.kuwo.cn/r.s",
  "https://kuwo.cn/search/searchMusicBykeyWord",
  "https://www.kuwo.cn/search/searchMusicBykeyWord",
];
const KUWO_LYRIC_BASES = ["https://kuwo.cn", "https://www.kuwo.cn"];

const MIGU_SEARCH_HOSTS = [
  "pd.musicapp.migu.cn",
  "app.c.nf.migu.cn",
  "c.musicapp.migu.cn",
];
const MIGU_FILE_HOST = "d.musicapp.migu.cn";
const MIGU_MP3_TIERS = [
  { format: "020007", kbps: 128 },
  { format: "020010", kbps: 320 },
  { format: "000019", kbps: 64 },
];

const DEEZER_AUTH_URL = "https://auth.deezer.com/login/anonymous?jo=p&rto=c&i=c";
const DEEZER_TRACK_API = "https://api.deezer.com/track";
const DEEZER_PIPE_URL = "https://pipe.deezer.com/api";

const EDGE_TRANSLATE_ENDPOINT = "https://edge.microsoft.com/translate/translatetext";
const EDGE_TRANSLATE_MAX_LINES = 25;
const EDGE_TRANSLATE_MAX_CHARS = 4000;
const EDGE_TRANSLATE_MAX_CHUNKS = 8;

const GOOGLE_TRANSLATE_ENDPOINT = "https://translate.googleapis.com/translate_a/single";
const GOOGLE_TRANSLATE_MAX_CHUNK_BYTES = 6000;
const GOOGLE_TRANSLATE_MAX_CHUNKS = 4;

const MYMEMORY_ENDPOINT = "https://api.mymemory.translated.net/get";
const MYMEMORY_MAX_CHUNK_CHARS = 460;
const MYMEMORY_MAX_CHUNKS = 6;
const MYMEMORY_SAME_LANG_SENTINEL = "PLEASE SELECT TWO DISTINCT LANGUAGES";
const MYMEMORY_QUOTA_SENTINEL = "MYMEMORY WARNING";
const MYMEMORY_QUOTA_PAUSE_MS = 6 * 60 * 60 * 1000;

// In-memory rate-limit, session & cooldown state (cleared by resetProviderState for tests).
const neteaseBucketUntil = new Map();
const onDeviceSkipUntil = new Map();
let onDeviceDisabledUntil = 0;
let onDeviceTimeoutStreak = 0;
let onDeviceTimeoutCoolUntil = 0;
let onDeviceBusy = false;
const onDeviceWaiters = [];

let qqSession = null;
let qqSessionAt = 0;
let qqSessionFailedAt = 0;

let deezerJwt = "";
let deezerJwtExpiresAt = 0;
let deezerJwtFailedAt = 0;
let deezerJwtInflight = null;
let deezerConsecutiveFails = 0;
let deezerCoolUntil = 0;

let edgeFailStreak = 0;
let edgeTranslateCoolUntil = 0;
let googleFailStreak = 0;
let googleTranslateCoolUntil = 0;
let myMemoryPausedUntil = 0;

let activeJobs = 0;
const jobWaiters = [];

export async function withProviderSlot(fn) {
  if (activeJobs >= MAX_CONCURRENT_PROVIDER_JOBS) {
    await new Promise((resolve) => jobWaiters.push(resolve));
  }
  activeJobs++;
  try {
    return await fn();
  } finally {
    activeJobs--;
    // LIFO wake: newest user-selected track always jumps ahead of stale background prefetches!
    const next = jobWaiters.pop();
    if (next) next();
  }
}

export function resetProviderState() {
  neteaseBucketUntil.clear();
  onDeviceSkipUntil.clear();
  onDeviceDisabledUntil = 0;
  onDeviceTimeoutStreak = 0;
  onDeviceTimeoutCoolUntil = 0;
  qqSession = null;
  qqSessionAt = 0;
  qqSessionFailedAt = 0;
  deezerJwt = "";
  deezerJwtExpiresAt = 0;
  deezerJwtFailedAt = 0;
  deezerJwtInflight = null;
  deezerConsecutiveFails = 0;
  deezerCoolUntil = 0;
  edgeFailStreak = 0;
  edgeTranslateCoolUntil = 0;
  googleFailStreak = 0;
  googleTranslateCoolUntil = 0;
  myMemoryPausedUntil = 0;
  resetNetGuardForTest();
}

function primaryArtist(query) {
  if (Array.isArray(query.artists) && query.artists.length) {
    return String(query.artists[0] ?? "").trim();
  }
  return String(query.artist ?? "").trim();
}

function joinedArtists(query) {
  if (Array.isArray(query.artists) && query.artists.length) {
    return query.artists.map((a) => String(a ?? "").trim()).filter(Boolean).join(" ");
  }
  return String(query.artist ?? "").trim();
}

function durationSecsOf(query) {
  if (Number.isFinite(query.durationSecs) && query.durationSecs > 0) return query.durationSecs;
  if (Number.isFinite(query.duration) && query.duration > 0) return query.duration / 1000;
  return 0;
}

function uniqueNonEmpty(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item ?? "").replace(/\s+/g, " ").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function kugouEscape(value) {
  return encodeURIComponent(String(value ?? "").trim());
}

// ============================================================================
// 1. AMLL (Staged mirror racing: fastly+cdn first, api/raw fallback on transport failure)
// ============================================================================

async function amllFetchFromBase(base, dir, id, signal = null) {
  if (signal?.aborted) return { kind: "mirror", answered: false, found: false, ttml: "" };
  const url = `${base}/${dir}/${encodeURIComponent(id)}.ttml`;
  const resp = await lyricsFetch(url, {
    headers: { "User-Agent": BROWSER_UA },
    redirect: "follow",
    timeoutMs: AMLL_TIMEOUT_MS,
    signal,
  });
  if (resp.status === 404) return { kind: "mirror", answered: true, found: false, ttml: "" };
  if (!resp.ok) throw new Error(`AMLL HTTP ${resp.status}`);
  const text = await resp.text();
  if (!text || !text.includes("<tt")) return { kind: "mirror", answered: true, found: false, ttml: "" };
  return { kind: "mirror", answered: true, found: true, ttml: text };
}

async function amllFetchFromAPI(dir, id, signal = null) {
  if (signal?.aborted) return { kind: "api", answered: false, found: false, ttml: "" };
  const param = AMLL_API_PARAMS[dir];
  if (!param) return { kind: "api", answered: false, found: false, ttml: "" };
  const qs = new URLSearchParams({ [param]: id });
  const resp = await lyricsFetch(`${AMLL_API_BASE}/v1/lyrics/get?${qs}`, {
    headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
    redirect: "follow",
    timeoutMs: AMLL_TIMEOUT_MS,
    signal,
  });
  if (resp.status === 404) return { kind: "api", answered: true, found: false, ttml: "" };
  if (!resp.ok) throw new Error(`AMLL API HTTP ${resp.status}`);
  const body = await resp.json().catch(() => null);
  const ttml = typeof body?.data?.lyrics === "string" ? body.data.lyrics : "";
  return { kind: "api", answered: true, found: Boolean(ttml && ttml.includes("<tt")), ttml };
}

function raceAmllWave(factories, outerSignal = null) {
  if (!factories.length || outerSignal?.aborted) {
    return Promise.resolve({ found: false, ttml: "", mirrorAnswered: false });
  }
  const waveAc = new AbortController();
  const onOuter = () => waveAc.abort(outerSignal?.reason);
  if (outerSignal && typeof outerSignal.addEventListener === "function") {
    outerSignal.addEventListener("abort", onOuter);
  }
  return new Promise((resolve) => {
    let remaining = factories.length;
    let settled = false;
    let missTimer = null;
    let mirrorAnswered = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (missTimer) clearTimeout(missTimer);
      waveAc.abort();
      if (outerSignal && typeof outerSignal.removeEventListener === "function") {
        outerSignal.removeEventListener("abort", onOuter);
      }
      resolve(result);
    };
    for (const fn of factories) {
      Promise.resolve()
        .then(() => fn(waveAc.signal))
        .then(
          (res) => {
            if (settled) return;
            if (res?.found && res.ttml) {
              finish({ found: true, ttml: res.ttml, mirrorAnswered: true });
              return;
            }
            if (res?.kind === "mirror" && res?.answered) mirrorAnswered = true;
            remaining--;
            if (remaining <= 0) {
              finish({ found: false, ttml: "", mirrorAnswered });
              return;
            }
            if (res?.kind === "mirror" && res?.answered && !missTimer) {
              missTimer = setTimeout(() => finish({ found: false, ttml: "", mirrorAnswered: true }), AMLL_404_GRACE_MS);
            }
          },
          () => {
            if (settled) return;
            remaining--;
            if (remaining <= 0) finish({ found: false, ttml: "", mirrorAnswered });
          },
        );
    }
  });
}

// Race AMLL in 2 waves: wave 1 races only fastly+cdn (2 slots; cancels loser immediately on hit);
// if a repo mirror explicitly answered 404, stop immediately. Only if wave 1 had no definitive
// mirror answer (transport errors/timeouts) do we fall back to api.amll.dev + raw.githubusercontent.com.
async function amllFetchRaw(dir, id, signal = null) {
  if (!dir || !id || signal?.aborted) return "";
  const wave1 = await raceAmllWave(
    AMLL_PRIMARY_BASES.map((base) => (sig) => amllFetchFromBase(base, dir, id, sig)),
    signal,
  );
  if (wave1.found) return wave1.ttml;
  if (wave1.mirrorAnswered || signal?.aborted) return "";
  const wave2 = await raceAmllWave(
    [
      ...AMLL_FALLBACK_BASES.map((base) => (sig) => amllFetchFromBase(base, dir, id, sig)),
      (sig) => amllFetchFromAPI(dir, id, sig),
    ],
    signal,
  );
  return wave2.found ? wave2.ttml : "";
}

export async function fetchAMLLCandidate(
  query,
  { appleId = "", neteaseId = "", qqId = "", targetLang = "zh", signal = null } = {},
) {
  const tries = [
    { dir: "am-lyrics", id: String(appleId ?? "").trim(), searched: false },
    { dir: "ncm-lyrics", id: String(neteaseId ?? "").trim(), searched: true },
    { dir: "qq-lyrics", id: String(qqId ?? "").trim(), searched: true },
  ].filter((t) => t.id);

  for (const item of tries) {
    if (signal?.aborted) return null;
    const ttml = await amllFetchRaw(item.dir, item.id, signal);
    if (!ttml) continue;
    const parsed = parseTTMLDetailed(ttml, targetLang || "zh", { amll: true });
    if (!parsed.lines.length || !isTimedLRC(parsed.lrc)) continue;
    if (item.searched && parsed.headTitles.length) {
      const mismatched = parsed.headTitles.every((ht) =>
        versionTagsRejected(query.title, query.album, durationSecsOf(query), ht, parsed.headAlbums[0] ?? "", 0),
      );
      if (mismatched) continue;
    }
    return {
      source: "amll",
      title: parsed.headTitles[0] || query.title,
      artist: primaryArtist(query),
      album: parsed.headAlbums[0] || query.album,
      durationSecs: durationSecsOf(query),
      lyrics: parsed.lrc,
      tr: parsed.tr,
      trLang: parsed.trLang,
      hasWordTiming: parsed.hasWordTiming,
      lines: parsed.lines,
    };
  }
  return null;
}

// ============================================================================
// 2. NetEase Cloud Music (alias/transNames matching + type=1006 lyric search)
// ============================================================================

async function neteaseGetJSON(pathWithQuery, signal = null) {
  const bucket = pathWithQuery.split("?")[0];
  if ((neteaseBucketUntil.get(bucket) ?? 0) > Date.now()) {
    throw new Error(`netease bucket cooling: ${bucket}`);
  }
  const followup = bucket.startsWith("/api/song/lyric");
  let lastErr;
  for (const hostName of NETEASE_HOSTS) {
    if (signal?.aborted) break;
    const url = `https://${hostName}${pathWithQuery}`;
    try {
      const resp = await lyricsFetch(url, {
        headers: {
          "User-Agent": BROWSER_UA,
          Referer: "https://music.163.com/",
          Accept: "application/json",
        },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup,
      });
      if (!resp.ok) {
        lastErr = new Error(`netease HTTP ${resp.status}`);
        continue;
      }
      const data = await resp.json();
      const code = Number(data?.code ?? 0);
      if (code !== 0 && code !== 200) {
        neteaseBucketUntil.set(bucket, Date.now() + 90_000);
        throw new Error(`netease api code ${code}`);
      }
      return data;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      if (String(err?.message ?? "").startsWith("netease api code")) throw err;
    }
  }
  throw lastErr ?? new Error("netease unreachable");
}

async function neteaseSearchSongs(term, { searchType = 1, limit = 30, signal = null } = {}) {
  const qs = new URLSearchParams({ type: String(searchType), limit: String(limit), s: term });
  for (const path of NETEASE_SEARCH_PATHS) {
    if (signal?.aborted) return [];
    try {
      const data = await neteaseGetJSON(`${path}?${qs}`, signal);
      const songs = data?.result?.songs;
      if (Array.isArray(songs)) return songs;
    } catch {
      if (signal?.aborted) return [];
      // Try next endpoint bucket.
    }
  }
  return [];
}

function neteaseSongArtistNames(song) {
  const list = song?.artists ?? song?.ar ?? [];
  return Array.isArray(list) ? list.map((a) => String(a?.name ?? "").trim()).filter(Boolean) : [];
}

function neteaseSongDurationSecs(song) {
  const ms = Number(song?.duration ?? song?.dt ?? 0);
  return ms > 0 ? ms / 1000 : 0;
}

function neteaseSongAlbumName(song) {
  return String(song?.album?.name ?? song?.al?.name ?? "").trim();
}

function neteaseSongTitleForms(song) {
  const forms = [];
  if (song?.name) forms.push(String(song.name).trim());
  for (const field of [song?.alias, song?.alia, song?.transNames, song?.tns]) {
    if (Array.isArray(field)) {
      for (const x of field) {
        const s = String(x ?? "").trim();
        if (s) forms.push(s);
      }
    }
  }
  return forms;
}

function pickNeteaseSong(songs, query, { allowTitleBypass = false } = {}) {
  const localTitle = String(query.title ?? "");
  const localArtists = query.artists ?? (query.artist ? [query.artist] : []);
  const localAlbum = String(query.album ?? "");
  const durationSecs = durationSecsOf(query);

  const scored = [];
  for (const song of songs) {
    const id = song?.id;
    const name = String(song?.name ?? "").trim();
    if (!id || !name) continue;
    const titleForms = neteaseSongTitleForms(song);
    const titleMatched = titleForms.some((f) => lyricTitleAccepted(f, localTitle));
    if (!titleMatched && !allowTitleBypass) continue;
    const candArtists = neteaseSongArtistNames(song);
    if (!lyricSourceArtistMatches(candArtists, localArtists)) continue;
    const candAlbum = neteaseSongAlbumName(song);
    const candDur = neteaseSongDurationSecs(song);
    if (versionTagsRejected(localTitle, localAlbum, durationSecs, name, candAlbum, candDur)) continue;
    if (!sourceDurationFits(durationSecs, candDur)) continue;
    // When bypassing title (lyric snippet search), require tighter duration fit if both known.
    if (!titleMatched && durationSecs > 0 && candDur > 0 && Math.abs(candDur - durationSecs) > 8) continue;

    let score = 0;
    if (titleForms.some((f) => normLoose(f) === normLoose(localTitle))) score += 60;
    else if (titleMatched) score += 40;
    else score += 15;
    score += albumMatchScore(candAlbum, localAlbum);
    if (durationSecs > 0 && candDur > 0) {
      score += Math.round((1 - Math.abs(candDur - durationSecs) / Math.max(candDur, durationSecs)) * 45);
    }
    scored.push({ song, score, candArtists, candAlbum, candDur });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

async function fetchNeteaseLyricBundle(songId, signal = null) {
  for (const path of [
    `/api/song/lyric/v1?id=${songId}&lv=-1&tv=-1&rv=-1&yv=-1`,
    `/api/song/lyric?id=${songId}&lv=-1&kv=-1&tv=-1&rv=-1`,
  ]) {
    if (signal?.aborted) return null;
    try {
      const r = await neteaseGetJSON(path, signal);
      const rawLrc = path.includes("/v1?") ? neteaseV1LyricLines(r?.lrc?.lyric ?? "") : String(r?.lrc?.lyric ?? "");
      const rawTr = path.includes("/v1?") ? neteaseV1LyricLines(r?.tlyric?.lyric ?? "") : String(r?.tlyric?.lyric ?? "");
      const rawYrc = String(r?.yrc?.lyric ?? "");
      const rawYtlrc = path.includes("/v1?")
        ? neteaseV1LyricLines(r?.ytlrc?.lyric ?? "")
        : String(r?.ytlrc?.lyric ?? "");
      const lrc = decodeLyricEntities(normalizeLyricText(stripNeteaseEscapedApostrophes(rawLrc)));
      const tr = decodeLyricEntities(normalizeLyricText(stripNeteaseEscapedApostrophes(rawTr)));
      const yrc = rawYrc.includes("[")
        ? yrcMergeWhitespaceTokens(decodeLyricEntities(normalizeLyricText(stripNeteaseEscapedApostrophes(rawYrc))))
        : "";
      const ytlrc = decodeLyricEntities(normalizeLyricText(stripNeteaseEscapedApostrophes(rawYtlrc)));
      return {
        lrc,
        tr,
        yrc,
        ytlrc,
        pureMusic: Boolean(r?.pureMusic) || isInstrumentalPlaceholderLyric(lrc),
        uncollected: Boolean(r?.uncollected),
      };
    } catch {
      // Fall back to older endpoint.
    }
  }
  return null;
}

function countSungTranslationHits(lines, speakers) {
  let hits = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l?.translation) continue;
    if (isRelaxedCreditLine(l.text, speakers) || isLeadingTitleHeaderLine(l.text, i, l.start, lines, speakers)) {
      continue;
    }
    hits++;
  }
  return hits;
}

function fillMissingTranslationLRC(lines, trLrc, slackMs = 250) {
  if (!Array.isArray(lines) || !lines.length || !trLrc) return lines;
  const missingIndices = [];
  const missingLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.translation?.trim()) continue;
    missingIndices.push(i);
    missingLines.push(lines[i]);
  }
  if (!missingLines.length) return lines;

  const attached = attachTranslationLRC(missingLines, trLrc, slackMs);
  let changed = false;
  const attachedByIndex = new Map(missingIndices.map((index, pos) => [index, attached[pos]]));
  const filled = lines.map((line, index) => {
    const translation = attachedByIndex.get(index)?.translation;
    if (!translation?.trim()) return line;
    changed = true;
    return { ...line, translation };
  });
  return changed ? filled : lines;
}

// Port of Lyrimuse lyricstimeline.go (rehangLRCOnYRC + remapLRCTimestamps) & App 700ms nearestText:
// NetEase YRC and LRC/tlyric often have a 0.5-2.0s timeline offset relative to each other.
// Remap tlyric from LRC timeline onto YRC timeline via LCS text alignment, then use ytlrc only
// to fill rows that are still missing a translation.
function attachTrToYRCLines(yrcLines, sourceLrc, trLrc, fallbackTrLrc = "") {
  if (!yrcLines.length) return { lines: yrcLines, tr: trLrc, lrc: linesToLRC(yrcLines) };
  const yrcLrc = linesToLRC(yrcLines);
  const fillFallback = (attached) => {
    const lines = fillMissingTranslationLRC(attached.lines, fallbackTrLrc, 250);
    return {
      lines,
      tr: linesTranslationsToLRC(lines) || attached.tr,
      lrc: attached.lrc,
    };
  };

  if (!trLrc) {
    return fillFallback({ lines: yrcLines, tr: "", lrc: yrcLrc });
  }

  const speakers = lyricSpeakerLabels(yrcLrc);
  // First try direct 250ms attachment (fast path when YRC and LRC share exact timestamps).
  const direct = attachTranslationLRC(yrcLines, trLrc, 250);
  const directHits = countSungTranslationHits(direct, speakers);
  // If direct hits are low and sourceLrc is available, remap trLrc from sourceLrc -> yrcLrc via LCS!
  if (sourceLrc && directHits * 2 < yrcLines.length) {
    const { tr: remapped, ok } = borrowedTranslation(yrcLrc, sourceLrc, trLrc);
    if (ok && remapped) {
      const viaLcs = attachTranslationLRC(yrcLines, remapped, 150);
      if (countSungTranslationHits(viaLcs, speakers) > directHits) {
        return fillFallback({ lines: viaLcs, tr: linesTranslationsToLRC(viaLcs) || remapped, lrc: yrcLrc });
      }
    }
  }
  // Fallback to 700ms tolerance ONLY when valid sung translation hits meaningfully improve
  // (at least +2 lines or +15%), preventing stray header-line attachments from overriding 250ms.
  const wide = attachTranslationLRC(yrcLines, trLrc, 700);
  const wideHits = countSungTranslationHits(wide, speakers);
  if (wideHits >= directHits + 2 || (directHits > 0 && wideHits >= Math.ceil(directHits * 1.15))) {
    return fillFallback({ lines: wide, tr: linesTranslationsToLRC(wide) || trLrc, lrc: yrcLrc });
  }
  return fillFallback({ lines: direct, tr: linesTranslationsToLRC(direct) || trLrc, lrc: yrcLrc });
}

async function buildNeteaseCandidateFromRanked(ranked, query, signal = null) {
  if (!ranked.length || signal?.aborted) return null;
  const primary = ranked[0];
  let bundle = await fetchNeteaseLyricBundle(primary.song.id, signal);
  const usable = (b) => b && !b.pureMusic && b.lrc && isTimedLRC(b.lrc) && !isCreditOnlyLRC(b.lrc);

  if (!usable(bundle)) {
    for (const sibling of ranked.slice(1, 4)) {
      if (signal?.aborted) return null;
      const b = await fetchNeteaseLyricBundle(sibling.song.id, signal);
      if (usable(b)) {
        bundle = b;
        break;
      }
    }
  }
  if (!bundle || bundle.pureMusic || !bundle.lrc || !isTimedLRC(bundle.lrc)) return null;

  let candidate = {
    source: "netease",
    trackId: String(primary.song.id),
    title: String(primary.song.name ?? ""),
    artist: primary.candArtists.join(" / "),
    album: primary.candAlbum,
    durationSecs: primary.candDur,
    lyrics: bundle.lrc,
    tr: bundle.tr,
    ytlrc: bundle.ytlrc,
    trLang: bundle.tr ? "zh" : "",
    yrc: bundle.yrc,
    hasWordTiming: false,
  };
  candidate = adoptBakedTranslation(candidate, joinedArtists(query), String(query.title ?? ""));
  const yrcLines = candidate.yrc ? parseYRC(candidate.yrc) : [];
  if (yrcLines.length >= 3) {
    candidate.hasWordTiming = true;
    const attached = attachTrToYRCLines(yrcLines, candidate.lyrics, candidate.tr, candidate.ytlrc);
    candidate.lines = attached.lines;
    candidate.lyrics = attached.lrc;
    candidate.tr = attached.tr;
  } else {
    candidate.lines = parseLRC(candidate.lyrics, candidate.tr);
    candidate.lines = fillMissingTranslationLRC(candidate.lines, candidate.ytlrc, 250);
    candidate.tr = linesTranslationsToLRC(candidate.lines) || candidate.tr;
  }
  candidate.trLang = candidate.tr ? "zh" : "";
  return candidate;
}

export async function fetchNetEaseCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  if (!title || signal?.aborted) return null;

  const cleanTitle = stripParens(stripDashVersionTail(title)) || title;
  const simpTitle = toSimplified(cleanTitle);
  const simpArtist = toSimplified(artist);

  const searchTerms = uniqueNonEmpty([
    `${simpTitle} ${simpArtist}`,
    `${cleanTitle} ${artist}`,
    `${simpArtist} ${simpTitle}`,
  ]);

  const allSongs = [];
  const seenIds = new Set();
  let ranked = [];

  for (const term of searchTerms.slice(0, 2)) {
    if (signal?.aborted) return null;
    const songs = await neteaseSearchSongs(term, { signal });
    for (const s of songs) {
      if (s?.id && !seenIds.has(s.id)) {
        seenIds.add(s.id);
        allSongs.push(s);
      }
    }
    ranked = pickNeteaseSong(allSongs, query);
    if (ranked.length && ranked[0].score >= 70) break;
  }
  return buildNeteaseCandidateFromRanked(ranked, query, signal);
}

// Port of Lyrimuse netease.go type=1006 lyric-snippet search (finds songs whose Apple title
// differs in script/language from NetEase, e.g. "Sparkle (movie ver.)" -> "スパークル").
export async function fetchNetEaseByLyrics(lines, query, { signal = null } = {}) {
  if (!Array.isArray(lines) || lines.length < 4 || signal?.aborted) return null;
  const artist = toSimplified(primaryArtist(query));
  const snippets = [];
  for (const line of lines) {
    const t = String(line?.text ?? "").trim();
    if (t.length < 6 || t.length > 60) continue;
    if (isRelaxedCreditLine(t, new Set())) continue;
    snippets.push(t);
    if (snippets.length >= 4) break;
  }
  const picked = snippets.slice(1, 3);
  if (!picked.length) return null;
  const term = [picked.join(" "), artist].filter(Boolean).join(" ").trim();
  const songs = await neteaseSearchSongs(term, { searchType: 1006, limit: 15, signal });
  if (!songs.length || signal?.aborted) return null;
  const ranked = pickNeteaseSong(songs, query, { allowTitleBypass: true });
  const baseLrc = linesToLRC(lines);
  const cand = await buildNeteaseCandidateFromRanked(ranked, query, signal);
  if (!cand) return null;
  if (baseLrc && lyricsBodySimilarity(baseLrc, cand.lyrics) < 0.3) return null;
  cand.recoveryMethod = "lyric-snippet";
  return cand;
}

// Hardened port of Lyrimuse netease.go retryTitleFromArtistSearch + titlereverse.go guards:
// - When we already have authoritative lyrics (`baseLrc`), ONLY accept a candidate whose lyrics
//   actually overlap with `baseLrc` (never swap in another song by the same artist with the same
//   duration, e.g. RADWIMPS "筆舌" 355.4s vs "カナタハルカ" 355.5s).
// - When `baseLrc` is absent, refuse contradicting titles and require album or title/alias evidence.
export async function fetchNetEaseByArtistDuration(query, { baseLrc = "", signal = null } = {}) {
  const artist = toSimplified(stripParens(primaryArtist(query)));
  const durationSecs = durationSecsOf(query);
  if (!artist || durationSecs <= 0 || signal?.aborted) return null;
  const songs = await neteaseSearchSongs(artist, { searchType: 1, limit: 30, signal });
  if (!songs.length || signal?.aborted) return null;

  const localArtists = query.artists ?? [artist];
  const localTitle = String(query.title ?? "");
  const localAlbum = String(query.album ?? "");
  const matched = [];
  for (const song of songs) {
    const id = song?.id;
    const name = String(song?.name ?? "").trim();
    if (!id || !name) continue;
    const candArtists = neteaseSongArtistNames(song);
    if (!lyricSourceArtistMatches(candArtists, localArtists)) continue;
    const candAlbum = neteaseSongAlbumName(song);
    const candDur = neteaseSongDurationSecs(song);
    if (!candDur || candDur <= 0) continue;
    const diff = Math.abs(candDur - durationSecs);
    const tol = Math.min(2.5, durationSecs * 0.015);
    if (diff > tol) continue;
    if (versionTagsRejected(localTitle, localAlbum, durationSecs, name, candAlbum, candDur)) continue;
    if (titleSearchContradicts(localTitle, localAlbum, name)) continue;
    const aliases = [
      ...(Array.isArray(song?.alias) ? song.alias : []),
      ...(Array.isArray(song?.transNames) ? song.transNames : []),
    ].map((s) => String(s ?? "").trim()).filter(Boolean);
    const parenTokens = (s) =>
      [...String(s ?? "").matchAll(/[\(\[（【]([^)\]）】]{3,})[\)\]）】]/g)]
        .map((m) => normLoose(m[1]))
        .filter((t) => t.length >= 4);
    const localParens = parenTokens(localTitle);
    const candParens = parenTokens(name);
    const hasSharedParenEvidence = Boolean(
      localParens.length && candParens.length && localParens.some((p) => candParens.includes(p)),
    );
    const hasTitleEvidence =
      lyricTitleAccepted(name, localTitle) ||
      aliases.some((a) => lyricTitleAccepted(a, localTitle)) ||
      hasSharedParenEvidence;
    const hasAlbumEvidence = Boolean(localAlbum && candAlbum && albumMatchScore(candAlbum, localAlbum) > 0);
    // Without reference lyrics to verify body overlap, never blindly pick an unrelated song by duration alone.
    if (!baseLrc && !hasTitleEvidence && !hasAlbumEvidence) continue;
    matched.push({
      song,
      score: 100 - Math.round(diff * 20) + (hasAlbumEvidence ? 30 : 0) + (hasTitleEvidence ? 40 : 0),
      candArtists,
      candAlbum,
      candDur,
      diff,
    });
  }
  matched.sort((a, b) => b.score - a.score || a.diff - b.diff);
  if (!matched.length) return null;
  if (matched.length > 1 && matched[0].score === matched[1].score && Math.abs(matched[1].diff - matched[0].diff) < 0.8 && normLoose(matched[0].song.name) !== normLoose(matched[1].song.name)) {
    return null;
  }
  for (const item of matched.slice(0, 3)) {
    if (signal?.aborted) return null;
    const cand = await buildNeteaseCandidateFromRanked([item], query, signal);
    if (!cand) continue;
    if (baseLrc && lyricsBodySimilarity(baseLrc, cand.lyrics) < 0.3) continue;
    cand.recoveryMethod = "artist-duration";
    return cand;
  }
  return null;
}

// ============================================================================
// 3. QQ Music (smartbox + shc client_search_cp + lyric_download.fcg & musicu GetPlayLyricInfo)
// ============================================================================

async function qqClientSearch(term, signal = null) {
  const qs = new URLSearchParams({
    format: "json",
    new_json: "1",
    t: "0",
    aggr: "1",
    cr: "1",
    p: "1",
    n: "20",
    w: term,
  });
  for (const hostName of QQ_CLIENT_SEARCH_HOSTS) {
    if (signal?.aborted) return [];
    try {
      const resp = await lyricsFetch(`https://${hostName}/soso/fcgi-bin/client_search_cp?${qs}`, {
        headers: { Referer: "https://y.qq.com/", "User-Agent": BROWSER_UA },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (!body || body.code !== 0) continue;
      const list = body?.data?.song?.list ?? [];
      return list
        .map((item) => ({
          id: Number(item?.id ?? item?.songid ?? 0) || 0,
          mid: String(item?.mid ?? item?.songmid ?? "").trim(),
          name: String(item?.name ?? item?.songname ?? "").trim(),
          artists: (item?.singer ?? []).map((s) => String(s?.name ?? "").trim()).filter(Boolean),
          album: String(item?.album?.name ?? item?.albumname ?? "").trim(),
          durationSecs: Number(item?.interval ?? 0) || 0,
        }))
        .filter((item) => (item.mid || item.id) && item.name);
    } catch {
      if (signal?.aborted) return [];
      // Try next host.
    }
  }
  return [];
}

async function qqSmartboxSearch(term, signal = null) {
  const stripped = stripParens(term);
  if (!stripped || signal?.aborted) return [];
  const qs = new URLSearchParams({ is_xml: "0", key: stripped });
  for (const hostName of QQ_WEB_HOSTS) {
    if (signal?.aborted) return [];
    try {
      const resp = await lyricsFetch(`https://${hostName}/splcloud/fcgi-bin/smartbox_new.fcg?${qs}`, {
        headers: { Referer: "https://y.qq.com/", "User-Agent": BROWSER_UA },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (!body || body.code !== 0) continue;
      const list = body?.data?.song?.itemlist ?? [];
      return list
        .map((item) => ({
          id: Number(item?.id ?? item?.docid ?? 0) || 0,
          mid: String(item?.mid ?? "").trim(),
          name: String(item?.name ?? "").trim(),
          artists: item?.singer ? [String(item.singer).trim()] : [],
          album: "",
          durationSecs: 0,
        }))
        .filter((item) => (item.mid || item.id) && item.name);
    } catch {
      if (signal?.aborted) return [];
      // Try next host.
    }
  }
  return [];
}

// QQ can index the same artist in a different writing system from Apple. We
// never turn that into a global artist alias. It is admitted only after the
// recording itself has an exact title, compatible duration, and a unique album
// or recording anchor in this QQ response.
function qqArtistScriptKinds(value) {
  const text = String(value ?? "");
  const kinds = new Set();
  if (/\p{Script=Latin}/u.test(text)) kinds.add("latin");
  if (/\p{Script=Han}/u.test(text)) kinds.add("han");
  if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(text)) kinds.add("kana");
  if (/\p{Script=Hangul}/u.test(text)) kinds.add("hangul");
  if (/\p{Script=Cyrillic}/u.test(text)) kinds.add("cyrillic");
  if (/\p{Script=Arabic}/u.test(text)) kinds.add("arabic");
  if (/\p{Script=Thai}/u.test(text)) kinds.add("thai");
  return kinds;
}

function qqArtistScriptsDiffer(candidateArtists, localArtists) {
  // Featured artists can use a third script and should not hide the primary
  // artist's cross-language signal. The first artist is the one used by QQ's
  // search and by the local query, so compare that pair only.
  const candidate = Array.isArray(candidateArtists) ? candidateArtists.find(Boolean) ?? "" : candidateArtists;
  const local = Array.isArray(localArtists) ? localArtists.find(Boolean) ?? "" : localArtists;
  const candidateKinds = qqArtistScriptKinds(candidate);
  const localKinds = qqArtistScriptKinds(local);
  if (!candidateKinds.size || !localKinds.size) return false;
  for (const kind of candidateKinds) {
    if (localKinds.has(kind)) return false;
  }
  return true;
}

function qqComparableAlbum(value) {
  return normLoose(stripDashVersionTail(stripParens(String(value ?? ""))));
}

function qqAlbumMatchScore(candidateAlbum, localAlbum) {
  const base = albumMatchScore(candidateAlbum, localAlbum);
  const candidate = qqComparableAlbum(candidateAlbum);
  const local = qqComparableAlbum(localAlbum);
  if (!candidate || !local) return base;
  if (candidate === local) return Math.max(base, 30);
  if (candidate.includes(local) || local.includes(candidate)) return Math.max(base, 20);
  return base;
}

function qqComparableTitle(value) {
  return normLoose(stripParens(stripDashVersionTail(String(value ?? ""))));
}

function qqSearchCandidateMetadata(item, title, album, durationSecs) {
  if (!lyricTitleAccepted(item.name, title)) return false;
  if (versionTagsRejected(title, album, durationSecs, item.name, item.album, item.durationSecs)) return false;
  return sourceDurationFits(durationSecs, item.durationSecs);
}

function qqDurationDelta(item, durationSecs) {
  if (!durationSecs || durationSecs <= 0 || !item?.durationSecs || item.durationSecs <= 0) return Infinity;
  return Math.abs(item.durationSecs - durationSecs);
}

function qqRecordingKey(item) {
  return [
    qqComparableTitle(item?.name),
    qqComparableAlbum(item?.album),
    Number.isFinite(item?.durationSecs) ? Math.round(item.durationSecs) : 0,
    normLoose(Array.isArray(item?.artists) ? item.artists.join("/") : item?.artists),
  ].join("|");
}

function qqCrossScriptAlbumEvidence(item, items, title, album, durationSecs) {
  const peers = items.filter((peer) =>
    qqSearchCandidateMetadata(peer, title, album, durationSecs) && qqAlbumMatchScore(peer.album, album) >= 20,
  );
  const groups = new Map();
  for (const peer of peers) {
    const key = qqRecordingKey(peer);
    if (!groups.has(key)) groups.set(key, { item: peer, order: items.indexOf(peer) });
  }
  if (groups.size <= 1) return true;
  if (durationSecs <= 0) return false;

  const ranked = [...groups.values()].sort((a, b) => {
    const delta = qqDurationDelta(a.item, durationSecs) - qqDurationDelta(b.item, durationSecs);
    return delta || a.order - b.order;
  });
  const best = ranked[0];
  if (best.item !== item || qqDurationDelta(best.item, durationSecs) > 1) return false;

  // QQ reports whole seconds. When two releases differ only by the rounded
  // duration, retain QQ's own result order as the final tie-breaker. A clearly
  // closer duration can win even if it appears later in the response.
  const nextDelta = qqDurationDelta(ranked[1].item, durationSecs);
  if (nextDelta - qqDurationDelta(best.item, durationSecs) <= 0.1) {
    return best.order === Math.min(...ranked.map((entry) => entry.order));
  }
  return true;
}

function qqHasStrongAlbumCandidate(items, title, album, durationSecs) {
  return items.some((item) =>
    qqSearchCandidateMetadata(item, title, album, durationSecs) && qqAlbumMatchScore(item.album, album) >= 20,
  );
}

function qqHasDirectArtistCandidate(items, title, album, durationSecs, localArtists) {
  return items.some((item) =>
    qqSearchCandidateMetadata(item, title, album, durationSecs) &&
    lyricSourceArtistMatches(item.artists, localArtists),
  );
}

function qqArtistMatchesWithEvidence(item, items, { title, album, durationSecs, localArtists }) {
  if (lyricSourceArtistMatches(item.artists, localArtists)) return true;
  if (!qqArtistScriptsDiffer(item.artists, localArtists)) return false;

  if (qqComparableTitle(item.name) !== qqComparableTitle(title)) return false;

  // Cross-script artist names alone cannot distinguish common titles.
  // Require album evidence stronger than a substring and two measured lengths.
  if (!Number.isFinite(durationSecs) || !Number.isFinite(item.durationSecs)
      || qqDurationDelta(item, durationSecs) > 2) return false;
  const local = qqComparableAlbum(album);
  if (!local || !qqComparableAlbum(item.album)) return false;
  if (local !== qqComparableAlbum(item.album) && albumMatchScore(item.album, album) < 20) return false;
  return qqCrossScriptAlbumEvidence(item, items, title, album, durationSecs);
}

function mergeQQSearchItems(...lists) {
  const byKey = new Map();
  for (const list of lists) {
    for (const item of list ?? []) {
      const key = item.mid || String(item.id);
      if (!key) continue;
      const previous = byKey.get(key);
      if (!previous) {
        byKey.set(key, item);
      } else {
        byKey.set(key, {
          ...previous,
          id: previous.id || item.id,
          mid: previous.mid || item.mid,
          album: previous.album || item.album,
          durationSecs: previous.durationSecs || item.durationSecs,
          artists: previous.artists?.length ? previous.artists : item.artists,
        });
      }
    }
  }
  return [...byKey.values()];
}

async function qqSearchMerged(term, signal = null) {
  if (!term || signal?.aborted) return [];
  const [sbItems, cpItems] = await Promise.all([
    qqSmartboxSearch(term, signal),
    qqClientSearch(term, signal),
  ]);
  return mergeQQSearchItems(cpItems, sbItems);
}

// Port of Lyrimuse qqfallback.go qqLyricDownload (fast, no session required, returns QRC + Chinese trans!).
async function fetchQQLyricDownload(songId, signal = null) {
  if (!songId || songId <= 0 || signal?.aborted) return null;
  const form = new URLSearchParams({
    version: "15",
    miniversion: "82",
    lrctype: "4",
    musicid: String(songId),
  });
  for (const hostName of QQ_WEB_HOSTS) {
    if (signal?.aborted) return null;
    try {
      const resp = await lyricsFetch(`https://${hostName}/qqmusic/fcgi-bin/lyric_download.fcg`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: "https://y.qq.com/",
          "User-Agent": BROWSER_UA,
        },
        body: form.toString(),
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup: true,
      });
      if (!resp.ok) continue;
      const body = await resp.text();
      const resMatch = /<result>(-?\d+)<\/result>/.exec(body);
      if (!resMatch) continue;
      if (resMatch[1] !== "0" && resMatch[1] !== "-1") continue;
      if (resMatch[1] === "-1") return { lrc: "", yrc: "", tr: "", hasWordTiming: false, lines: [] };

      const contentRaw = /<content(?:\s[^>]*)?><!\[CDATA\[([\s\S]*?)\]\]><\/content>/.exec(body)?.[1]?.trim() ?? "";
      const transRaw = /<contentts(?:\s[^>]*)?><!\[CDATA\[([\s\S]*?)\]\]><\/contentts>/.exec(body)?.[1]?.trim() ?? "";

      const decTrans = transRaw ? (decryptQRC(transRaw) || transRaw) : "";
      const tr = cleanQQAuxiliaryLRC(decTrans);

      const decContent = contentRaw ? decryptQRC(contentRaw) : "";
      if (decContent) {
        const parsed = parseQRCContent(decContent, tr);
        if (parsed.lrc) return parsed;
      }
      if (tr) return { lrc: "", yrc: "", tr, hasWordTiming: false, lines: [] };
      return null;
    } catch {
      if (signal?.aborted) return null;
      // Try next host.
    }
  }
  return null;
}

async function qqMusicuPost(method, moduleName, param, comm, signal = null) {
  const payload = JSON.stringify({
    comm,
    request: { method, module: moduleName, param },
  });
  for (const hostName of QQ_MUSICU_HOSTS) {
    if (signal?.aborted) return null;
    try {
      const resp = await lyricsFetch(`https://${hostName}/cgi-bin/musicu.fcg`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: "tmeLoginType=-1;",
          "User-Agent": "okhttp/3.14.9",
        },
        body: payload,
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup: true,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (body?.code === 0 && body?.request?.code === 0) {
        return body.request.data ?? null;
      }
      if (body?.code === 0 && body?.request?.code === 404) return null;
    } catch {
      if (signal?.aborted) return null;
      // Try next host.
    }
  }
  return null;
}

async function ensureQQSession(signal = null) {
  const now = Date.now();
  if (qqSession?.sid && now - qqSessionAt < QQ_SESSION_MAX_AGE_MS) return qqSession;
  if (qqSessionFailedAt && now - qqSessionFailedAt < QQ_SESSION_RETRY_MS) return qqSession;
  const data = await qqMusicuPost(
    "GetSession",
    "music.getSession.session",
    { caller: 0, uid: "0", vkey: 0 },
    QQ_COMM_BASE,
    signal,
  );
  const sess = data?.session;
  if (sess?.sid) {
    qqSession = { uid: String(sess.uid ?? "0"), sid: String(sess.sid), userip: String(sess.userip ?? "") };
    qqSessionAt = now;
    qqSessionFailedAt = 0;
    return qqSession;
  }
  if (!signal?.aborted) qqSessionFailedAt = now;
  return qqSession;
}

async function fetchQQPlayLyricInfo(item, query, signal = null) {
  if (!item.id || item.id <= 0 || signal?.aborted) return null;
  const sess = await ensureQQSession(signal);
  if (!sess?.sid || signal?.aborted) return null;
  const comm = { ...QQ_COMM_BASE, uid: sess.uid, sid: sess.sid, userip: sess.userip };
  const param = {
    albumName: utf8ToBase64(item.album || query.album || ""),
    crypt: 1,
    ct: 19,
    cv: 2111,
    interval: Math.round(item.durationSecs || durationSecsOf(query) || 0),
    lrc_t: 0,
    qrc: 1,
    qrc_t: 0,
    roma: 1,
    roma_t: 0,
    singerName: utf8ToBase64(item.artists[0] || primaryArtist(query) || ""),
    songID: item.id,
    songName: utf8ToBase64(item.name || query.title || ""),
    trans: 1,
    trans_t: 0,
    type: 0,
  };
  const data = await qqMusicuPost("GetPlayLyricInfo", "music.musichallSong.PlayLyricInfo", param, comm, signal);
  if (!data) return null;
  const decTrans = data.trans ? decryptQRC(data.trans) : "";
  const tr = cleanQQAuxiliaryLRC(decTrans);
  const decLyric = data.lyric ? decryptQRC(data.lyric) : "";
  if (decLyric) {
    const parsed = parseQRCContent(decLyric, tr);
    if (parsed.lrc) return parsed;
  }
  return tr ? { lrc: "", yrc: "", tr, hasWordTiming: false, lines: [] } : null;
}

async function fetchQQLyricLegacyByMid(mid, signal = null) {
  if (!mid || signal?.aborted) return null;
  const qs = new URLSearchParams({ format: "json", nobase64: "1", g_tk: "5381", songmid: mid });
  for (const hostName of QQ_WEB_HOSTS) {
    if (signal?.aborted) return null;
    try {
      const resp = await lyricsFetch(`https://${hostName}/lyric/fcgi-bin/fcg_query_lyric_new.fcg?${qs}`, {
        headers: { Referer: "https://y.qq.com/", "User-Agent": BROWSER_UA },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup: true,
      });
      if (!resp.ok) continue;
      const raw = await resp.text();
      const start = raw.indexOf("{");
      const end = raw.lastIndexOf("}");
      if (start < 0 || end <= start) continue;
      const body = JSON.parse(raw.slice(start, end + 1));
      const code = body.code ?? 0;
      const retcode = body.retcode ?? 0;
      if ((code !== 0 && code !== -1901) || (retcode !== 0 && retcode !== -1901)) continue;
      const lrc = decodeLyricEntities(normalizeLyricText(body.lyric ?? ""));
      const tr = cleanQQAuxiliaryLRC(body.trans ?? "");
      return { lrc, tr, instrumental: isInstrumentalPlaceholderLyric(lrc) };
    } catch {
      if (signal?.aborted) return null;
      // Try next host.
    }
  }
  return null;
}

export async function fetchQQCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  if (!title || signal?.aborted) return null;

  const cleanTitle = stripParens(stripDashVersionTail(title)) || title;
  const simpTitle = toSimplified(cleanTitle);
  const simpArtist = toSimplified(artist);
  const searchTerm = [simpArtist, simpTitle].filter(Boolean).join(" ").trim();

  const localArtists = query.artists ?? (artist ? [artist] : []);
  const durationSecs = durationSecsOf(query);
  let items = await qqSearchMerged(searchTerm, signal);
  if (signal?.aborted) return null;

  // A Latin artist name can make QQ return an empty or unrelated set. Retry
  // once with the cleaned title when there is no direct artist match and no
  // strong album anchor. The retry stays inside this provider and reuses the
  // caller's signal and deadline.
  if (
    simpTitle &&
    simpTitle !== searchTerm &&
    (!items.length || (
      !qqHasDirectArtistCandidate(items, title, query.album, durationSecs, localArtists) &&
      !qqHasStrongAlbumCandidate(items, title, query.album, durationSecs)
    ))
  ) {
    const titleItems = await qqSearchMerged(simpTitle, signal);
    if (signal?.aborted) return null;
    items = mergeQQSearchItems(items, titleItems);
  }

  if (!items.length) return null;

  const ranked = [];
  for (const it of items) {
    if (!qqSearchCandidateMetadata(it, title, query.album, durationSecs)) continue;
    if (!qqArtistMatchesWithEvidence(it, items, { title, album: query.album, durationSecs, localArtists })) continue;
    let score = normLoose(it.name) === normLoose(title) ? 60 : 35;
    score += qqAlbumMatchScore(it.album, query.album);
    if (it.id > 0) score += 5;
    if (durationSecs > 0 && it.durationSecs > 0) {
      score += Math.round((1 - Math.abs(it.durationSecs - durationSecs) / Math.max(it.durationSecs, durationSecs)) * 40);
    }
    ranked.push({ item: it, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;

  for (const entry of ranked.slice(0, 2)) {
    if (signal?.aborted) return null;
    const it = entry.item;
    let qrcRes = it.id > 0 ? await fetchQQLyricDownload(it.id, signal) : null;
    if (!signal?.aborted && (!qrcRes?.lrc || !qrcRes?.tr)) {
      const musicuRes = it.id > 0 ? await fetchQQPlayLyricInfo(it, query, signal) : null;
      if (musicuRes?.lrc) {
        qrcRes = {
          ...musicuRes,
          tr: musicuRes.tr || qrcRes?.tr || "",
        };
      } else if (musicuRes?.tr && qrcRes) {
        qrcRes = { ...qrcRes, tr: musicuRes.tr };
      }
    }

    let lrc = qrcRes?.lrc ?? "";
    let yrc = qrcRes?.yrc ?? "";
    let tr = qrcRes?.tr ?? "";
    let hasWordTiming = Boolean(qrcRes?.hasWordTiming);
    let lines = qrcRes?.lines ?? [];

    if (!lrc && it.mid && !signal?.aborted) {
      const legacy = await fetchQQLyricLegacyByMid(it.mid, signal);
      if (legacy && !legacy.instrumental && legacy.lrc && isTimedLRC(legacy.lrc)) {
        lrc = legacy.lrc;
        if (!tr && legacy.tr) tr = legacy.tr;
      }
    }
    if (!lrc || isInstrumentalPlaceholderLyric(lrc) || !isTimedLRC(lrc) || isCreditOnlyLRC(lrc)) continue;

    let candidate = {
      source: "qq",
      trackId: it.mid || String(it.id),
      title: it.name,
      artist: it.artists.join(" / "),
      album: it.album,
      durationSecs: it.durationSecs,
      lyrics: lrc,
      yrc,
      tr,
      trLang: tr ? "zh" : "",
      hasWordTiming,
    };
    candidate = adoptBakedTranslation(candidate, joinedArtists(query), title);
    if (candidate.yrc && candidate.hasWordTiming && lines.length >= 3) {
      const yrcRaw = parseYRC(candidate.yrc);
      const attached = attachTrToYRCLines(yrcRaw, candidate.lyrics, candidate.tr);
      candidate.lines = attached.lines;
      candidate.lyrics = attached.lrc;
      candidate.tr = attached.tr;
    } else {
      candidate.hasWordTiming = false;
      candidate.lines = parseLRC(candidate.lyrics, candidate.tr);
    }
    return candidate;
  }
  return null;
}

// ============================================================================
// 4. Kugou Music (Pure HTTPS krcs.kugou.com + lyrics.kugou.com KRC + [language:])
// ============================================================================

async function kugouSearchCandidates(keyword, durationMs, signal = null) {
  const qs = `ver=1&man=yes&client=pc&keyword=${kugouEscape(keyword)}&duration=${Math.max(0, Math.round(durationMs))}&hash=`;
  for (const hostName of KUGOU_LYRIC_HOSTS) {
    if (signal?.aborted) return [];
    try {
      const resp = await lyricsFetch(`https://${hostName}/search?${qs}`, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (Array.isArray(body?.candidates)) return body.candidates;
    } catch {
      if (signal?.aborted) return [];
      // Try alternate host.
    }
  }
  return [];
}

async function kugouDownloadKRC(id, accesskey, signal = null) {
  const qs = `ver=1&client=pc&id=${kugouEscape(id)}&accesskey=${kugouEscape(accesskey)}&fmt=krc&charset=utf8`;
  for (const hostName of KUGOU_DOWNLOAD_HOSTS) {
    if (signal?.aborted) return "";
    try {
      const resp = await lyricsFetch(`https://${hostName}/download?${qs}`, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup: true,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (typeof body?.content === "string" && body.content) {
        const krc = decryptKRC(body.content);
        if (krc) return krc;
      }
    } catch {
      if (signal?.aborted) return "";
      // Try alternate host.
    }
  }
  return "";
}

export async function fetchKugouCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  const durationSecs = durationSecsOf(query);
  if (!title || signal?.aborted) return null;

  const cleanTitle = toSimplified(stripParens(stripDashVersionTail(title)) || title);
  const simpArtist = toSimplified(artist);
  const keyword = simpArtist ? `${simpArtist} - ${cleanTitle}` : cleanTitle;
  const candidates = await kugouSearchCandidates(keyword, durationSecs * 1000, signal);
  if (!candidates.length || signal?.aborted) return null;

  const localArtists = query.artists ?? (artist ? [artist] : []);
  const filtered = [];
  for (const c of candidates) {
    const id = String(c?.id ?? "").trim();
    const accesskey = String(c?.accesskey ?? "").trim();
    if (!id || !accesskey) continue;
    const candTitle = String(c?.song ?? "").trim();
    const candSinger = String(c?.singer ?? "").trim();
    const candDur = Number(c?.duration ?? 0) > 0 ? Number(c.duration) / 1000 : 0;
    if (candTitle && !lyricTitleAccepted(candTitle, title)) continue;
    if (candSinger && localArtists.length && !lyricSourceArtistMatches(candSinger, localArtists)) continue;
    if (candTitle && versionTagsRejected(title, query.album, durationSecs, candTitle, "", candDur)) continue;
    if (!sourceDurationFits(durationSecs, candDur)) continue;
    let score = Number(c?.score ?? 0) || 0;
    if (candTitle && normLoose(candTitle) === normLoose(title)) score += 30;
    if (durationSecs > 0 && candDur > 0) {
      score += Math.round((1 - Math.abs(candDur - durationSecs) / Math.max(candDur, durationSecs)) * 40);
    }
    filtered.push({ id, accesskey, candTitle, candSinger, candDur, score });
  }
  filtered.sort((a, b) => b.score - a.score);
  if (!filtered.length) return null;

  for (const picked of filtered.slice(0, 2)) {
    if (signal?.aborted) return null;
    const rawKrc = await kugouDownloadKRC(picked.id, picked.accesskey, signal);
    if (!rawKrc) continue;
    const parsed = parseKRCContent(rawKrc);
    if (!parsed.lrc || isInstrumentalPlaceholderLyric(parsed.lrc) || isCreditOnlyLRC(parsed.lrc)) continue;
    let candidate = {
      source: "kugou",
      trackId: picked.id,
      title: picked.candTitle || title,
      artist: picked.candSinger || artist,
      album: "",
      durationSecs: picked.candDur,
      lyrics: parsed.lrc,
      yrc: parsed.yrc,
      tr: parsed.tr,
      trLang: parsed.tr ? "zh" : "",
      hasWordTiming: parsed.hasWordTiming,
      lines: parsed.lines,
    };
    candidate = adoptBakedTranslation(candidate, joinedArtists(query), title);
    if (candidate.tr && !parsed.tr) {
      candidate.lines = candidate.hasWordTiming && candidate.yrc
        ? parseYRC(candidate.yrc, candidate.tr)
        : parseLRC(candidate.lyrics, candidate.tr);
    }
    return candidate;
  }
  return null;
}

// ============================================================================
// 5. Soda Music (汽水音乐 · /luna/sug -> /luna/h5/seo_track, official word timing + CN tr)
//    Ported from Yudaotor/lyrimuse soda.go & sodasuggest.go
// ============================================================================

async function sodaSuggestQuery(term, signal = null) {
  const qs = new URLSearchParams({ q: term, aid: SODA_AID });
  for (const hostName of SODA_SUG_HOSTS) {
    if (signal?.aborted) return [];
    try {
      const resp = await lyricsFetch(`https://${hostName}/luna/sug?${qs}`, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (!body || (!Array.isArray(body.sugs) && !body.status_info)) continue;
      const sugs = Array.isArray(body.sugs) ? body.sugs : [];
      const out = [];
      for (const s of sugs) {
        const id = String(s?.entity?.track?.id ?? "").trim();
        if (s?.content_type !== "track" || !id) continue;
        const text = String(s?.suggestion ?? s?.entity?.track?.name ?? "").trim();
        out.push({ id, text });
      }
      return out;
    } catch {
      if (signal?.aborted) return [];
      // Try next host.
    }
  }
  return [];
}

function sodaPickSuggestIds(sugs, artist, title, seen, limit = 3) {
  const core = normLoose(stripParens(stripDashVersionTail(title)) || title);
  const firstArtist = normLoose(artist);
  const withArtist = [];
  const rest = [];
  for (const s of sugs) {
    if (seen.has(s.id) || withArtist.includes(s.id) || rest.includes(s.id)) continue;
    const text = normLoose(s.text);
    if (core && text && !text.includes(core)) continue;
    if (firstArtist && text && text.includes(firstArtist)) withArtist.push(s.id);
    else rest.push(s.id);
  }
  return [...withArtist, ...rest].slice(0, limit);
}

async function sodaFetchSeoTrack(trackId, signal = null) {
  const qs = new URLSearchParams({ track_id: trackId, device_platform: "web" });
  for (const hostName of SODA_SEO_HOSTS) {
    if (signal?.aborted) return null;
    try {
      const resp = await lyricsFetch(`https://${hostName}/luna/h5/seo_track?${qs}`, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup: true,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (body && typeof body === "object") return body;
    } catch {
      if (signal?.aborted) return null;
      // Try next host.
    }
  }
  return null;
}

function sodaParseSeoCandidate(body, trackId, query) {
  const track = body?.seo_track?.track ?? body?.track;
  const id = String(track?.id ?? "").trim();
  const candTitle = String(track?.name ?? "").trim();
  if (!id || !candTitle) return null;

  const title = String(query.title ?? "").trim();
  const localArtists = query.artists ?? (query.artist ? [query.artist] : []);
  const durationSecs = durationSecsOf(query);
  const candArtists = (track?.artists ?? []).map((a) => String(a?.name ?? "").trim()).filter(Boolean);
  const candAlbum = String(track?.album?.name ?? "").trim();
  const candDur = Number(track?.duration ?? 0) > 0 ? Number(track.duration) / 1000 : 0;
  const noVocals = Number(track?.vocal) === 2 && !(Number(track?.first_vocal?.start) > 0);

  if (!lyricTitleAccepted(candTitle, title)) return null;
  if (localArtists.length && !lyricSourceArtistMatches(candArtists, localArtists)) return null;
  if (versionTagsRejected(title, query.album, durationSecs, candTitle, candAlbum, candDur)) return null;
  if (!sourceDurationFits(durationSecs, candDur)) return null;
  if (noVocals && !localIsInstrumentalVersion(title, query.album)) return null;

  const rawContent = String(body?.lyric?.content || body?.seo_track?.lyric?.content || "").trim();
  if (!rawContent) return null;

  const rawTrText = String(body?.lyric?.translations?.cn || body?.seo_track?.lyric?.translations?.cn || "").trim();
  const cleanTr = rawTrText ? decodeLyricEntities(normalizeLyricText(rawTrText)) : "";
  const tr = cleanTr && isTimedLRC(cleanTr) ? cleanTr : "";

  let lrc = "";
  let yrc = "";
  let hasWordTiming = false;
  let lines = [];

  const parsedKrc = parseKRCContent(rawContent, tr);
  if (parsedKrc.lrc) {
    lrc = parsedKrc.lrc;
    yrc = parsedKrc.yrc;
    hasWordTiming = parsedKrc.hasWordTiming;
    lines = parsedKrc.lines;
  } else {
    const normLrc = decodeLyricEntities(normalizeLyricText(rawContent));
    if (normLrc && isTimedLRC(normLrc)) {
      lrc = normLrc;
      lines = parseLRC(lrc, tr);
    }
  }
  if (!lrc || isInstrumentalPlaceholderLyric(lrc) || !isTimedLRC(lrc) || isCreditOnlyLRC(lrc)) return null;

  let candidate = {
    source: "soda",
    trackId: id || trackId,
    title: candTitle,
    artist: candArtists.join(" / "),
    album: candAlbum,
    durationSecs: candDur,
    lyrics: lrc,
    yrc,
    tr,
    trLang: tr ? "zh" : "",
    hasWordTiming,
    lines,
  };
  if (!candidate.tr) {
    candidate = adoptBakedTranslation(candidate, joinedArtists(query), title);
    if (candidate.tr) {
      candidate.lines = candidate.hasWordTiming && candidate.yrc
        ? parseYRC(candidate.yrc, candidate.tr)
        : parseLRC(candidate.lyrics, candidate.tr);
    }
  }

  let rankScore = normLoose(candTitle) === normLoose(title) ? 60 : 35;
  rankScore += albumMatchScore(candAlbum, query.album);
  if (candidate.tr) rankScore += 30;
  if (candidate.hasWordTiming) rankScore += 20;
  if (durationSecs > 0 && candDur > 0) {
    rankScore += Math.round((1 - Math.abs(candDur - durationSecs) / Math.max(candDur, durationSecs)) * 40);
  }
  return { candidate, rankScore };
}

export async function fetchSodaCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  if (!title || signal?.aborted) return null;

  const dashClean = stripDashVersionTail(title) || title;
  const coreTitle = stripParens(dashClean) || dashClean;
  const terms = uniqueNonEmpty([
    artist ? `${dashClean} ${artist}` : dashClean,
    coreTitle,
  ]).slice(0, 2);

  const seen = new Set();
  for (const term of terms) {
    if (signal?.aborted) return null;
    const sugs = await sodaSuggestQuery(term, signal);
    if (!sugs.length || signal?.aborted) continue;
    const ids = sodaPickSuggestIds(sugs, artist, title, seen, 3);
    if (!ids.length) continue;
    for (const id of ids) seen.add(id);

    const bodies = await Promise.all(ids.map((id) => sodaFetchSeoTrack(id, signal)));
    const matches = [];
    for (let i = 0; i < ids.length; i++) {
      if (!bodies[i]) continue;
      const parsed = sodaParseSeoCandidate(bodies[i], ids[i], query);
      if (parsed) matches.push(parsed);
    }
    if (matches.length) {
      matches.sort((a, b) => b.rankScore - a.rankScore);
      return matches[0].candidate;
    }
  }
  return null;
}

// ============================================================================
// 6. Kuwo Music (search.kuwo.cn + kuwo.cn + client re-ranking + baked translation)
// ============================================================================

const kuwoPromoSuffixRe = /^(.*\S)\s*-\s*《[^》]+》.*$/;
const kuwoOriginalSingerRe = /\s*-\s*原唱\s*[:：].*$/;

function kuwoSongTitle(raw) {
  let name = decodeLyricEntities(String(raw ?? "").trim());
  const m = kuwoPromoSuffixRe.exec(name);
  if (m) name = m[1].trim();
  name = name.replace(kuwoOriginalSingerRe, "").trim();
  return name;
}

function kuwoMusicId(rid) {
  const s = String(rid ?? "");
  const idx = s.lastIndexOf("_");
  return idx >= 0 && idx + 1 < s.length ? s.slice(idx + 1) : "";
}

function kuwoDurationSecs(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return 0;
  const num = Number(s);
  if (Number.isFinite(num) && num >= 0) return num;
  const parts = s.split(":");
  if (parts.length === 2) {
    const m = Number.parseInt(parts[0], 10);
    const sec = Number.parseFloat(parts[1]);
    if (Number.isFinite(m) && Number.isFinite(sec) && m >= 0 && sec >= 0) return m * 60 + sec;
  }
  return 0;
}

async function kuwoSearch(term, signal = null) {
  const qs = new URLSearchParams({
    all: term,
    ft: "music",
    itemset: "web_2013",
    client: "kt",
    pn: "0",
    rn: "10",
    rformat: "json",
    encoding: "utf8",
    pcjson: "1",
    vipver: "1",
  });
  for (const endpoint of KUWO_SEARCH_ENDPOINTS) {
    if (signal?.aborted) return [];
    try {
      const resp = await lyricsFetch(`${endpoint}?${qs}`, {
        headers: { Referer: "https://www.kuwo.cn/", "User-Agent": "Mozilla/5.0" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (Array.isArray(body?.abslist)) return body.abslist;
    } catch {
      if (signal?.aborted) return [];
      // Try next endpoint.
    }
  }
  return [];
}

async function kuwoFetchLineLyric(musicId, signal = null) {
  const qs = new URLSearchParams({ musicId });
  for (const base of KUWO_LYRIC_BASES) {
    if (signal?.aborted) return "";
    try {
      const resp = await lyricsFetch(`${base}/openapi/v1/www/lyric/getlyric?${qs}`, {
        headers: { Referer: `${base}/`, "User-Agent": "Mozilla/5.0" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
        followup: true,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (body?.code !== 200 || !Array.isArray(body?.data?.lrclist)) continue;
      const rows = [];
      for (const item of body.data.lrclist) {
        const sec = Number.parseFloat(String(item?.time ?? "").trim());
        const text = decodeLyricEntities(String(item?.lineLyric ?? "").trim());
        if (!Number.isFinite(sec) || !text) continue;
        rows.push(`${formatLRCTime(Math.max(0, Math.round(sec * 1000)))}${text}`);
      }
      return normalizeLyricText(rows.join("\n"));
    } catch {
      if (signal?.aborted) return "";
      // Try next base.
    }
  }
  return "";
}

export async function fetchKuwoCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  if (!title || signal?.aborted) return null;

  const cleanTitle = toSimplified(stripParens(stripDashVersionTail(title)) || title);
  const simpArtist = toSimplified(artist);
  const term = [cleanTitle, simpArtist].filter(Boolean).join(" ").trim();
  const items = await kuwoSearch(term, signal);
  if (!items.length || signal?.aborted) return null;

  const localArtists = query.artists ?? (artist ? [artist] : []);
  const durationSecs = durationSecsOf(query);
  const ranked = [];
  for (const item of items) {
    const id = kuwoMusicId(item.MUSICRID ?? item.musicrid);
    const name = kuwoSongTitle(item.SONGNAME ?? item.NAME ?? item.name);
    const candArtist = decodeLyricEntities(String(item.ARTIST ?? item.artist ?? "").trim());
    const candAlbum = decodeLyricEntities(String(item.ALBUM ?? item.album ?? "").trim());
    const candDur = kuwoDurationSecs(item.DURATION ?? item.duration);
    if (!id || !name) continue;
    if (!lyricTitleAccepted(name, title)) continue;
    if (!lyricSourceArtistMatches(candArtist, localArtists)) continue;
    if (versionTagsRejected(title, query.album, durationSecs, name, candAlbum, candDur)) continue;
    if (!sourceDurationFits(durationSecs, candDur)) continue;

    let score = 100;
    if (durationSecs > 0 && candDur > 0) {
      score += Math.round((1 - Math.abs(candDur - durationSecs) / Math.max(candDur, durationSecs)) * 50);
    }
    score += albumMatchScore(candAlbum, query.album);
    ranked.push({ id, name, candArtist, candAlbum, candDur, score });
  }
  ranked.sort((a, b) => b.score - a.score);
  if (!ranked.length) return null;

  for (const picked of ranked.slice(0, 2)) {
    if (signal?.aborted) return null;
    const lrc = await kuwoFetchLineLyric(picked.id, signal);
    if (!lrc || isInstrumentalPlaceholderLyric(lrc) || !isTimedLRC(lrc) || isCreditOnlyLRC(lrc)) continue;
    let candidate = {
      source: "kuwo",
      trackId: picked.id,
      title: picked.name,
      artist: picked.candArtist,
      album: picked.candAlbum,
      durationSecs: picked.candDur,
      lyrics: lrc,
      tr: "",
      trLang: "",
      hasWordTiming: false,
    };
    candidate = adoptKuwoBakedTranslation(candidate, joinedArtists(query), title);
    candidate.lines = parseLRC(candidate.lyrics, candidate.tr);
    return candidate;
  }
  return null;
}

// ============================================================================
// 7. Migu Music (咪咕音乐 · search_all.do + HTTPS d.musicapp.migu.cn LRC/TRC/MRC)
//    Ported from Yudaotor/lyrimuse migu.go & migumrc.go
// ============================================================================

function miguEstimateDurationSecs(item) {
  const lists = [
    ...(Array.isArray(item?.newRateFormats) ? [item.newRateFormats] : []),
    ...(Array.isArray(item?.rateFormats) ? [item.rateFormats] : []),
  ];
  const estimates = [];
  for (const tier of MIGU_MP3_TIERS) {
    let size = 0;
    for (const list of lists) {
      for (const f of list) {
        if (String(f?.format ?? "") !== tier.format) continue;
        if (!/^mp3$/i.test(String(f?.fileType ?? ""))) continue;
        const n = Number.parseFloat(String(f?.size ?? ""));
        if (Number.isFinite(n) && n > 0) {
          size = n;
          break;
        }
      }
      if (size > 0) break;
    }
    if (size > 0) estimates.push((size * 8) / (tier.kbps * 1000));
  }
  for (let i = 0; i < estimates.length; i++) {
    for (let j = i + 1; j < estimates.length; j++) {
      const a = estimates[i];
      const b = estimates[j];
      if (Math.abs(a - b) / Math.max(a, b) <= 0.02) return a;
    }
  }
  return 0;
}

function sanitizeMiguFileUrl(rawUrl) {
  let s = String(rawUrl ?? "").trim();
  if (!s) return "";
  if (s.startsWith("http://")) s = `https://${s.slice(7)}`;
  if (!s.startsWith("https://")) return "";
  try {
    const u = new URL(s);
    if (u.hostname !== MIGU_FILE_HOST) return "";
    return u.toString();
  } catch {
    return "";
  }
}

async function miguSearchSongs(term, signal = null) {
  const qs = new URLSearchParams({
    text: term,
    pageNo: "1",
    pageSize: "8",
    searchSwitch: '{"song":1}',
    isCorrect: "1",
  });
  for (const hostName of MIGU_SEARCH_HOSTS) {
    if (signal?.aborted) return [];
    try {
      const resp = await lyricsFetch(`https://${hostName}/MIGUM2.0/v1.0/content/search_all.do?${qs}`, {
        headers: {
          Referer: "https://m.music.migu.cn/",
          "User-Agent": "Mozilla/5.0",
          Accept: "application/json",
        },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (!resp.ok) continue;
      const body = await resp.json().catch(() => null);
      if (!body || (body.code && body.code !== "000000")) continue;
      const items = body?.songResultData?.result;
      if (Array.isArray(items)) return items;
    } catch {
      if (signal?.aborted) return [];
      // Try next host.
    }
  }
  return [];
}

async function miguFetchTextFile(rawUrl, signal = null) {
  const safeUrl = sanitizeMiguFileUrl(rawUrl);
  if (!safeUrl || signal?.aborted) return "";
  try {
    const resp = await lyricsFetch(safeUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      redirect: "follow",
      timeoutMs: PROVIDER_TIMEOUT_MS,
      signal,
      followup: true,
    });
    if (!resp.ok) return "";
    return await resp.text();
  } catch {
    return "";
  }
}

export async function fetchMiguCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  if (!title || !artist || signal?.aborted) return null;

  const cleanTitle = stripParens(stripDashVersionTail(title)) || title;
  const simpTitle = toSimplified(cleanTitle);
  const simpArtist = toSimplified(artist);
  const terms = uniqueNonEmpty([
    `${simpArtist} ${simpTitle}`,
    simpTitle,
  ]).slice(0, 2);

  const localArtists = query.artists ?? [artist];
  const durationSecs = durationSecsOf(query);
  const primaryMatches = [];
  const aliasMatches = [];

  for (const term of terms) {
    if (signal?.aborted) return null;
    const items = await miguSearchSongs(term, signal);
    for (const item of items) {
      const name = String(item?.name ?? "").trim();
      const lyricUrl = sanitizeMiguFileUrl(item?.lyricUrl);
      const mrcUrl = sanitizeMiguFileUrl(item?.mrcurl);
      if (!name || (!lyricUrl && !mrcUrl)) continue;
      const candArtists = (item?.singers ?? []).map((s) => String(s?.name ?? "").trim()).filter(Boolean);
      const candAlbum = String(item?.albums?.[0]?.name ?? "").trim();
      const candDur = miguEstimateDurationSecs(item);
      if (!lyricSourceArtistMatches(candArtists, localArtists)) continue;
      if (versionTagsRejected(title, query.album, durationSecs, name, candAlbum, candDur)) continue;

      const entry = {
        id: String(item?.copyrightId ?? item?.id ?? "").trim(),
        name,
        candArtists,
        candAlbum,
        candDur,
        lyricUrl,
        trcUrl: sanitizeMiguFileUrl(item?.trcUrl),
        mrcUrl,
      };
      if (lyricTitleAccepted(name, title) && sourceDurationFits(durationSecs, candDur)) {
        primaryMatches.push(entry);
        continue;
      }
      if (
        durationSecs > 0 &&
        candDur > 0 &&
        Math.abs(candDur - durationSecs) / Math.max(candDur, durationSecs) <= 0.03
      ) {
        const aliases = [item?.songAliasName, item?.translateName]
          .flatMap((s) => String(s ?? "").split("、"))
          .map((s) => s.trim())
          .filter(Boolean);
        if (aliases.some((a) => normLoose(a) === normLoose(title))) {
          aliasMatches.push(entry);
        }
      }
    }
    if (primaryMatches.length) break;
  }

  const ordered = primaryMatches.length ? primaryMatches : aliasMatches;
  if (!ordered.length) return null;

  for (const picked of ordered.slice(0, 2)) {
    if (signal?.aborted) return null;
    const [rawLrc, rawTrc, rawMrc] = await Promise.all([
      picked.lyricUrl ? miguFetchTextFile(picked.lyricUrl, signal) : Promise.resolve(""),
      picked.trcUrl ? miguFetchTextFile(picked.trcUrl, signal) : Promise.resolve(""),
      picked.mrcUrl ? miguFetchTextFile(picked.mrcUrl, signal) : Promise.resolve(""),
    ]);

    const strippedLrc = rawLrc ? stripMiguMetaLines(decodeLyricEntities(normalizeLyricText(rawLrc))) : "";
    const strippedTrc = rawTrc ? stripMiguMetaLines(decodeLyricEntities(normalizeLyricText(rawTrc))) : "";
    const tr = strippedTrc && isTimedLRC(strippedTrc) ? strippedTrc : "";

    let mrcParsed = null;
    if (rawMrc) {
      const decMrc = decryptMiguMRC(rawMrc);
      if (decMrc) {
        mrcParsed = parseMiguMRCContent(decMrc, tr);
      }
    }

    let lrc = strippedLrc && isTimedLRC(strippedLrc) ? strippedLrc : "";
    let yrc = "";
    let hasWordTiming = false;
    let lines = [];

    if (mrcParsed?.hasWordTiming && mrcParsed.lines.length >= 3) {
      yrc = mrcParsed.yrc;
      hasWordTiming = true;
      const baseLrcForMap = lrc || mrcParsed.lrc;
      const yrcRaw = parseYRC(yrc);
      const attached = attachTrToYRCLines(yrcRaw, baseLrcForMap, tr);
      lines = attached.lines;
      lrc = attached.lrc || mrcParsed.lrc;
    } else if (lrc) {
      lines = parseLRC(lrc, tr);
    }

    if (!lrc || isInstrumentalPlaceholderLyric(lrc) || !isTimedLRC(lrc) || isCreditOnlyLRC(lrc)) continue;

    let candidate = {
      source: "migu",
      trackId: picked.id,
      title: picked.name,
      artist: picked.candArtists.join(" / "),
      album: picked.candAlbum,
      durationSecs: picked.candDur,
      lyrics: lrc,
      yrc,
      tr,
      trLang: tr ? "zh" : "",
      hasWordTiming,
      lines,
    };
    if (!candidate.tr) {
      candidate = adoptBakedTranslation(candidate, joinedArtists(query), title);
      if (candidate.tr) {
        candidate.lines = candidate.hasWordTiming && candidate.yrc
          ? parseYRC(candidate.yrc, candidate.tr)
          : parseLRC(candidate.lyrics, candidate.tr);
      }
    }
    return candidate;
  }
  return null;
}

// ============================================================================
// 8. Deezer (Anonymous JWT + ISRC fast path + GraphQL Search/Lyrics + silent CN breaker)
//    Ported from Yudaotor/lyrimuse deezer.go
// ============================================================================

const DEEZER_SEARCH_GQL = `query SearchTracks($query: String!, $first: Int!) {
  search(query: $query) {
    results {
      tracks(first: $first) {
        edges {
          node {
            id
            title
            duration
            isrc
            hasSynchronizedLyrics
            contributors(first: 1) { edges { node { ... on Artist { name } } } }
            album { displayTitle }
          }
        }
      }
    }
  }
}`;

const DEEZER_LYRICS_GQL = `query SynchronizedTrackLyrics($trackId: String!) {
  track(trackId: $trackId) {
    id
    lyrics {
      id
      text
      synchronizedLines {
        lrcTimestamp
        milliseconds
        line
        lineTranslated
      }
      synchronizedWordByWordLines {
        start
        end
        words {
          start
          end
          word
        }
      }
    }
  }
}`;

function noteDeezerSuccess() {
  deezerConsecutiveFails = 0;
  deezerCoolUntil = 0;
}

function noteDeezerTransportFailure() {
  deezerConsecutiveFails++;
  if (deezerConsecutiveFails >= DEEZER_BREAKER_THRESHOLD) {
    deezerCoolUntil = Date.now() + DEEZER_BREAKER_COOLDOWN_MS;
  }
}

function deezerDecodeJwtExpiryMs(jwt) {
  const parts = String(jwt ?? "").split(".");
  if (parts.length < 2) return 0;
  let b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4;
  if (pad) b64 += "=".repeat(4 - pad);
  try {
    const claims = JSON.parse(bytesToUtf8(base64ToBytes(b64)));
    const exp = Number(claims?.exp ?? 0);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function deezerClearJwt() {
  deezerJwt = "";
  deezerJwtExpiresAt = 0;
  deezerJwtFailedAt = 0;
}

async function deezerEnsureJwt(signal = null) {
  const now = Date.now();
  if (deezerJwt && now < deezerJwtExpiresAt) {
    return { jwt: deezerJwt, transportFailed: false };
  }
  if (deezerJwtFailedAt && now - deezerJwtFailedAt < DEEZER_JWT_FAIL_COOLDOWN_MS) {
    return { jwt: "", transportFailed: false };
  }
  if (signal?.aborted) {
    return { jwt: "", transportFailed: false };
  }
  if (!deezerJwtInflight) {
    deezerJwtInflight = (async () => {
      try {
        const resp = await lyricsFetch(DEEZER_AUTH_URL, {
          headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
          redirect: "follow",
          timeoutMs: DEEZER_TIMEOUT_MS,
          signal,
        });
        if (!resp.ok) {
          deezerJwtFailedAt = Date.now();
          return { jwt: "", transportFailed: false };
        }
        const body = await resp.json().catch(() => null);
        const token = String(body?.jwt ?? "").trim();
        if (!token) {
          deezerJwtFailedAt = Date.now();
          return { jwt: "", transportFailed: false };
        }
        const expMs = deezerDecodeJwtExpiryMs(token);
        deezerJwt = token;
        deezerJwtExpiresAt = expMs > 0
          ? expMs - DEEZER_JWT_RENEW_MARGIN_MS
          : Date.now() + DEEZER_JWT_FALLBACK_TTL_MS;
        deezerJwtFailedAt = 0;
        noteDeezerSuccess();
        return { jwt: token, transportFailed: false };
      } catch {
        return { jwt: "", transportFailed: !signal?.aborted };
      } finally {
        deezerJwtInflight = null;
      }
    })();
  }
  return deezerJwtInflight;
}

function deezerSearchAcceptLanguage(text) {
  const s = String(text ?? "");
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s)) return "ja-JP";
  if (/\p{Script=Hangul}/u.test(s)) return "ko-KR";
  if (containsHan(s)) return "zh-CN";
  return "en-US";
}

async function deezerPipeQuery(operationName, queryDoc, variables, acceptLang, roundState, signal = null) {
  const payload = JSON.stringify({ operationName, variables, query: queryDoc });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return null;
    const auth = await deezerEnsureJwt(signal);
    if (!auth.jwt) {
      if (auth.transportFailed && !signal?.aborted) roundState.transportFailed = true;
      return null;
    }
    const headers = {
      "User-Agent": "Mozilla/5.0",
      "Content-Type": "application/json",
      Authorization: `Bearer ${auth.jwt}`,
    };
    if (acceptLang) headers["Accept-Language"] = acceptLang;
    let resp;
    try {
      resp = await lyricsFetch(DEEZER_PIPE_URL, {
        method: "POST",
        headers,
        body: payload,
        redirect: "follow",
        timeoutMs: DEEZER_TIMEOUT_MS,
        signal,
        followup: true,
      });
    } catch {
      if (!signal?.aborted) roundState.transportFailed = true;
      return null;
    }
    if (resp.status === 401 && attempt === 0) {
      deezerClearJwt();
      continue;
    }
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    if (!body || typeof body !== "object") return null;
    const errStr = body.errors ? JSON.stringify(body.errors) : "";
    if (errStr && (errStr.includes("JwtTokenExpiredError") || errStr.includes("JwtTokenMissingError"))) {
      if (attempt === 0) {
        deezerClearJwt();
        continue;
      }
      return null;
    }
    noteDeezerSuccess();
    return { data: body.data ?? null, errors: errStr };
  }
  return null;
}

async function deezerLookupByISRC(isrc, roundState, signal = null) {
  if (!isrc || signal?.aborted) return null;
  try {
    const resp = await lyricsFetch(`${DEEZER_TRACK_API}/isrc:${encodeURIComponent(isrc)}`, {
      headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
      redirect: "follow",
      timeoutMs: DEEZER_TIMEOUT_MS,
      signal,
    });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => null);
    noteDeezerSuccess();
    if (!body || body.error || !body.id) return null;
    return {
      id: String(body.id),
      title: String(body.title ?? "").trim(),
      artist: String(body.artist?.name ?? "").trim(),
      album: String(body.album?.title ?? "").trim(),
      durationSecs: Number(body.duration ?? 0) || 0,
      isrc: String(body.isrc ?? isrc).trim().toUpperCase(),
      hasSync: true,
    };
  } catch {
    if (!signal?.aborted) roundState.transportFailed = true;
    return null;
  }
}

function deezerMatchSyncLine(wordLine, syncLines, used) {
  const wt = normLoose((wordLine?.words ?? []).map((w) => w?.word ?? "").join(" "));
  if (!wt) return -1;
  for (let i = 0; i < syncLines.length; i++) {
    if (used?.[i]) continue;
    const rt = normLoose(syncLines[i]?.line ?? "");
    if (!rt) continue;
    const dist = Math.abs((Number(syncLines[i]?.milliseconds) || 0) - (Number(wordLine?.start) || 0));
    if (dist <= 1500 && (rt.includes(wt) || wt.includes(rt))) return i;
  }
  return -1;
}

function deezerWordTrackAgrees(wordLines, syncLines) {
  if (!Array.isArray(wordLines) || !wordLines.length || !Array.isArray(syncLines) || !syncLines.length) {
    return false;
  }
  let agree = 0;
  for (const w of wordLines) {
    if (deezerMatchSyncLine(w, syncLines, null) >= 0) agree++;
  }
  return agree >= wordLines.length * 0.8;
}

function deezerBuildYRC(wordLines) {
  const rows = [];
  for (const l of wordLines ?? []) {
    const start = Number(l?.start);
    const end = Number(l?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const words = (l?.words ?? []).filter(
      (w) => String(w?.word ?? "").trim() && Number.isFinite(w?.start) && Number.isFinite(w?.end) && w.end >= w.start,
    );
    if (!words.length) continue;
    let row = `[${Math.round(start)},${Math.round(end - start)}]`;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const text = String(w.word).trim() + (i < words.length - 1 ? " " : "");
      row += `(${Math.round(w.start)},${Math.round(w.end - w.start)},0)${text}`;
    }
    rows.push(row);
  }
  return yrcMergeWhitespaceTokens(rows.join("\n"));
}

function deezerBuildLRC(syncLines) {
  const rows = [];
  for (const l of syncLines ?? []) {
    const ts = String(l?.lrcTimestamp ?? "").trim();
    const text = decodeLyricEntities(String(l?.line ?? "").trim());
    if (!ts || !text) continue;
    rows.push(`${ts}${text}`);
  }
  return normalizeLyricText(rows.join("\n"));
}

function deezerBuildTranslation(syncLines, agreedWords, targetLang) {
  if (!targetLang) return "";
  const allowedScripts = targetScripts(targetLang);
  if (!allowedScripts.length) return "";
  const trRows = [];
  const allTr = [];
  const cleanPair = (l) => {
    const orig = String(l?.line ?? "").trim();
    const tr = decodeLyricEntities(String(l?.lineTranslated ?? "").trim());
    if (!orig || !tr || tr.toLowerCase() === orig.toLowerCase()) return "";
    return tr;
  };
  if (agreedWords.length) {
    const used = new Array(syncLines.length).fill(false);
    for (const w of agreedWords) {
      const idx = deezerMatchSyncLine(w, syncLines, used);
      if (idx < 0) continue;
      used[idx] = true;
      const tr = cleanPair(syncLines[idx]);
      if (tr) {
        trRows.push(`${formatLRCTime(w.start)}${tr}`);
        allTr.push(tr);
      }
    }
  } else {
    for (const l of syncLines ?? []) {
      const ts = String(l?.lrcTimestamp ?? "").trim();
      const tr = cleanPair(l);
      if (ts && tr) {
        trRows.push(`${ts}${tr}`);
        allTr.push(tr);
      }
    }
  }
  if (!trRows.length) return "";
  const dom = translationScript(allTr.join("\n"));
  if (!dom || !allowedScripts.includes(dom)) return "";
  const trLrc = normalizeLyricText(trRows.join("\n"));
  return isTimedLRC(trLrc) ? trLrc : "";
}

async function deezerFetchTrackLyrics(track, targetLang, roundState, signal = null) {
  const acceptLang = translationApiLangCode(targetLang) || "zh-CN";
  const res = await deezerPipeQuery(
    "SynchronizedTrackLyrics",
    DEEZER_LYRICS_GQL,
    { trackId: String(track.id) },
    acceptLang,
    roundState,
    signal,
  );
  if (!res?.data) return null;
  if (res.errors && (res.errors.includes("LyricsNotFoundError") || res.errors.includes("Lyrics does not exists"))) {
    return null;
  }
  const ly = res.data?.track?.lyrics;
  if (!ly) return null;
  const syncLines = Array.isArray(ly.synchronizedLines) ? ly.synchronizedLines : [];
  const wordLines = Array.isArray(ly.synchronizedWordByWordLines) ? ly.synchronizedWordByWordLines : [];
  const agreedWords = deezerWordTrackAgrees(wordLines, syncLines) ? wordLines : [];
  const yrc = agreedWords.length ? deezerBuildYRC(agreedWords) : "";
  const lrc = deezerBuildLRC(syncLines);
  if (!lrc || !isTimedLRC(lrc) || isCreditOnlyLRC(lrc) || isInstrumentalPlaceholderLyric(lrc)) return null;

  const tr = deezerBuildTranslation(syncLines, agreedWords, targetLang);
  const yrcLines = yrc ? parseYRC(yrc, tr) : [];
  const hasWordTiming = yrcLines.length >= 3;
  return {
    source: "deezer",
    trackId: String(track.id),
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationSecs: track.durationSecs,
    lyrics: hasWordTiming ? linesToLRC(yrcLines) : lrc,
    yrc: hasWordTiming ? yrc : "",
    tr,
    trLang: tr ? targetLang : "",
    hasWordTiming,
    lines: hasWordTiming ? yrcLines : parseLRC(lrc, tr),
  };
}

export async function fetchDeezerCandidate(query, { targetLang = "zh", signal = null } = {}) {
  if (Date.now() < deezerCoolUntil || signal?.aborted) return null;
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  const isrc = String(query.isrc ?? "").trim().toUpperCase();
  if (!title || (!artist && !isrc)) return null;

  const roundState = { transportFailed: false };
  try {
    const auth = await deezerEnsureJwt(signal);
    if (!auth.jwt) {
      if (auth.transportFailed && !signal?.aborted) roundState.transportFailed = true;
      return null;
    }

    const durationSecs = durationSecsOf(query);
    const triedIds = new Set();

    // Fast path: direct ISRC lookup bypasses title localization mismatches.
    if (/^[A-Z]{2}[A-Z0-9]{10}$/.test(isrc)) {
      const direct = await deezerLookupByISRC(isrc, roundState, signal);
      if (direct && sourceDurationFits(durationSecs, direct.durationSecs)) {
        triedIds.add(direct.id);
        const cand = await deezerFetchTrackLyrics(direct, targetLang, roundState, signal);
        if (cand) return cand;
      }
      if (roundState.transportFailed || signal?.aborted) return null;
    }

    if (!artist || signal?.aborted) return null;
    const cleanTitle = stripParens(stripDashVersionTail(title)) || title;
    const q = `${artist} ${cleanTitle}`.trim();
    const searchRes = await deezerPipeQuery(
      "SearchTracks",
      DEEZER_SEARCH_GQL,
      { query: q, first: 10 },
      deezerSearchAcceptLanguage(q),
      roundState,
      signal,
    );
    const edges = searchRes?.data?.search?.results?.tracks?.edges ?? [];
    if (!Array.isArray(edges) || !edges.length) return null;

    const localArtists = query.artists ?? [artist];
    const ranked = [];
    for (const edge of edges) {
      const n = edge?.node;
      const id = String(n?.id ?? "").trim();
      const candTitle = String(n?.title ?? "").trim();
      if (!id || !candTitle || triedIds.has(id) || !n.hasSynchronizedLyrics) continue;
      const candArtist = String(n?.contributors?.edges?.[0]?.node?.name ?? "").trim();
      const candAlbum = String(n?.album?.displayTitle ?? "").trim();
      const candDur = Number(n?.duration ?? 0) || 0;
      const candIsrc = String(n?.isrc ?? "").trim().toUpperCase();
      const isrcMatch = Boolean(isrc && candIsrc && candIsrc === isrc && sourceDurationFits(durationSecs, candDur));
      if (!isrcMatch) {
        if (!lyricTitleAccepted(candTitle, title)) continue;
        if (!lyricSourceArtistMatches(candArtist, localArtists)) continue;
        if (versionTagsRejected(title, query.album, durationSecs, candTitle, candAlbum, candDur)) continue;
        if (!sourceDurationFits(durationSecs, candDur)) continue;
      }
      let score = isrcMatch ? 1000 : 100;
      if (durationSecs > 0 && candDur > 0) {
        score += Math.round((1 - Math.abs(candDur - durationSecs) / Math.max(candDur, durationSecs)) * 50);
      }
      score += albumMatchScore(candAlbum, query.album);
      ranked.push({
        id,
        title: candTitle,
        artist: candArtist,
        album: candAlbum,
        durationSecs: candDur,
        score,
      });
    }
    ranked.sort((a, b) => b.score - a.score);
    for (const picked of ranked.slice(0, 2)) {
      if (roundState.transportFailed || signal?.aborted) break;
      const cand = await deezerFetchTrackLyrics(picked, targetLang, roundState, signal);
      if (cand) return cand;
    }
    return null;
  } finally {
    // Never count proactive round-abort cancellation as a Deezer transport failure!
    if (roundState.transportFailed && !signal?.aborted) {
      noteDeezerTransportFailure();
    }
  }
}

// ============================================================================
// 9. LRCLIB (lrclib.net /api/get + /api/search with strict selection)
// ============================================================================

async function lrclibRequest(url, signal = null) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) return null;
    try {
      const resp = await lyricsFetch(url, {
        headers: { "User-Agent": LRCLIB_UA, Accept: "application/json" },
        redirect: "follow",
        timeoutMs: PROVIDER_TIMEOUT_MS,
        signal,
      });
      if (resp.status === 404) return null;
      if ((resp.status === 503 || resp.status === 429) && attempt === 0) {
        const retryAfter = Number.parseFloat(resp.headers?.get?.("retry-after") ?? "");
        if (Number.isFinite(retryAfter) && retryAfter > 0 && retryAfter <= 1.5 && !signal?.aborted) {
          await new Promise((r) => setTimeout(r, Math.round(retryAfter * 1000)));
          continue;
        }
        return null;
      }
      if (!resp.ok) return null;
      return await resp.json().catch(() => null);
    } catch {
      return null;
    }
  }
  return null;
}

function lrclibToCandidate(entry) {
  if (!entry || entry.instrumental) return null;
  const synced = decodeLyricEntities(normalizeLyricText(entry.syncedLyrics ?? ""));
  if (!synced || !isTimedLRC(synced) || isCreditOnlyLRC(synced)) return null;
  return {
    source: "lrclib",
    title: String(entry.trackName ?? ""),
    artist: String(entry.artistName ?? ""),
    album: String(entry.albumName ?? ""),
    durationSecs: Number(entry.duration ?? 0) || 0,
    lyrics: synced,
    tr: "",
    trLang: "",
    hasWordTiming: false,
    lines: parseLRC(synced),
  };
}

export async function fetchLRCLIBCandidate(query, { signal = null } = {}) {
  const title = String(query.title ?? "").trim();
  const artist = primaryArtist(query);
  const album = String(query.album ?? "").trim();
  const durationSecs = durationSecsOf(query);
  if (!title || signal?.aborted) return null;

  if (artist) {
    const p1 = new URLSearchParams({ artist_name: artist, track_name: title });
    if (album) p1.set("album_name", album);
    if (durationSecs > 0) p1.set("duration", String(Math.round(durationSecs)));
    const r1 = lrclibToCandidate(await lrclibRequest(`https://lrclib.net/api/get?${p1}`, signal));
    if (r1 && sourceDurationFits(durationSecs, r1.durationSecs)) return r1;
    if (signal?.aborted) return null;
  }

  const cleanTitle = stripParens(stripDashVersionTail(title)) || title;
  const p3 = new URLSearchParams({ track_name: cleanTitle });
  if (artist) p3.set("artist_name", artist);
  const results = await lrclibRequest(`https://lrclib.net/api/search?${p3}`, signal);
  if (!Array.isArray(results) || !results.length) return null;

  const localArtists = query.artists ?? (artist ? [artist] : []);
  const scored = [];
  for (const item of results) {
    const cand = lrclibToCandidate(item);
    if (!cand) continue;
    if (!lyricTitleAccepted(cand.title, title)) continue;
    if (!lyricSourceArtistMatches(cand.artist, localArtists)) continue;
    if (versionTagsRejected(title, album, durationSecs, cand.title, cand.album, cand.durationSecs)) continue;
    if (!sourceDurationFits(durationSecs, cand.durationSecs)) continue;
    let score = normLoose(cand.title) === normLoose(title) ? 60 : 35;
    score += albumMatchScore(cand.album, album);
    if (durationSecs > 0 && cand.durationSecs > 0) {
      score += Math.round((1 - Math.abs(cand.durationSecs - durationSecs) / Math.max(cand.durationSecs, durationSecs)) * 40);
    }
    scored.push({ cand, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.cand ?? null;
}

// ============================================================================
// 7. 4-Tier Auto Machine Translation Fallback
//    1) macOS on-device Apple Translation (bin/amtranslate, offline, ported from Lyrimuse)
//    2) Microsoft Edge Translator (edge.microsoft.com, direct CN connectivity, no key)
//    3) Google Translate (translate.googleapis.com, dict-chrome-ex POST)
//    4) MyMemory (api.mymemory.translated.net, random RFC 2606 de= email)
// ============================================================================

export function translationApiLangCode(lang) {
  const b = baseLang(lang);
  if (!b) return "";
  if (b === "zh") return isTraditionalChineseTag(lang) ? "zh-TW" : "zh-CN";
  return b;
}

export function appleAndEdgeLangCode(lang) {
  const b = baseLang(lang);
  if (!b) return "";
  if (b === "zh") return isTraditionalChineseTag(lang) ? "zh-Hant" : "zh-Hans";
  return b;
}

function utf8ByteLength(s) {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

function chunkLinesByLimit(lines, maxUnits, measure, maxItems = Infinity) {
  const chunks = [];
  let cur = [];
  let curSize = 0;
  for (const line of lines) {
    const size = measure(line) + (cur.length ? 1 : 0);
    if (cur.length && (curSize + size > maxUnits || cur.length >= maxItems)) {
      chunks.push(cur);
      cur = [line];
      curSize = measure(line);
    } else {
      cur.push(line);
      curSize += size;
    }
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

function translationScriptOf(text) {
  const s = String(text ?? "");
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(s)) return "ja";
  if (/\p{Script=Hangul}/u.test(s)) return "ko";
  if (/\p{Script=Han}/u.test(s)) return "han";
  if (/\p{Script=Cyrillic}/u.test(s)) return "cyrillic";
  if (/\p{Script=Arabic}/u.test(s)) return "arabic";
  if (/\p{Script=Thai}/u.test(s)) return "thai";
  if (/\p{Script=Latin}/u.test(s)) return "latin";
  return "other";
}

function groupTextsByScript(texts) {
  const groups = [];
  const byScript = new Map();
  for (let i = 0; i < texts.length; i++) {
    const script = translationScriptOf(texts[i]);
    let idx = byScript.get(script);
    if (idx === undefined) {
      idx = groups.length;
      byScript.set(script, idx);
      groups.push({ script, indices: [] });
    }
    groups[idx].indices.push(i);
  }
  return groups;
}

function onDeviceHelperCommand() {
  if (typeof host?.spawn !== "function" || host?.platform !== "darwin") return "";
  if (!isTranslatePlatformBundled(host.platform, host.arch)) return "";
  if (host.arch === "arm64") return "bin/amtranslate";
  if (host.arch === "amd64" || host.arch === "x64" || host.arch === "x86_64") {
    return "bin/amtranslate-macos-x64";
  }
  return "";
}

async function spawnOnDeviceHelper(command) {
  try {
    return host.spawn(command, []);
  } catch (cause) {
    if (!host?.dir?.startsWith("/") || cause?.message !== `spawn: ${command} was not found`) {
      throw cause;
    }
    const repair = host.spawn("/bin/chmod", ["u+x", `${host.dir}/${command}`]);
    let repairTimer;
    try {
      const code = await Promise.race([
        repair.wait(),
        new Promise((resolve) => {
          repairTimer = setTimeout(() => resolve(null), 3000);
        }),
      ]);
      if (code !== 0) throw cause;
    } finally {
      clearTimeout(repairTimer);
    }
    return host.spawn(command, []);
  }
}

async function acquireOnDeviceLock() {
  if (onDeviceBusy) {
    await new Promise((resolve) => onDeviceWaiters.push(resolve));
  }
  onDeviceBusy = true;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    onDeviceBusy = false;
    const next = onDeviceWaiters.shift();
    if (next) next();
  };
}

export function canHedgeOnDeviceTranslate(targetLang) {
  const now = Date.now();
  return Boolean(
    appleAndEdgeLangCode(targetLang) &&
    onDeviceHelperCommand() &&
    !onDeviceBusy &&
    now >= onDeviceDisabledUntil &&
    now >= onDeviceTimeoutCoolUntil,
  );
}

async function runOnDeviceTranslateGroup(appleTarget, batch, { timeoutMs = ON_DEVICE_TRANSLATE_TIMEOUT_MS, cancelRef = null } = {}) {
  const command = onDeviceHelperCommand();
  const now = Date.now();
  if (!command || !batch.length || now < onDeviceDisabledUntil || now < onDeviceTimeoutCoolUntil) {
    return { lines: null, source: "", reason: "unavailable", disableAll: false };
  }
  if (cancelRef?.cancelled) {
    return { lines: null, source: "", reason: "cancelled", disableAll: false };
  }
  const effectiveTimeout = Math.max(300, Math.min(ON_DEVICE_TRANSLATE_TIMEOUT_MS, Math.round(timeoutMs)));
  let child;
  try {
    child = await spawnOnDeviceHelper(command);
  } catch {
    return { lines: null, source: "", reason: "spawn-failed", disableAll: true };
  }
  let killed = false;
  const killOnce = () => {
    if (killed) return;
    killed = true;
    try { child.kill(); } catch { /* ignore */ }
  };
  let resolveCancelled;
  const cancelledPromise = new Promise((resolve) => {
    resolveCancelled = resolve;
  });
  if (cancelRef) {
    cancelRef.kill = () => {
      killOnce();
      resolveCancelled?.("__CANCELLED__");
    };
    if (cancelRef.cancelled) {
      cancelRef.kill();
      return { lines: null, source: "", reason: "cancelled", disableAll: false };
    }
  }
  let timer;
  try {
    child.write(`${JSON.stringify({ target: appleTarget, lines: batch })}\n`);
    child.closeStdin();
    const rawLine = await Promise.race([
      child.readLine(),
      cancelledPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), effectiveTimeout);
      }),
    ]);
    clearTimeout(timer);
    if (cancelRef?.cancelled || rawLine === "__CANCELLED__") {
      killOnce();
      return { lines: null, source: "", reason: "cancelled", disableAll: false };
    }
    if (rawLine === null) {
      killOnce();
      return { lines: null, source: "", reason: "timeout", disableAll: false };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      return { lines: null, source: "", reason: "bad-json", disableAll: false };
    }
    const source = String(parsed?.source ?? "").trim();
    if (parsed?.ok && Array.isArray(parsed.lines) && parsed.lines.length === batch.length) {
      return { lines: parsed.lines.map((s) => String(s ?? "")), source, reason: "ok", disableAll: false };
    }
    const reason = String(parsed?.reason ?? "failed");
    const disableAll = reason === "needs-macos-15" || reason === "no-translation-framework";
    return { lines: null, source, reason, disableAll };
  } catch {
    killOnce();
    return { lines: null, source: "", reason: cancelRef?.cancelled ? "cancelled" : "exec-error", disableAll: false };
  } finally {
    clearTimeout(timer);
    if (cancelRef) cancelRef.kill = null;
  }
}

async function translateOnDeviceByScript(texts, targetLang, { deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS, cancelRef = null } = {}) {
  const appleTarget = appleAndEdgeLangCode(targetLang);
  const out = new Array(texts.length).fill("");
  const now = Date.now();
  if (
    !appleTarget ||
    !onDeviceHelperCommand() ||
    now < onDeviceDisabledUntil ||
    now < onDeviceTimeoutCoolUntil ||
    cancelRef?.cancelled
  ) {
    return { out, used: false, pending: texts.map((_, i) => i) };
  }

  const release = await acquireOnDeviceLock();
  let used = false;
  const pending = [];
  try {
    for (const group of groupTextsByScript(texts)) {
      const remaining = deadlineAt - Date.now();
      if (cancelRef?.cancelled || remaining < 300 || Date.now() < onDeviceDisabledUntil || Date.now() < onDeviceTimeoutCoolUntil) {
        pending.push(...group.indices);
        continue;
      }
      // Deterministic non-Latin scripts map 1:1 to a source language code (ja/ko/etc.).
      // Never pre-skip coarse "latin" so a misdetected language like "hu" never blocks English!
      const deterministicKey = group.script !== "latin" ? `${group.script}|${appleTarget}` : "";
      if (deterministicKey && Date.now() < (onDeviceSkipUntil.get(deterministicKey) ?? 0)) {
        pending.push(...group.indices);
        continue;
      }
      const batch = group.indices.map((i) => texts[i]);
      const res = await runOnDeviceTranslateGroup(appleTarget, batch, { timeoutMs: remaining, cancelRef });
      if (res.reason === "cancelled") {
        pending.push(...group.indices);
        continue;
      }
      if (res.disableAll) {
        onDeviceDisabledUntil = Date.now() + ON_DEVICE_SKIP_COOLDOWN_MS;
        pending.push(...group.indices);
        continue;
      }
      if (Array.isArray(res.lines) && res.lines.length === batch.length) {
        onDeviceTimeoutStreak = 0;
        let okCount = 0;
        for (let j = 0; j < batch.length; j++) {
          if (lineTranslated(batch[j], res.lines[j], targetLang)) okCount++;
        }
        if (okCount > 0 && okCount * 3 >= batch.length) {
          for (let j = 0; j < group.indices.length; j++) {
            const got = res.lines[j];
            if (lineTranslated(batch[j], got, targetLang)) {
              out[group.indices[j]] = got;
            }
          }
          used = true;
          continue;
        }
      }
      if (res.reason === "timeout") {
        onDeviceTimeoutStreak++;
        if (onDeviceTimeoutStreak >= 2) {
          onDeviceTimeoutCoolUntil = Date.now() + ON_DEVICE_TIMEOUT_COOLDOWN_MS;
          onDeviceTimeoutStreak = 0;
        }
      } else if (
        res.reason === "notInstalled" ||
        res.reason === "supported" ||
        res.reason === "unsupported"
      ) {
        // Key cooldown by concrete detected language (e.g. "hu|zh-Hans", "fr|zh-Hans"), never coarse "latin".
        const concreteSrc = baseLang(res.source);
        if (concreteSrc) {
          onDeviceSkipUntil.set(`${concreteSrc}|${appleTarget}`, Date.now() + ON_DEVICE_SKIP_COOLDOWN_MS);
        } else if (deterministicKey) {
          onDeviceSkipUntil.set(deterministicKey, Date.now() + ON_DEVICE_SKIP_COOLDOWN_MS);
        }
      }
      pending.push(...group.indices);
    }
  } finally {
    release();
  }
  pending.sort((a, b) => a - b);
  return { out, used, pending };
}

function noteEdgeFailure(isRateLimit = false) {
  if (isRateLimit) {
    edgeFailStreak = 3;
    edgeTranslateCoolUntil = Date.now() + ONLINE_COOLDOWN_LONG_MS;
    return;
  }
  edgeFailStreak++;
  if (edgeFailStreak >= 3) {
    edgeTranslateCoolUntil = Date.now() + ONLINE_COOLDOWN_LONG_MS;
  } else if (edgeFailStreak === 2) {
    edgeTranslateCoolUntil = Date.now() + ONLINE_COOLDOWN_SHORT_MS;
  }
}

function noteGoogleFailure(isRateLimit = false) {
  if (isRateLimit) {
    googleFailStreak = 3;
    googleTranslateCoolUntil = Date.now() + ONLINE_COOLDOWN_LONG_MS;
    return;
  }
  googleFailStreak++;
  if (googleFailStreak >= 3) {
    googleTranslateCoolUntil = Date.now() + ONLINE_COOLDOWN_LONG_MS;
  } else if (googleFailStreak === 2) {
    googleTranslateCoolUntil = Date.now() + ONLINE_COOLDOWN_SHORT_MS;
  }
}

async function runChunkPool(chunks, concurrency, worker) {
  const results = new Array(chunks.length);
  let nextIdx = 0;
  let aborted = false;
  const runners = Array.from({ length: Math.min(concurrency, chunks.length) }, async () => {
    while (!aborted) {
      const idx = nextIdx++;
      if (idx >= chunks.length) break;
      const res = await worker(chunks[idx], idx);
      if (res === null) {
        aborted = true;
        return;
      }
      results[idx] = res;
    }
  });
  await Promise.all(runners);
  return aborted ? null : results;
}

async function edgeTranslateLines(texts, edgeTargetCode, deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS, signal = null) {
  const remaining0 = deadlineAt - Date.now();
  if (!texts.length || !edgeTargetCode || signal?.aborted || Date.now() < edgeTranslateCoolUntil || remaining0 < 300) {
    return null;
  }
  const chunks = chunkLinesByLimit(texts, EDGE_TRANSLATE_MAX_CHARS, (s) => s.length, EDGE_TRANSLATE_MAX_LINES);
  if (chunks.length > EDGE_TRANSLATE_MAX_CHUNKS) return null;

  let failed = false;
  let rateLimited = false;
  const chunkResults = await runChunkPool(chunks, EDGE_TRANSLATE_CONCURRENCY, async (chunk) => {
    const remaining = deadlineAt - Date.now();
    if (signal?.aborted || remaining < 200) {
      failed = true;
      return null;
    }
    const qs = new URLSearchParams({
      from: "",
      to: edgeTargetCode,
      isEnterpriseClient: "false",
    });
    let resp;
    try {
      resp = await lyricsFetch(`${EDGE_TRANSLATE_ENDPOINT}?${qs}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": EDGE_UA,
        },
        body: JSON.stringify(chunk),
        redirect: "follow",
        timeoutMs: Math.min(EDGE_TRANSLATE_TIMEOUT_MS, remaining),
        signal,
        followup: true,
      });
    } catch {
      failed = true;
      return null;
    }
    if (!resp.ok) {
      failed = true;
      if (resp.status === 429) rateLimited = true;
      return null;
    }
    let body;
    try {
      body = await resp.json();
    } catch {
      failed = true;
      return null;
    }
    if (!Array.isArray(body) || body.length !== chunk.length) {
      failed = true;
      return null;
    }
    return body.map((item) => String(item?.translations?.[0]?.text ?? ""));
  });

  if (!chunkResults || failed) {
    if (!signal?.aborted) noteEdgeFailure(rateLimited);
    return null;
  }
  edgeFailStreak = 0;
  edgeTranslateCoolUntil = 0;
  return chunkResults.flat();
}

function parseGoogleTranslateResponse(body) {
  if (!Array.isArray(body) || !Array.isArray(body[0])) {
    throw new Error("unexpected google translate shape");
  }
  let joined = "";
  for (const seg of body[0]) {
    if (Array.isArray(seg) && typeof seg[0] === "string") {
      joined += seg[0];
    }
  }
  return joined;
}

async function googleTranslateLines(texts, targetCode, deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS, signal = null) {
  const remaining0 = deadlineAt - Date.now();
  if (!texts.length || !targetCode || signal?.aborted || Date.now() < googleTranslateCoolUntil || remaining0 < 300) {
    return null;
  }
  const chunks = chunkLinesByLimit(texts, GOOGLE_TRANSLATE_MAX_CHUNK_BYTES, utf8ByteLength);
  if (chunks.length > GOOGLE_TRANSLATE_MAX_CHUNKS) return null;

  const out = [];
  for (const chunk of chunks) {
    const remaining = deadlineAt - Date.now();
    if (signal?.aborted || remaining < 200) {
      if (!signal?.aborted) noteGoogleFailure(false);
      return null;
    }
    const qs = new URLSearchParams({
      client: "dict-chrome-ex",
      sl: "auto",
      tl: targetCode,
      dt: "t",
    });
    const form = new URLSearchParams({ q: chunk.join("\n") });
    let resp;
    try {
      resp = await lyricsFetch(`${GOOGLE_TRANSLATE_ENDPOINT}?${qs}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
          "User-Agent": BROWSER_UA,
        },
        body: form.toString(),
        redirect: "follow",
        timeoutMs: Math.min(GOOGLE_TRANSLATE_TIMEOUT_MS, remaining),
        signal,
        followup: true,
      });
    } catch {
      if (!signal?.aborted) noteGoogleFailure(false);
      return null;
    }
    if (!resp.ok) {
      noteGoogleFailure(resp.status === 429);
      return null;
    }
    let text;
    try {
      text = parseGoogleTranslateResponse(await resp.json());
    } catch {
      noteGoogleFailure(false);
      return null;
    }
    const split = text ? text.split("\n") : [];
    if (split.length !== chunk.length) {
      out.push(...chunk.map(() => ""));
    } else {
      out.push(...split);
    }
  }
  googleFailStreak = 0;
  googleTranslateCoolUntil = 0;
  return out;
}

function randomTranslateEmail() {
  const token = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0") +
    Date.now().toString(16).slice(-6);
  return `ypm-${token}@example.com`;
}

async function myMemoryTranslateLines(texts, targetCode, deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS, signal = null) {
  const remaining0 = deadlineAt - Date.now();
  if (!texts.length || !targetCode || signal?.aborted || Date.now() < myMemoryPausedUntil || remaining0 < MYMEMORY_TRANSLATE_TIMEOUT_MS) {
    return null;
  }
  const chunks = chunkLinesByLimit(texts, MYMEMORY_MAX_CHUNK_CHARS, (s) => s.length);
  if (chunks.length > MYMEMORY_MAX_CHUNKS) return null;

  const chunkResults = await runChunkPool(chunks, MYMEMORY_TRANSLATE_CONCURRENCY, async (chunk) => {
    const remaining = deadlineAt - Date.now();
    if (signal?.aborted || remaining < 300) return null;
    const qs = new URLSearchParams({
      q: chunk.join("\n"),
      langpair: `autodetect|${targetCode}`,
      de: randomTranslateEmail(),
    });
    let resp;
    try {
      resp = await lyricsFetch(`${MYMEMORY_ENDPOINT}?${qs}`, {
        headers: { "User-Agent": BROWSER_UA, Accept: "application/json" },
        redirect: "follow",
        timeoutMs: Math.min(MYMEMORY_TRANSLATE_TIMEOUT_MS, remaining),
        signal,
        keepErrorBody: true,
        followup: true,
      });
    } catch {
      return null;
    }
    const body = await resp.json().catch(() => null);
    const details = String(body?.responseDetails ?? "").toUpperCase();
    if (body?.quotaFinished || resp.status === 429 || details.includes(MYMEMORY_QUOTA_SENTINEL)) {
      myMemoryPausedUntil = Date.now() + MYMEMORY_QUOTA_PAUSE_MS;
      return null;
    }
    if (!resp.ok) return null;
    const translated = String(body?.responseData?.translatedText ?? "");
    if (!translated || translated.toUpperCase().includes(MYMEMORY_SAME_LANG_SENTINEL)) {
      return chunk.map(() => "");
    }
    const split = translated.split("\n");
    return split.length === chunk.length ? split : chunk.map(() => "");
  });
  return chunkResults ? chunkResults.flat() : null;
}

function stampInSkipList(startMs, skipStamps, slackMs = 150) {
  if (!Array.isArray(skipStamps) || !skipStamps.length) return false;
  for (const ms of skipStamps) {
    if (Math.abs(ms - startMs) <= slackMs) return true;
  }
  return false;
}

export function extractTranslatableWork(lines, targetLang, { partialFill = false, skipStamps = null, sourceLang = "" } = {}) {
  const pseudoLrc = lines.map((l) => `${formatLRCTime(l.start)}${l.text}`).join("\n");
  const speakers = lyricSpeakerLabels(pseudoLrc);
  const effectiveSource = inferLyricsSourceLang(pseudoLrc, sourceLang);

  const workIndices = [];
  const workTexts = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const text = String(line.text ?? "").trim();
    if (!text || isNonTranslatableLyricLine(text, { index: i, startMs: line.start, lines, speakers })) continue;
    const split = lyricSplitLabel(text);
    const sung = split && speakers.has(split.label) ? split.rest : text;
    if (!sung || !lineNeedsTranslation(sung, targetLang, { sourceLang: effectiveSource })) continue;
    // In partialFill mode, preserve existing valid translations AND skip N:1 borrow-group
    // continuation sub-lines (already translated in their group's leading line).
    // In full-translation mode (partialFill === false), NEVER skip lines carrying stale
    // wrong-language translations (e.g. NetEase zh when targetLang is en/ja/fr)!
    if (partialFill) {
      if (line.translation && lineTranslated(sung, line.translation, targetLang)) continue;
      if (stampInSkipList(Number(line.start) || 0, skipStamps)) continue;
    }
    workIndices.push(i);
    workTexts.push(sung);
  }
  const uniqueTexts = [];
  const textToUniqueIdx = new Map();
  const workToUnique = [];
  for (const t of workTexts) {
    if (!textToUniqueIdx.has(t)) {
      textToUniqueIdx.set(t, uniqueTexts.length);
      uniqueTexts.push(t);
    }
    workToUnique.push(textToUniqueIdx.get(t));
  }
  return { workIndices, workTexts, uniqueTexts, workToUnique };
}

export function startHedgeOnDeviceTranslate(
  lines,
  targetLang,
  { deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS, sourceLang = "" } = {},
) {
  if (!Array.isArray(lines) || !lines.length || !canHedgeOnDeviceTranslate(targetLang)) {
    return null;
  }
  const { uniqueTexts } = extractTranslatableWork(lines, targetLang, { partialFill: false, sourceLang });
  if (!uniqueTexts.length) return null;
  const cancelRef = { cancelled: false, kill: null };
  const promise = translateOnDeviceByScript(uniqueTexts, targetLang, { deadlineAt, cancelRef })
    .then((localRes) => ({ uniqueTexts, localRes, cancelled: cancelRef.cancelled }))
    .catch(() => ({
      uniqueTexts,
      localRes: { out: new Array(uniqueTexts.length).fill(""), used: false, pending: uniqueTexts.map((_, i) => i) },
      cancelled: true,
    }));
  return {
    promise,
    cancel() {
      cancelRef.cancelled = true;
      cancelRef.kill?.();
    },
  };
}

// Immediately kick off background machine-translation completion for ONLY the genuinely untranslated
// translatable lines of a partial community candidate (skipping N:1 borrow-group sub-lines).
export function startPartialCompletionTranslate(
  lines,
  targetLang,
  { mode = "auto", deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS, skipStamps = null, sourceLang = "" } = {},
) {
  if (mode === "off" || !Array.isArray(lines) || !lines.length || !targetLang) {
    return null;
  }
  const { workTexts } = extractTranslatableWork(lines, targetLang, { partialFill: true, skipStamps, sourceLang });
  if (!workTexts.length) return null;
  const ac = new AbortController();
  const cancelRef = { cancelled: false, kill: null, signal: ac.signal };
  const promise = machineTranslateStructuredLines(lines, targetLang, {
    mode,
    deadlineAt,
    partialFill: true,
    skipStamps,
    sourceLang,
    cancelRef,
  }).catch(() => ({ lines, providers: [] }));
  return {
    promise,
    cancel() {
      cancelRef.cancelled = true;
      ac.abort();
      cancelRef.kill?.();
    },
  };
}

export async function machineTranslateStructuredLines(
  lines,
  targetLang,
  {
    mode = "auto",
    deadlineAt = Date.now() + TRANSLATE_TOTAL_BUDGET_MS,
    hedgeResult = null,
    partialFill = false,
    skipStamps = null,
    sourceLang = "",
    cancelRef = null,
  } = {},
) {
  const targetCode = translationApiLangCode(targetLang);
  const edgeCode = appleAndEdgeLangCode(targetLang);
  if (mode === "off" || cancelRef?.cancelled || !Array.isArray(lines) || !lines.length || !targetCode) {
    return { lines, providers: [] };
  }

  const { workIndices, workTexts, uniqueTexts, workToUnique } = extractTranslatableWork(lines, targetLang, {
    partialFill,
    skipStamps,
    sourceLang,
  });
  if (!workTexts.length) return { lines, providers: [] };

  const providers = [];
  const resolved = new Array(uniqueTexts.length).fill("");
  let pending = uniqueTexts.map((_, i) => i);

  // Tier 1: macOS on-device Apple Translation (skipped completely when mode === "online").
  if ((mode === "auto" || mode === "local") && !cancelRef?.cancelled) {
    let localRes = null;
    if (
      hedgeResult &&
      !hedgeResult.cancelled &&
      Array.isArray(hedgeResult.uniqueTexts) &&
      hedgeResult.uniqueTexts.length === uniqueTexts.length &&
      hedgeResult.uniqueTexts.every((t, i) => t === uniqueTexts[i])
    ) {
      localRes = hedgeResult.localRes;
    } else if (deadlineAt - Date.now() >= 300) {
      localRes = await translateOnDeviceByScript(uniqueTexts, targetLang, { deadlineAt, cancelRef });
    }
    if (cancelRef?.cancelled) return { lines, providers: [] };
    if (localRes) {
      if (localRes.used) {
        for (let i = 0; i < uniqueTexts.length; i++) {
          if (localRes.out[i]) resolved[i] = localRes.out[i];
        }
        providers.push("macos-local");
      }
      pending = localRes.pending;
    }
  }

  // Tiers 2-4 (online fallback): Edge (CN-direct conc=3) -> Google -> MyMemory (conc=2), bounded by deadlineAt.
  if ((mode === "auto" || mode === "online") && !cancelRef?.cancelled && pending.length > 0 && deadlineAt - Date.now() >= 300) {
    const pendingTexts = pending.map((i) => uniqueTexts[i]);
    const countValid = (arr) => {
      if (!Array.isArray(arr) || arr.length !== pendingTexts.length) return 0;
      let ok = 0;
      for (let j = 0; j < arr.length; j++) {
        if (lineTranslated(pendingTexts[j], arr[j], targetLang)) ok++;
      }
      return ok;
    };

    let onlineProvider = "";
    const onlineSignal = cancelRef?.signal ?? null;
    let onlineOut = await edgeTranslateLines(pendingTexts, edgeCode, deadlineAt, onlineSignal);
    if (cancelRef?.cancelled) return { lines, providers: [] };
    if (countValid(onlineOut) > 0) {
      onlineProvider = "edge";
    } else if (!cancelRef?.cancelled && deadlineAt - Date.now() >= 300) {
      onlineOut = await googleTranslateLines(pendingTexts, targetCode, deadlineAt, onlineSignal);
      if (cancelRef?.cancelled) return { lines, providers: [] };
      if (countValid(onlineOut) > 0) {
        onlineProvider = "google";
      } else if (!cancelRef?.cancelled && deadlineAt - Date.now() >= MYMEMORY_TRANSLATE_TIMEOUT_MS) {
        onlineOut = await myMemoryTranslateLines(pendingTexts, targetCode, deadlineAt, onlineSignal);
        if (cancelRef?.cancelled) return { lines, providers: [] };
        if (countValid(onlineOut) > 0) {
          onlineProvider = "mymemory";
        }
      }
    }
    if (onlineProvider && Array.isArray(onlineOut) && onlineOut.length === pending.length) {
      for (let j = 0; j < pending.length; j++) {
        const idx = pending[j];
        if (lineTranslated(uniqueTexts[idx], onlineOut[j], targetLang)) {
          resolved[idx] = onlineOut[j];
        }
      }
      providers.push(onlineProvider);
    }
  }

  if (cancelRef?.cancelled) return { lines, providers: [] };

  let written = 0;
  const out = lines.map((l) => {
    if (partialFill || !Object.prototype.hasOwnProperty.call(l, "translation")) return { ...l };
    const { translation: _drop, ...rest } = l;
    return rest;
  });
  for (let wi = 0; wi < workIndices.length; wi++) {
    const lineIdx = workIndices[wi];
    const orig = workTexts[wi];
    const got = resolved[workToUnique[wi]];
    if (lineTranslated(orig, got, targetLang)) {
      out[lineIdx].translation = decodeLyricEntities(got.trim());
      written++;
    }
  }
  if (written === 0 || (!partialFill && written * 3 < workTexts.length)) {
    return { lines, providers: [] };
  }
  return { lines: out, providers };
}
