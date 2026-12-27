// Two-option Japanese original title restoration via Apple Music Japan catalog ISRC lookup.
// Opt-in setting (`japaneseOriginalTitle`): "off" (default) | "jp" (Apple Music Japan ISRC).
// Parameters backed by 278-request live Apple JP batch ISRC benchmarks:
// - Batch size: 25 (Apple API hard max)
// - Concurrency: 6 (0 rate-limits across 278 requests; 100-song 4x25 P50=707ms, max=1223ms)
// - Soft timeout: 1800ms (N=100 cold lookup 100.0% survival; partial batch commit on timeout)

import { isCatalogSong, toTracks } from "./models.mjs";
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
const HAS_KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const JP_GENRE_RE = /j-pop|anime|kayokyoku|enka|アニメ|歌謡曲|演歌|日本流行|动漫/i;
const SINGLE_EP_TAIL_RE = /\s*-\s*(?:Single|EP)$/i;
const MAX_RELEASE_CACHE = 500;
const CATALOG_ALBUM_BATCH_SIZE = 10;
const CATALOG_SONG_BATCH_SIZE = 100;

const memCache = new Map();
const releaseNames = new Map();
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
    if (Array.isArray(parsed.releases)) {
      for (const row of parsed.releases) {
        const key = String(row?.k ?? "");
        const name = String(row?.n ?? "").trim();
        const at = Number(row?.at) || now;
        if (!key || !name || now - at > POSITIVE_TTL_MS) continue;
        releaseNames.set(key, { name, at });
      }
      while (releaseNames.size > MAX_RELEASE_CACHE) {
        releaseNames.delete(releaseNames.keys().next().value);
      }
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
    const releases = [];
    for (const [key, entry] of releaseNames.entries()) {
      if (!entry?.name || now - (Number(entry.at) || 0) > POSITIVE_TTL_MS) continue;
      releases.push({ k: key, n: entry.name, at: entry.at });
    }
    const payload = {
      v: CACHE_SCHEMA_VERSION,
      entries: entries.slice(-MAX_CACHE_ENTRIES),
      ...(releases.length ? { releases: releases.slice(-MAX_RELEASE_CACHE) } : {}),
    };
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

// Library songs returned from /v1/me/library/albums/{id} or playlists omit isrc/audioLocale.
// When Japanese title restoration is opted in, hydrate missing catalog song metadata in batch
// so track and album restoration can verify Japanese recordings accurately.
export async function hydrateJapaneseTrackMeta(tracks, storefront = "") {
  if (!Array.isArray(tracks) || !tracks.length) return;
  if (!isJapaneseTitleRestoreEnabled()) return;
  const region = String(storefront ?? "").trim().toLowerCase();
  if (!region || region === "jp") return;

  const missing = [];
  const seen = new Set();
  for (const track of tracks) {
    if (!track?.id || !isCatalogSong(track.id) || seen.has(track.id)) continue;
    if (getCachedTrackMeta(track.id)?.isrc) continue;
    seen.add(track.id);
    missing.push(track.id);
  }
  if (!missing.length) return;

  const batches = [];
  for (let i = 0; i < missing.length && batches.length < 2; i += CATALOG_SONG_BATCH_SIZE) {
    batches.push(missing.slice(i, i + CATALOG_SONG_BATCH_SIZE));
  }
  await Promise.all(batches.map(async (batch) => {
    const body = await publicCatalog(`/v1/catalog/${region}/songs?ids=${batch.join(",")}`, {
      signal: timeoutSignal(JP_TITLE_TIMEOUT_MS),
    }).catch(() => null);
    if (Array.isArray(body?.data) && body.data.length) {
      toTracks(body.data, region);
    }
  }));
}

// Album IDs can differ across storefronts and library vs catalog views.
// Share verified release names across UPC, catalog ID, and fallback item keys.
function catalogAlbumId(item, attrs = {}) {
  const fromAttr = String(attrs.catalogId ?? "").trim();
  if (/^\d+$/.test(fromAttr)) return fromAttr;
  const fromItem = String(item?.id ?? "").split(":")[1] ?? "";
  return /^\d+$/.test(fromItem) ? fromItem : "";
}

function releaseKeys(item, attrs = {}, storefront = "") {
  const keys = [];
  const upc = String(attrs.upc ?? "").trim();
  if (/^\d{8,14}$/.test(upc)) {
    keys.push(JSON.stringify(["upc", upc, attrs.releaseDate ?? "", attrs.trackCount ?? 0]));
  }
  const catId = catalogAlbumId(item, attrs);
  if (catId && storefront) {
    keys.push(JSON.stringify(["cat", storefront, catId]));
  }
  if (!keys.length) {
    keys.push(JSON.stringify([item?.id ?? "", upc, attrs.releaseDate ?? "", attrs.trackCount ?? 0]));
  }
  return keys;
}

function getCachedReleaseName(item, attrs, storefront, now) {
  for (const key of releaseKeys(item, attrs, storefront)) {
    const entry = releaseNames.get(key);
    if (!entry) continue;
    if (now - (Number(entry.at) || 0) > POSITIVE_TTL_MS) {
      releaseNames.delete(key);
      continue;
    }
    if (entry.name) return entry.name;
  }
  return "";
}

function putCachedReleaseName(item, attrs, storefront, name, now) {
  for (const key of releaseKeys(item, attrs, storefront)) {
    if (releaseNames.has(key)) releaseNames.delete(key);
    releaseNames.set(key, { name, at: now });
  }
  while (releaseNames.size > MAX_RELEASE_CACHE) {
    releaseNames.delete(releaseNames.keys().next().value);
  }
}

function isJapaneseAlbumResource(jpResource, fallbackAttrs = {}) {
  const jpTracks = jpResource?.relationships?.tracks?.data;
  if (Array.isArray(jpTracks) && jpTracks.length) {
    return jpTracks.some((song) => {
      const a = song?.attributes;
      return isEligibleJapaneseRestoreMeta({
        isrc: String(a?.isrc ?? "").trim().toUpperCase(),
        audioLocale: String(a?.audioLocale ?? "").trim(),
      });
    });
  }
  const a = jpResource?.attributes ?? {};
  const genres = [
    ...(Array.isArray(a.genreNames) ? a.genreNames : []),
    ...(Array.isArray(fallbackAttrs.genreNames) ? fallbackAttrs.genreNames : []),
  ];
  if (genres.some((g) => JP_GENRE_RE.test(String(g ?? "")))) return true;
  return HAS_KANA_RE.test(String(a.artistName ?? "")) || HAS_KANA_RE.test(String(fallbackAttrs.artistName ?? ""));
}

export async function restoreReleaseNames(rows, tracks, storefront, options = false) {
  const region = String(storefront ?? "").trim().toLowerCase();
  if (region === "jp" || !isJapaneseTitleRestoreEnabled() || !Array.isArray(rows) || !rows.length) return;
  const detail = typeof options === "boolean" ? options : Boolean(options?.detail);
  const mixedLibrary = typeof options === "object" && Boolean(options?.mixedLibrary);

  loadDiskOnce();
  const now = Date.now();
  const japanese = !mixedLibrary && (
    (Array.isArray(tracks) && tracks.some((track) => isEligibleJapaneseRestoreMeta(getCachedTrackMeta(track.id)))) ||
    rows.some(({ item }) => HAS_KANA_RE.test(String(item?.name ?? "")))
  );

  const pending = new Set();
  for (const { item, attrs = {} } of rows) {
    if (!item?.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
    if (getCachedReleaseName(item, attrs, region, now)) continue;
    const code = String(attrs.upc ?? "").trim();
    if ((mixedLibrary || japanese) && /^\d{8,14}$/.test(code)) pending.add(code);
  }

  const matches = new Map();
  // Reuse the existing JP catalog limit and deadline, with at most two requests per page.
  const codes = [...pending].slice(0, 2 * JP_TITLE_BATCH_SIZE);
  const jobs = [];
  for (let i = 0; i < codes.length; i += JP_TITLE_BATCH_SIZE) {
    const batch = codes.slice(i, i + JP_TITLE_BATCH_SIZE);
    const query = encodeURIComponent(batch.join(","));
    jobs.push(publicCatalog(`/v1/catalog/jp/albums?filter%5Bupc%5D=${query}&include=tracks&l=ja`, {
      signal: timeoutSignal(JP_TITLE_TIMEOUT_MS),
    }).then((body) => {
      for (const resource of body?.data ?? []) {
        const a = resource?.attributes;
        if (resource?.type !== "albums" || !batch.includes(a?.upc)) continue;
        matches.set(a.upc, matches.has(a.upc) ? null : resource);
      }
    }).catch(() => {}));
  }
  await Promise.all(jobs);

  // Artist and library album views can omit UPC or use a different release from the Japanese store.
  // Fetch tracks for unmatched catalog albums so ISRC lookup can verify Japanese recordings safely.
  const byAlbum = new Map();
  if (!detail && (japanese || mixedLibrary)) {
    const idToItemKeys = new Map();
    const fallbackCap = mixedLibrary ? 2 * CATALOG_ALBUM_BATCH_SIZE : 3;
    for (const { item, attrs = {} } of rows) {
      if (!item?.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
      if (item.kind && item.kind !== "album") continue;
      if (getCachedReleaseName(item, attrs, region, now)) continue;
      const code = String(attrs.upc ?? "").trim();
      const matched = code ? matches.get(code) : undefined;
      if (matched) continue;
      const catId = catalogAlbumId(item, attrs);
      if (!catId) continue;
      if (!idToItemKeys.has(catId)) {
        if (idToItemKeys.size >= fallbackCap) continue;
        idToItemKeys.set(catId, []);
      }
      idToItemKeys.get(catId).push(item.id);
    }
    const ids = [...idToItemKeys.keys()];
    if (ids.length) {
      const catJobs = [];
      for (let i = 0; i < ids.length; i += CATALOG_ALBUM_BATCH_SIZE) {
        const batch = ids.slice(i, i + CATALOG_ALBUM_BATCH_SIZE);
        catJobs.push(publicCatalog(`/v1/catalog/${region}/albums?ids=${batch.join(",")}&include=tracks`, {
          signal: timeoutSignal(JP_TITLE_TIMEOUT_MS),
        }).then((body) => {
          for (const album of body?.data ?? []) {
            if (album?.type !== "albums" || !idToItemKeys.has(album.id)) continue;
            const songs = toTracks(album.relationships?.tracks?.data ?? [], region, 1200);
            if (!songs.length) continue;
            for (const itemKey of idToItemKeys.get(album.id)) {
              byAlbum.set(itemKey, songs);
            }
          }
        }).catch(() => {}));
      }
      await Promise.all(catJobs);
      const allFallbackSongs = [...byAlbum.values()].flat();
      if (allFallbackSongs.length) {
        await localizeJapaneseTrackTitles(allFallbackSongs, region);
      }
    }
  }

  if (!isJapaneseTitleRestoreEnabled()) return;
  let releaseDirty = false;
  const stampedAt = Date.now();
  for (const { item, attrs = {} } of rows) {
    if (!item?.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
    const original = item.name;
    const own = detail ? (tracks ?? []) : (tracks ?? []).filter((track) => track.album?.id === item.id);
    const cachedName = getCachedReleaseName(item, attrs, region, stampedAt);
    if (cachedName) {
      item.name = cachedName;
    } else {
      const code = String(attrs.upc ?? "").trim();
      const jpResource = code ? matches.get(code) : undefined;
      const jp = jpResource?.attributes;
      const artistMatch = Boolean(
        jp?.artistName && attrs.artistName &&
        jp.artistName.trim().toLowerCase() === attrs.artistName.trim().toLowerCase(),
      );
      const dateMatch = Boolean(jp?.releaseDate && attrs.releaseDate && jp.releaseDate === attrs.releaseDate);
      const dateCompatible = !jp?.releaseDate || !attrs.releaseDate || jp.releaseDate === attrs.releaseDate;
      const countMatch = Boolean(jp?.trackCount && attrs.trackCount && jp.trackCount === attrs.trackCount);
      const jpIsrcs = new Set(
        (jpResource?.relationships?.tracks?.data ?? [])
          .map((song) => String(song?.attributes?.isrc ?? "").trim().toUpperCase())
          .filter(Boolean),
      );
      const isrcOverlap = jpIsrcs.size > 0 && own.some((track) => {
        const isrc = getCachedTrackMeta(track.id)?.isrc;
        return Boolean(isrc && jpIsrcs.has(isrc));
      });
      const sameRelease = Boolean(
        jp && dateCompatible && (
          (countMatch && (artistMatch || dateMatch || isrcOverlap)) ||
          isrcOverlap
        ),
      );
      const jpVerified = !mixedLibrary || isJapaneseAlbumResource(jpResource, attrs);
      const evidence = byAlbum.get(item.id) ?? own;
      if (sameRelease && jpVerified && HAS_CJK_OR_KANA_RE.test(String(jp.name ?? ""))) {
        item.name = jp.name;
      } else if (detail || (!jpResource && evidence.length >= 2 && !["single", "ep"].includes(item.kind))) {
        localizeJapaneseAlbumTitle(item, evidence, region);
      }
    }
    if (item.name === original) continue;
    if (!cachedName) {
      putCachedReleaseName(item, attrs, region, item.name, stampedAt);
      releaseDirty = true;
    }
    for (const track of own) {
      if (track?.album && typeof track.album === "object") track.album.name = item.name;
    }
  }
  if (releaseDirty) persistDisk();
}
