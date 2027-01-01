// Two-option Japanese original title restoration via Apple Music Japan catalog ISRC lookup.
// Opt-in setting (`japaneseOriginalTitle`): "off" (default) | "jp" (Apple Music Japan ISRC).
// Parameters backed by 278-request live Apple JP batch ISRC benchmarks:
// - Batch size: 25 (Apple API hard max)
// - Concurrency: 6 (0 rate-limits across 278 requests; 100-song 4x25 P50=707ms, max=1223ms)
// - Soft timeout: 1800ms (N=100 cold lookup 100.0% survival; partial batch commit on timeout)

import { getItemSourceResource, isCatalogSong, toTracks } from "./models.mjs";
import { publicCatalog } from "./apple-api.mjs";
import { addTrackAltTitle, getCachedTrackMeta } from "./lyrics-meta.mjs";

// v2 release entries can contain names written before artist-page cards were
// matched by their own UPC/catalog identity. Keep the track cache format
// boundary, but discard those release names instead of reusing a wrong title.
const LEGACY_CACHE_FILES = ["jp-titles-v1.json", "jp-titles-v2.json"];
const CACHE_FILE = "jp-titles-v3.json";
const CACHE_SCHEMA_VERSION = 3;
const MAX_CACHE_ENTRIES = 3000;
const MAX_DISK_BYTES = 768 * 1024;
const POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const NEGATIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const JP_TITLE_BATCH_SIZE = 25;
export const JP_TITLE_CONCURRENCY = 6;
export const JP_TITLE_TIMEOUT_MS = 1800;
export const JP_TITLE_LARGE_LIST_TIMEOUT_MS = 3500;
export const JP_TITLE_ARTIST_TIMEOUT_MS = 3500;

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
const ARTIST_RELEASE_FALLBACK_CAP = 10;

const memCache = new Map();
const releaseNames = new Map();
// Share cold-cache ISRC lookups across concurrent page sections. Without this,
// the same song appearing as two model objects can start two identical batches.
const inFlightTrackLookups = new Map();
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
  inFlightTrackLookups.clear();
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

export async function localizeJapaneseTrackTitles(tracks, storefront = "", options = {}) {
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
    // 450+ cold-cache benchmark across 35 JP artists: N<=50 fits <=1800ms (100%),
    // while large lists (N>50, e.g. 100-300 tracks) need 3500ms to reach 100% survival.
    const explicitBudget = Number(options?.timeoutMs);
    const budgetMs = Number.isFinite(explicitBudget) && explicitBudget > 0
      ? explicitBudget
      : (missingIsrcs.length > 2 * JP_TITLE_BATCH_SIZE ? JP_TITLE_LARGE_LIST_TIMEOUT_MS : JP_TITLE_TIMEOUT_MS);
    const newMissingIsrcs = [];
    const lookupPromises = [];
    for (const isrc of missingIsrcs) {
      const inFlight = inFlightTrackLookups.get(isrc);
      if (inFlight) lookupPromises.push(inFlight);
      else newMissingIsrcs.push(isrc);
    }

    const batches = [];
    for (let i = 0; i < newMissingIsrcs.length; i += JP_TITLE_BATCH_SIZE) {
      batches.push(newMissingIsrcs.slice(i, i + JP_TITLE_BATCH_SIZE));
    }

    let dirty = false;
    const fetchOneBatch = async (batch) => {
      const qs = encodeURIComponent(batch.join(","));
      const body = await publicCatalog(`/v1/catalog/jp/songs?filter%5Bisrc%5D=${qs}`, {
        signal: timeoutSignal(budgetMs),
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

    const batchJobs = batches.map((batch) => {
      let resolveBatch;
      const promise = new Promise((resolve) => {
        resolveBatch = resolve;
      });
      for (const isrc of batch) inFlightTrackLookups.set(isrc, promise);
      lookupPromises.push(promise);
      return { batch, promise, resolveBatch };
    });
    let nextBatch = 0;
    const workers = Array.from({ length: Math.min(JP_TITLE_CONCURRENCY, batchJobs.length) }, async () => {
      while (true) {
        const idx = nextBatch++;
        if (idx >= batchJobs.length) break;
        const job = batchJobs[idx];
        try {
          await fetchOneBatch(job.batch);
        } finally {
          job.resolveBatch();
          for (const isrc of job.batch) {
            if (inFlightTrackLookups.get(isrc) === job.promise) inFlightTrackLookups.delete(isrc);
          }
        }
      }
    });

    const saveChanges = () => {
      if (dirty) persistDisk();
      dirty = false;
    };
    const allDone = Promise.all(workers).then(saveChanges);
    const uniqueLookups = [...new Set(lookupPromises)];
    const lookupsDone = Promise.all(uniqueLookups).then(() => allDone);

    let softTimer;
    await Promise.race([
      lookupsDone,
      new Promise((resolve) => {
        softTimer = setTimeout(resolve, budgetMs);
      }),
    ]);
    clearTimeout(softTimer);
    saveChanges();
  }

  for (const { track, isrc } of candidates) {
    const jpName = resolved.get(isrc) || getCachedEntry(isrc, Date.now())?.name;
    if (jpName) {
      track.name = jpName;
      addTrackAltTitle(track.id, jpName);
    }
  }
  const albumItems = new Map();
  for (const track of tracks) {
    if (track?.album?.name) {
      const key = track.album.id || `name:${track.album.name}`;
      const entry = albumItems.get(key) ?? { album: track.album, tracks: [] };
      entry.tracks.push(track);
      albumItems.set(key, entry);
    }
  }
  for (const { album, tracks: albumTracks } of albumItems.values()) {
    localizeJapaneseAlbumTitle(album, albumTracks, storefront);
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

function albumResourceAttrs(resource, fallback = {}) {
  const catalog = resource?.relationships?.catalog?.data?.find((entry) => entry?.type === "albums");
  return {
    ...fallback,
    ...(resource?.attributes ?? {}),
    ...(catalog?.attributes ?? {}),
    ...(catalog?.id ? { catalogId: catalog.id } : {}),
  };
}

async function libraryAlbumEvidence(client, id, timeoutMs) {
  const result = await client.get(`/v1/me/library/albums/${id}?include=tracks,catalog`, {
    signal: timeoutSignal(timeoutMs),
  }).catch(() => null);
  return result?.data?.find(entry => entry?.id === id);
}

// A home load has at most two shelves with library albums. Start their
// existing detail reads as each shelf becomes visible. Keep results within
// this one call, never across sessions or subsequent refreshes.
export function homeAlbumEvidence(client, storefront) {
  if (!client || !isJapaneseTitleRestoreEnabled() || storefront === "jp") return null;
  const jobs = new Map();
  const active = new Set();
  const read = async (id, deadline) => {
    while (!jobs.has(id) && active.size >= 5) await Promise.race(active);
    if (jobs.has(id)) return jobs.get(id);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const job = libraryAlbumEvidence(client, id, remaining).finally(() => active.delete(job));
    active.add(job);
    jobs.set(id, job);
    return job;
  };
  return {
    prime(albums) {
      for (const item of albums ?? []) {
        if (active.size >= 5) break;
        if (/^l\.[\w.-]+$/.test(item.id) && !HAS_CJK_OR_KANA_RE.test(item.name)) {
          void read(item.id, Date.now() + JP_TITLE_TIMEOUT_MS);
        }
      }
    },
    read,
  };
}

// Restore visible album cards using the same UPC/ISRC checks as library and
// artist pages. Library shells are expanded only when a signed-in client is
// available, while catalog cards reuse the raw resource retained by toItem().
export async function localizeJapaneseAlbumTitles(albums, tracks = [], storefront = "", options = {}) {
  if (!Array.isArray(albums) || !albums.length || !isJapaneseTitleRestoreEnabled()) return albums;
  const region = String(storefront ?? "").trim().toLowerCase();
  if (!region || region === "jp") return albums;
  const client = options?.client;
  const entries = Array.isArray(options?.entries) ? options.entries : [];
  const entryById = new Map(entries.filter((entry) => entry?.id).map((entry) => [entry.id, entry]));
  const pending = albums.filter((item) => item?.id && !HAS_CJK_OR_KANA_RE.test(String(item.name ?? "")));
  if (!pending.length) return albums;

  const deadline = Date.now() + (Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : JP_TITLE_TIMEOUT_MS);
  const rows = [];
  const earlyLookup = options.albumEvidence
    ? lookupReleases(pending.map(item => ({ item, attrs: albumResourceAttrs(getItemSourceResource(item)) })), region, deadline)
    : null;
  // Keep caller-owned display arrays unchanged in length. Album detail requests
  // are evidence for matching only and must not leak their tracks into a
  // playlist, Replay list, or profile shelf.
  const evidence = Array.isArray(tracks) ? [...tracks] : [];
  for (let offset = 0; offset < pending.length && Date.now() < deadline; offset += 5) {
    const batch = pending.slice(offset, offset + 5);
    await Promise.all(batch.map(async (item) => {
      let resource = getItemSourceResource(item) ?? entryById.get(item.id);
      if (client && /^l\.[\w.-]+$/.test(String(item.id))) {
        const remaining = Math.max(1, deadline - Date.now());
        const detail = options.albumEvidence
          ? await options.albumEvidence.read(item.id, deadline)
          : await libraryAlbumEvidence(client, item.id, remaining);
        client.check();
        resource = detail ?? resource;
      }
      const albumTracks = toTracks(resource?.relationships?.tracks?.data ?? [], region, 1200);
      for (const track of albumTracks) track.album.id = item.id;
      evidence.push(...albumTracks);
      rows.push({ item, attrs: albumResourceAttrs(resource, {
        artistName: item.artists?.[0]?.name,
        releaseDate: item.released,
        trackCount: item.trackCount,
        catalogId: String(item.id ?? "").split(":")[1],
      }) });
    }));
  }
  if (!rows.length) return albums;
  // UPC requests depend on album identity only. Wait for the song evidence
  // before selecting a release and applying names to the display objects.
  const tracksReady = hydrateJapaneseTrackMeta(evidence, region).then(() =>
    localizeJapaneseTrackTitles(evidence, region, { timeoutMs: Math.max(1, deadline - Date.now()) }));
  await Promise.all([tracksReady, restoreReleaseNames(rows, evidence, region, {
    mixedLibrary: true,
    earlyLookup,
    tracksReady,
    timeoutMs: Math.max(1, deadline - Date.now()),
  })]);
  client?.check();
  return albums;
}

export async function localizeBrowseJapaneseTitles(page, storefront = "", options = {}) {
  if (!page || !Array.isArray(page.sections) || !isJapaneseTitleRestoreEnabled()) return page;
  if (String(storefront ?? "").trim().toLowerCase() === "jp") return page;

  const allTracks = [];
  const allAlbums = [];
  const seenTracks = new Set();
  const appendTracks = (tracks) => {
    for (const track of tracks ?? []) {
      if (!track || seenTracks.has(track)) continue;
      seenTracks.add(track);
      allTracks.push(track);
    }
  };
  for (const section of page.sections) {
    appendTracks(section?.tracks);
    if (Array.isArray(section?.albums)) allAlbums.push(...section.albums);
    for (const playlist of section?.playlists ?? []) appendTracks(playlist?.tracks);
    if (Array.isArray(section?.modes)) {
      for (const mode of section.modes) {
        appendTracks(mode?.tracks);
        if (Array.isArray(mode?.albums)) allAlbums.push(...mode.albums);
        for (const playlist of mode?.playlists ?? []) appendTracks(playlist?.tracks);
      }
    }
  }
  if (allTracks.length) {
    // Browse pages have one final conversion pass. Keep their first render on
    // the original 1.8s budget while allowing artist-specific callers to opt
    // into the longer discography budget explicitly.
    await localizeJapaneseTrackTitles(allTracks, storefront, { timeoutMs: JP_TITLE_TIMEOUT_MS });
  }
  if (allAlbums.length) {
    await localizeJapaneseAlbumTitles(allAlbums, allTracks, storefront, options);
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

// Apple can expose the same UPC with a different number of leading zeroes in
// different storefronts. Keep the original value for requests and use this
// canonical form only for comparisons and cache keys.
function canonicalUpc(value) {
  const raw = String(value ?? "").trim();
  if (!/^\d{8,14}$/.test(raw)) return "";
  return raw.replace(/^0+(?=\d)/, "");
}

function sameUpc(a, b) {
  const left = canonicalUpc(a);
  const right = canonicalUpc(b);
  return Boolean(left && right && left === right);
}

function releaseKeys(item, attrs = {}, storefront = "") {
  const keys = [];
  const rawUpc = String(attrs.upc ?? "").trim();
  const upc = canonicalUpc(rawUpc);
  if (upc) {
    keys.push(JSON.stringify(["upc", upc, attrs.releaseDate ?? "", attrs.trackCount ?? 0]));
    if (rawUpc && rawUpc !== upc) {
      keys.push(JSON.stringify(["upc-raw", rawUpc, attrs.releaseDate ?? "", attrs.trackCount ?? 0]));
    }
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

function releaseCandidateInfo(resource, attrs = {}, ownTracks = []) {
  const jp = resource?.attributes;
  if (!jp || resource?.type !== "albums") return null;
  const upcMatch = sameUpc(jp.upc, attrs.upc);
  const artistMatch = Boolean(
    jp.artistName && attrs.artistName &&
    jp.artistName.trim().toLowerCase() === attrs.artistName.trim().toLowerCase(),
  );
  const dateMatch = Boolean(jp.releaseDate && attrs.releaseDate && jp.releaseDate === attrs.releaseDate);
  const dateCompatible = !jp.releaseDate || !attrs.releaseDate || jp.releaseDate === attrs.releaseDate;
  const jpTrackRows = resource?.relationships?.tracks?.data ?? [];
  const jpTrackCount = Number(jp.trackCount) || jpTrackRows.length;
  const countMatch = Boolean(jpTrackCount && attrs.trackCount && jpTrackCount === attrs.trackCount);
  const jpIsrcs = new Set(
    jpTrackRows
      .map((song) => String(song?.attributes?.isrc ?? "").trim().toUpperCase())
      .filter(Boolean),
  );
  const isrcOverlap = jpIsrcs.size > 0 && (ownTracks ?? []).some((track) => {
    const isrc = String(getCachedTrackMeta(track?.id)?.isrc ?? "").trim().toUpperCase();
    return Boolean(isrc && jpIsrcs.has(isrc));
  });
  const sameRelease = Boolean(
    (upcMatch && countMatch && artistMatch) ||
    (isrcOverlap && (artistMatch || countMatch || dateMatch || upcMatch)) ||
    (dateCompatible && countMatch && (artistMatch || dateMatch || upcMatch)),
  );
  return {
    sameRelease,
    artistMatch,
    dateMatch,
    countMatch,
    isrcOverlap,
    upcMatch,
    score: (isrcOverlap ? 100 : 0) + (upcMatch ? 40 : 0) + (countMatch ? 30 : 0) + (artistMatch ? 20 : 0) + (dateMatch ? 20 : 0),
  };
}

function selectJapaneseRelease(resources, attrs = {}, ownTracks = []) {
  let selected = null;
  for (const resource of Array.isArray(resources) ? resources : []) {
    const name = String(resource?.attributes?.name ?? "").trim();
    if (!HAS_CJK_OR_KANA_RE.test(name)) continue;
    const info = releaseCandidateInfo(resource, attrs, ownTracks);
    if (!info?.sameRelease) continue;
    if (!selected || info.score > selected.info.score) selected = { resource, info };
  }
  return selected;
}

// Only the fields consumed by releaseCandidateInfo and isJapaneseAlbumResource.
// Keep the track relationship (including every ISRC) for ambiguous UPCs.
async function japaneseReleases(query, signal, projected = true) {
  const path = `/v1/catalog/jp/albums?filter%5Bupc%5D=${query}&include=tracks&l=ja`;
  const fields = "&fields%5Bsongs%5D=isrc,audioLocale&fields%5Balbums%5D=name,artistName,releaseDate,trackCount,genreNames,upc,tracks";
  if (!projected) return publicCatalog(path, { signal });
  try {
    return await publicCatalog(path + fields, { signal });
  } catch (err) {
    if (signal?.aborted || (err?.status !== 400 && err?.status !== 422)) throw err;
    return publicCatalog(path, { signal });
  }
}

// The first pass can overlap library detail reads. The final pass requests
// only new codes and always matches against the final per-card identity.
function lookupReleases(rows, region, deadline, initial, projected = true) {
  loadDiskOnce();
  const now = Date.now();
  const pending = new Map();
  for (const { item, attrs = {} } of rows) {
    if (!item?.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
    if (getCachedReleaseName(item, attrs, region, now)) continue;
    const code = String(attrs.upc ?? "").trim();
    const canonical = canonicalUpc(code);
    if (canonical && !pending.has(canonical) && !initial?.requested.has(canonical)) pending.set(canonical, code);
  }

  const matches = initial?.matches ?? new Map();
  const addMatch = (requestedCode, resource) => {
    const key = canonicalUpc(requestedCode);
    if (!key || resource?.type !== "albums" || !resource?.id) return;
    const list = matches.get(key) ?? [];
    if (!list.some((entry) => entry.id === resource.id)) list.push(resource);
    matches.set(key, list);
  };
  // Up to 50 releases per artist view (albums, singles, live and compilations).
  const codes = [...pending.values()].slice(0, 8 * JP_TITLE_BATCH_SIZE);
  const jobs = initial ? [initial.ready] : [];
  for (let i = 0; i < codes.length; i += JP_TITLE_BATCH_SIZE) {
    const batch = codes.slice(i, i + JP_TITLE_BATCH_SIZE);
    const query = encodeURIComponent(batch.join(","));
    jobs.push(japaneseReleases(query, timeoutSignal(Math.max(1, deadline - Date.now())), projected).then((body) => {
      const resources = new Map(
        (body?.data ?? [])
          .filter((resource) => resource?.type === "albums" && resource?.id)
          .map((resource) => [String(resource.id), resource]),
      );
      for (const code of batch) {
        for (const resource of resources.values()) {
          if (sameUpc(code, resource?.attributes?.upc)) addMatch(code, resource);
        }
      }
      const filters = body?.meta?.filters?.upc;
      for (const [requested, references] of Object.entries(filters ?? {})) {
        if (!Array.isArray(references)) continue;
        const code = batch.find((entry) => sameUpc(entry, requested));
        if (!code) continue;
        for (const reference of references) {
          const resource = resources.get(String(reference?.id ?? ""));
          if (resource) addMatch(code, resource);
        }
      }
    }).catch(() => {}));
  }
  return {
    matches,
    requested: new Set(codes.map(canonicalUpc).filter(Boolean)),
    ready: Promise.all(jobs),
  };
}

export async function restoreReleaseNames(rows, tracks, storefront, options = false) {
  const region = String(storefront ?? "").trim().toLowerCase();
  if (region === "jp" || !isJapaneseTitleRestoreEnabled() || !Array.isArray(rows) || !rows.length) return;
  const detail = typeof options === "boolean" ? options : Boolean(options?.detail);
  const mixedLibrary = typeof options === "object" && Boolean(options?.mixedLibrary);
  const legacyLibrary = typeof options === "object" && Boolean(options?.legacyLibrary);
  const artistPage = typeof options === "object" && Boolean(options?.artistPage);
  const explicitBudget = typeof options === "object" ? Number(options?.timeoutMs) : 0;
  const budgetMs = Number.isFinite(explicitBudget) && explicitBudget > 0 ? explicitBudget : JP_TITLE_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  const remainingBudget = () => Math.max(1, deadline - Date.now());
  const tracksReady = typeof options === "object" ? options?.tracksReady : null;

  loadDiskOnce();
  const now = Date.now();
  const japanese = !mixedLibrary && (
    (Array.isArray(tracks) && tracks.some((track) => isEligibleJapaneseRestoreMeta(getCachedTrackMeta(track.id)))) ||
    rows.some(({ item }) => HAS_KANA_RE.test(String(item?.name ?? "")))
  );
  const shouldSearchUpc = mixedLibrary || artistPage || japanese;

  const lookup = shouldSearchUpc
    ? lookupReleases(rows, region, deadline, options?.earlyLookup, !legacyLibrary)
    : null;
  const matches = lookup?.matches ?? new Map();
  if (lookup) await lookup.ready;

  // Artist and library album views can omit UPC or use a different release from the Japanese store.
  // Fetch tracks for unmatched catalog albums so ISRC lookup can verify Japanese recordings safely.
  const byAlbum = new Map();
  if (!detail && shouldSearchUpc && Date.now() < deadline) {
    const idToItemKeys = new Map();
    const fallbackCap = mixedLibrary
      ? 2 * CATALOG_ALBUM_BATCH_SIZE
      : artistPage ? ARTIST_RELEASE_FALLBACK_CAP : 3;
    const fallbackRows = artistPage
      ? [...rows].sort((left, right) => {
        const leftPriority = ["single", "ep"].includes(left?.item?.kind) ? 0 : 1;
        const rightPriority = ["single", "ep"].includes(right?.item?.kind) ? 0 : 1;
        return leftPriority - rightPriority;
      })
      : rows;
    for (const { item, attrs = {} } of fallbackRows) {
      if (!item?.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
      if (!artistPage && item.kind && item.kind !== "album") continue;
      if (getCachedReleaseName(item, attrs, region, now)) continue;
      const code = String(attrs.upc ?? "").trim();
      const candidates = code ? matches.get(canonicalUpc(code)) : undefined;
      if (selectJapaneseRelease(candidates, attrs, [])) continue;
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
          signal: timeoutSignal(remainingBudget()),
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
      if (allFallbackSongs.length && Date.now() < deadline) {
        await localizeJapaneseTrackTitles(allFallbackSongs, region, { timeoutMs: remainingBudget() });
      }
    }
  }
  if (tracksReady) await tracksReady;

  if (!isJapaneseTitleRestoreEnabled()) return;
  let releaseDirty = false;
  const stampedAt = Date.now();
  for (const { item, attrs = {} } of rows) {
    if (!item?.name || HAS_CJK_OR_KANA_RE.test(item.name)) continue;
    const original = item.name;
    const own = detail ? (tracks ?? []) : (tracks ?? []).filter((track) => track.album?.id === item.id);
    const evidence = byAlbum.get(item.id) ?? own;
    const cachedName = getCachedReleaseName(item, attrs, region, stampedAt);
    if (cachedName) {
      item.name = cachedName;
    } else {
      const code = String(attrs.upc ?? "").trim();
      const candidates = code ? matches.get(canonicalUpc(code)) : [];
      const selected = selectJapaneseRelease(candidates, attrs, evidence);
      const jpResource = selected?.resource;
      const jp = jpResource?.attributes;
      const sameRelease = Boolean(selected?.info?.sameRelease);
      const jpVerified = !mixedLibrary || isJapaneseAlbumResource(jpResource, attrs);
      if (sameRelease && jpVerified && HAS_CJK_OR_KANA_RE.test(String(jp.name ?? ""))) {
        item.name = jp.name;
      } else if (
        detail ||
        (
          !selected &&
          evidence.length >= (artistPage && item.kind === "single" ? 1 : 2) &&
          (artistPage || !["single", "ep"].includes(item.kind))
        )
      ) {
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
