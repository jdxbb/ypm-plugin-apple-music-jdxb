// Two-option Japanese original title restoration via Apple Music Japan catalog ISRC lookup.
// Opt-in setting (`japaneseOriginalTitle`): "off" (default) | "jp" (Apple Music Japan ISRC).
// Parameters backed by 278-request live Apple JP batch ISRC benchmarks:
// - Batch size: 25 (Apple API hard max)
// - Concurrency: 6 (0 rate-limits across 278 requests; 100-song 4x25 P50=707ms, max=1223ms)
// - Soft timeout: 1800ms (N=100 cold lookup 100.0% survival; partial batch commit on timeout)

import { toTracks } from "./models.mjs";
import { publicCatalog } from "./apple-api.mjs";
import { addTrackAltTitle, getCachedTrackMeta } from "./lyrics-meta.mjs";

const LEGACY_CACHE_FILES = ["jp-titles-v1.json"];
const CACHE_FILE = "jp-titles-v2.json";
const CACHE_SCHEMA_VERSION = 2;
const MAX_CACHE_ENTRIES = 3000;
const MAX_DISK_BYTES = 768 * 1024;
const POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const JP_TITLE_BATCH_SIZE = 25;
export const JP_TITLE_CONCURRENCY = 6;
export const JP_TITLE_TIMEOUT_MS = 1800;

const ISRC_RE = /^[A-Z]{2}[A-Z0-9]{10}$/;
const JP_ISRC_RE = /^JP[A-Z0-9]{10}$/;
const JA_LOCALE_RE = /^ja(?:$|[-_])/i;
const HAS_CJK_OR_KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u;
const SINGLE_EP_TAIL_RE = /\s*-\s*(?:Single|EP)$/i;

const memCache = new Map();
let diskLoaded = false;

function hasHostFiles() {
  return typeof host?.files?.readText === "function" && typeof host?.files?.write === "function";
}

function isEntryFresh(entry, now) {
  if (!entry || typeof entry.name !== "string") return false;
  const ttl = entry.name || entry.album ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
  return now - (Number(entry.at) || 0) <= ttl;
}

function trimMemory() {
  while (memCache.size > MAX_CACHE_ENTRIES) {
    memCache.delete(memCache.keys().next().value);
  }
}

function loadDiskOnce() {
  if (diskLoaded) return;
  diskLoaded = true;
  if (!hasHostFiles()) return;
  if (typeof host?.files?.remove === "function") {
    for (const legacy of LEGACY_CACHE_FILES) {
      try {
        host.files.remove(legacy);
      } catch {
        // Ignore missing legacy cache.
      }
    }
  }
  try {
    const raw = host.files.readText(CACHE_FILE);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (parsed?.v !== CACHE_SCHEMA_VERSION || !Array.isArray(parsed.entries)) return;
    const now = Date.now();
    for (const row of parsed.entries) {
      const isrc = String(row?.i ?? "").trim().toUpperCase();
      if (!ISRC_RE.test(isrc)) continue;
      const entry = {
        name: String(row?.n ?? ""),
        album: String(row?.a ?? ""),
        at: Number(row?.at) || now,
      };
      if (!isEntryFresh(entry, now)) continue;
      memCache.set(isrc, entry);
    }
    trimMemory();
  } catch {
    // Ignore corrupted cache file and start fresh.
  }
}

function persistDisk() {
  if (!hasHostFiles()) return;
  try {
    const now = Date.now();
    const entries = [];
    for (const [isrc, entry] of memCache.entries()) {
      if (!isEntryFresh(entry, now)) continue;
      entries.push({
        i: isrc,
        n: entry.name,
        ...(entry.album ? { a: entry.album } : {}),
        at: entry.at,
      });
    }
    const payload = { v: CACHE_SCHEMA_VERSION, entries: entries.slice(-MAX_CACHE_ENTRIES) };
    let text = JSON.stringify(payload);
    while (text.length > MAX_DISK_BYTES && payload.entries.length > 50) {
      payload.entries = payload.entries.slice(Math.ceil(payload.entries.length / 4));
      text = JSON.stringify(payload);
    }
    host.files.write(CACHE_FILE, text);
  } catch {
    // Best-effort disk persistence.
  }
}

function getCachedEntry(isrc, now) {
  if (!memCache.has(isrc)) return undefined;
  const entry = memCache.get(isrc);
  if (!isEntryFresh(entry, now)) {
    memCache.delete(isrc);
    return undefined;
  }
  // Refresh LRU recency.
  memCache.delete(isrc);
  memCache.set(isrc, entry);
  return entry;
}

function putCachedEntry(isrc, name, album, now) {
  if (memCache.has(isrc)) memCache.delete(isrc);
  memCache.set(isrc, { name, album: String(album ?? ""), at: now });
  trimMemory();
}

export function resetJapaneseTitleCache({ clearDisk = false } = {}) {
  memCache.clear();
  releaseNames.clear();
  diskLoaded = false;
  if (clearDisk && typeof host?.files?.remove === "function") {
    for (const file of [CACHE_FILE, ...LEGACY_CACHE_FILES]) {
      try {
        host.files.remove(file);
      } catch {
        // Ignore missing cache file.
      }
    }
  }
}

export function isJapaneseTitleRestoreEnabled() {
  return typeof host?.setting === "function" && String(host.setting("japaneseOriginalTitle") ?? "").trim() === "jp";
}

function pickCleanestJpName(names) {
  const unique = [...new Set(names.map((n) => String(n ?? "").trim()).filter(Boolean))];
  if (!unique.length) return "";
  // Prefer native Japanese/Han titles over Latin-only duplicates, then shortest clean edition title.
  unique.sort((a, b) => {
    const aJp = HAS_CJK_OR_KANA_RE.test(a) ? 0 : 1;
    const bJp = HAS_CJK_OR_KANA_RE.test(b) ? 0 : 1;
    if (aJp !== bJp) return aJp - bJp;
    return a.length - b.length;
  });
  return unique[0];
}

function pickCleanestJpAlbumName(names) {
  const unique = [...new Set(names.map((n) => String(n ?? "").trim()).filter(Boolean))];
  if (!unique.length) return "";
  // Prefer full album titles (not "- Single" / "- EP") with native Japanese/Han script, then shortest.
  unique.sort((a, b) => {
    const aJp = HAS_CJK_OR_KANA_RE.test(a) ? 0 : 1;
    const bJp = HAS_CJK_OR_KANA_RE.test(b) ? 0 : 1;
    if (aJp !== bJp) return aJp - bJp;
    const aSingle = SINGLE_EP_TAIL_RE.test(a) ? 1 : 0;
    const bSingle = SINGLE_EP_TAIL_RE.test(b) ? 1 : 0;
    if (aSingle !== bSingle) return aSingle - bSingle;
    return a.length - b.length;
  });
  return unique[0];
}

function isEligibleJapaneseRestoreMeta(meta) {
  if (!meta || !ISRC_RE.test(meta.isrc || "")) return false;
  if (JA_LOCALE_RE.test(meta.audioLocale || "")) return true;
  // Also restore Japanese instrumental soundtrack tracks (audioLocale === "zxx") whose ISRC is JP*.
  return String(meta.audioLocale || "").trim().toLowerCase() === "zxx" && JP_ISRC_RE.test(meta.isrc);
}

function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(ms) : undefined;
}

export async function localizeJapaneseTrackTitles(tracks, storefront = "") {
  if (!Array.isArray(tracks) || !tracks.length) return tracks;
  if (!isJapaneseTitleRestoreEnabled()) return tracks;
  if (String(storefront ?? "").trim().toLowerCase() === "jp") return tracks;

  loadDiskOnce();
  const now = Date.now();
  const candidates = [];
  const sampleTitleByIsrc = new Map();
  const resolved = new Map();
  const missingIsrcs = [];
  const missingSet = new Set();

  for (const track of tracks) {
    const name = String(track?.name ?? "").trim();
    if (!track?.id || !name || HAS_CJK_OR_KANA_RE.test(name)) continue;
    const meta = getCachedTrackMeta(track.id);
    if (!isEligibleJapaneseRestoreMeta(meta)) {
      continue;
    }
    const isrc = meta.isrc;
    candidates.push({ track, isrc });
    if (!sampleTitleByIsrc.has(isrc)) sampleTitleByIsrc.set(isrc, name);

    const cached = getCachedEntry(isrc, now);
    if (cached !== undefined) {
      if (cached.name) resolved.set(isrc, cached.name);
    } else if (!missingSet.has(isrc)) {
      missingSet.add(isrc);
      missingIsrcs.push(isrc);
    }
  }

  if (missingIsrcs.length) {
    const batches = [];
    for (let i = 0; i < missingIsrcs.length; i += JP_TITLE_BATCH_SIZE) {
      batches.push(missingIsrcs.slice(i, i + JP_TITLE_BATCH_SIZE));
    }

    let nextBatch = 0;
    let dirty = false;
    const fetchOneBatch = async (batch) => {
      const qs = encodeURIComponent(batch.join(","));
      const body = await publicCatalog(`/v1/catalog/jp/songs?filter%5Bisrc%5D=${qs}`, {
        signal: timeoutSignal(JP_TITLE_TIMEOUT_MS),
      }).catch(() => null);
      if (!body || !Array.isArray(body.data)) return; // Timeout / error: never write negative cache.

      const byIsrc = new Map();
      const albumByIsrc = new Map();
      for (const song of body.data) {
        const a = song?.attributes;
        const isrc = String(a?.isrc ?? "").trim().toUpperCase();
        const jpName = String(a?.name ?? "").trim();
        const jpAlbum = String(a?.albumName ?? "").trim();
        if (!isrc) continue;
        if (jpName) {
          if (!byIsrc.has(isrc)) byIsrc.set(isrc, []);
          byIsrc.get(isrc).push(jpName);
        }
        if (jpAlbum) {
          if (!albumByIsrc.has(isrc)) albumByIsrc.set(isrc, []);
          albumByIsrc.get(isrc).push(jpAlbum);
        }
      }

      const stampedAt = Date.now();
      for (const isrc of batch) {
        const picked = pickCleanestJpName(byIsrc.get(isrc) ?? []);
        const pickedAlbum = pickCleanestJpAlbumName(albumByIsrc.get(isrc) ?? []);
        const sample = sampleTitleByIsrc.get(isrc) ?? "";
        const nextName = picked && picked.toLowerCase() !== sample.toLowerCase() ? picked : "";
        const nextAlbum = pickedAlbum && HAS_CJK_OR_KANA_RE.test(pickedAlbum) ? pickedAlbum : "";
        if (nextName) resolved.set(isrc, nextName);
        putCachedEntry(isrc, nextName, nextAlbum, stampedAt);
      }
      dirty = true;
    };

    const workers = Array.from({ length: Math.min(JP_TITLE_CONCURRENCY, batches.length) }, async () => {
      while (true) {
        const idx = nextBatch++;
        if (idx >= batches.length) break;
        await fetchOneBatch(batches[idx]);
      }
    });

    const allDone = Promise.all(workers).then(() => {
      if (dirty) persistDisk();
    });

    let softTimer;
    await Promise.race([
      allDone,
      new Promise((resolve) => {
        softTimer = setTimeout(resolve, JP_TITLE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(softTimer);
    if (dirty) persistDisk();
  }

  for (const { track, isrc } of candidates) {
    const jpName = resolved.get(isrc);
    if (jpName) {
      track.name = jpName;
      addTrackAltTitle(track.id, jpName);
    }
  }
  return tracks;
}

// Zero-extra-request album title restoration using JP albumName already fetched during
// localizeJapaneseTrackTitles. Restores non-CJK album titles (e.g. "Weathering with You" -> "天気の子")
// when a clear majority of matched JP ISRCs agree on a native Japanese/Han albumName.
export function localizeJapaneseAlbumTitle(albumItem, tracks, storefront = "") {
  if (!albumItem?.name || !Array.isArray(tracks) || !tracks.length) return albumItem;
  if (!isJapaneseTitleRestoreEnabled()) return albumItem;
  if (String(storefront ?? "").trim().toLowerCase() === "jp") return albumItem;
  if (HAS_CJK_OR_KANA_RE.test(albumItem.name)) return albumItem;

  loadDiskOnce();
  const now = Date.now();
  const counts = new Map();
  let totalWithAlbum = 0;

  for (const track of tracks) {
    if (!track?.id) continue;
    const meta = getCachedTrackMeta(track.id);
    if (!isEligibleJapaneseRestoreMeta(meta)) continue;
    const cached = getCachedEntry(meta.isrc, now);
    const jpAlbum = String(cached?.album ?? "").trim();
    if (!jpAlbum || !HAS_CJK_OR_KANA_RE.test(jpAlbum)) continue;
    totalWithAlbum++;
    counts.set(jpAlbum, (counts.get(jpAlbum) ?? 0) + 1);
  }
  if (!totalWithAlbum) return albumItem;

  const ranked = [...counts.entries()].sort((a, b) => {
    if (b[1] !== a[1]) return b[1] - a[1];
    const aSingle = SINGLE_EP_TAIL_RE.test(a[0]) ? 1 : 0;
    const bSingle = SINGLE_EP_TAIL_RE.test(b[0]) ? 1 : 0;
    if (aSingle !== bSingle) return aSingle - bSingle;
    return a[0].length - b[0].length;
  });
  const [bestAlbum, bestCount] = ranked[0];
  if (bestCount * 2 < totalWithAlbum) return albumItem;

  albumItem.name = bestAlbum;
  for (const track of tracks) {
    if (track?.album && typeof track.album === "object") {
      track.album.name = bestAlbum;
    }
  }
  return albumItem;
}

export async function localizeBrowseJapaneseTitles(page, storefront = "") {
  if (!page || !Array.isArray(page.sections) || !isJapaneseTitleRestoreEnabled()) return page;
  if (String(storefront ?? "").trim().toLowerCase() === "jp") return page;

  const allTracks = [];
  for (const section of page.sections) {
    if (Array.isArray(section?.tracks)) allTracks.push(...section.tracks);
    if (Array.isArray(section?.modes)) {
      for (const mode of section.modes) {
        if (Array.isArray(mode?.tracks)) allTracks.push(...mode.tracks);
      }
    }
  }
  if (allTracks.length) {
    await localizeJapaneseTrackTitles(allTracks, storefront);
  }
  return page;
}

// Album IDs can differ across storefronts. Only carry the title across a verified release match.
const releaseNames = new Map();
function releaseKey(item, attrs) {
  return JSON.stringify([item.id, attrs.upc, attrs.releaseDate, attrs.trackCount]);
}

export async function restoreReleaseNames(rows, tracks, storefront, detail = false) {
  if (storefront === "jp" || !isJapaneseTitleRestoreEnabled()) return;
  const japanese = tracks.some(track => isEligibleJapaneseRestoreMeta(getCachedTrackMeta(track.id))) ||
    rows.some(({item}) => /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(item.name));
  const pending = new Set();
  for (const {item, attrs} of rows) {
    const code = String(attrs.upc ?? "");
    if (japanese && !HAS_CJK_OR_KANA_RE.test(item.name) && /^\d{8,14}$/.test(code) &&
        !releaseNames.has(releaseKey(item, attrs))) pending.add(code);
  }
  const matches = new Map();
  // Reuse the existing JP catalog limit and deadline, with at most two requests per page.
  const codes = [...pending].slice(0, 2 * JP_TITLE_BATCH_SIZE);
  const jobs = [];
  for (let i=0; i<codes.length; i+=JP_TITLE_BATCH_SIZE) {
    const batch = codes.slice(i,i+JP_TITLE_BATCH_SIZE);
    const query = encodeURIComponent(batch.join(","));
    jobs.push(publicCatalog(`/v1/catalog/jp/albums?filter%5Bupc%5D=${query}&l=ja`, {
      signal:timeoutSignal(JP_TITLE_TIMEOUT_MS),
    }).then(body => {
      for (const resource of body?.data ?? []) {
        const a = resource?.attributes;
        if (resource?.type !== "albums" || !batch.includes(a?.upc)) continue;
        matches.set(a.upc, matches.has(a.upc) ? null : a);
      }
    }).catch(()=>{}));
  }
  await Promise.all(jobs);
  // Artist views can omit UPC or use a different release from the Japanese store.
  // Limit cold fallback to the first three unmatched full albums in one catalog call.
  const byAlbum = new Map();
  if (japanese && !detail) {
    const ids = rows.filter(({item,attrs}) =>
      !item.kind || item.kind === "album"
    ).filter(({item,attrs}) => !matches.has(attrs.upc) &&
      !releaseNames.has(releaseKey(item, attrs)) && !HAS_CJK_OR_KANA_RE.test(item.name))
      .map(({item}) => item.id.split(":")[1]).filter(id => /^\d+$/.test(id)).slice(0,3);
    if (ids.length) {
      const body = await publicCatalog(`/v1/catalog/${storefront}/albums?ids=${ids.join(",")}&include=tracks`,
        {signal:timeoutSignal(JP_TITLE_TIMEOUT_MS)}).catch(()=>null);
      for (const album of body?.data ?? []) {
        if (album.type !== "albums" || !ids.includes(album.id)) continue;
        const songs = toTracks(album.relationships?.tracks?.data ?? [], storefront, 1200);
        if (songs.length) byAlbum.set(storefront + ":" + album.id, songs);
      }
      await localizeJapaneseTrackTitles([...byAlbum.values()].flat(), storefront);
    }
  }
  if (!isJapaneseTitleRestoreEnabled()) return;
  for (const {item, attrs} of rows) {
    if (!item.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
    const key = releaseKey(item, attrs);
    const jp = matches.get(attrs.upc);
    const original = item.name;
    const sameRelease = jp && jp.artistName && jp.artistName === attrs.artistName &&
      jp.trackCount && jp.trackCount === attrs.trackCount &&
      (!jp.releaseDate || !attrs.releaseDate || jp.releaseDate === attrs.releaseDate);
    const own = detail ? tracks : tracks.filter(track => track.album?.id === item.id);
    const evidence = byAlbum.get(item.id) ?? own;
    if (releaseNames.has(key)) item.name = releaseNames.get(key);
    else if (sameRelease && HAS_CJK_OR_KANA_RE.test(jp.name)) item.name = jp.name;
    else if (detail || (!matches.has(attrs.upc) && evidence.length >= 2 && !["single","ep"].includes(item.kind))) {
      localizeJapaneseAlbumTitle(item, evidence, storefront);
    }
    if (item.name === original) continue;
    if (releaseNames.size >= 500) releaseNames.delete(releaseNames.keys().next().value);
    releaseNames.set(key,item.name);
    for (const track of own) if (track.album) track.album.name = item.name;
  }
}
