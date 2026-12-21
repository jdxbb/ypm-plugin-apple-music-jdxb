// In-memory LRU track metadata cache for multi-source lyrics resolution.
// Stores non-sensitive catalog/track display metadata only; cleared on session reset.

const MAX_META_ENTRIES = 2000;
const metaCache = new Map();

function normalizeArtists(artists) {
  if (!Array.isArray(artists)) {
    const single = String(artists ?? "").trim();
    return single ? [single] : [];
  }
  return artists
    .map((entry) => (typeof entry === "string" ? entry : entry?.name ?? ""))
    .map((name) => String(name).trim())
    .filter(Boolean);
}

function normalizeAltTitles(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const clean = String(raw ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function rememberTrackMeta(id, meta) {
  const key = String(id ?? "").trim();
  const title = String(meta?.title ?? "").trim();
  if (!key || !title) return;
  const prev = metaCache.get(key);
  const altTitles = normalizeAltTitles([
    ...(prev?.altTitles ?? []),
    ...(Array.isArray(meta?.altTitles) ? meta.altTitles : []),
  ]);
  const nextArtists = normalizeArtists(meta?.artists);
  const nextAlbum = String(meta?.album ?? "").trim();
  const nextIsrc = String(meta?.isrc ?? "").trim().toUpperCase();
  const nextAudioLocale = String(meta?.audioLocale ?? "").trim();
  const nextHasLyrics = typeof meta?.hasLyrics === "boolean" ? meta.hasLyrics : prev?.hasLyrics;
  const entry = {
    id: key,
    title,
    artists: nextArtists.length ? nextArtists : (prev?.artists ?? []),
    album: nextAlbum || prev?.album || "",
    duration: Number.isFinite(meta?.duration) && meta.duration > 0 ? Math.round(meta.duration) : (prev?.duration ?? 0),
    isrc: nextIsrc || prev?.isrc || "",
    audioLocale: nextAudioLocale || prev?.audioLocale || "",
    ...(typeof nextHasLyrics === "boolean" ? { hasLyrics: nextHasLyrics } : {}),
    ...(altTitles.length ? { altTitles } : {}),
  };
  if (metaCache.has(key)) metaCache.delete(key);
  metaCache.set(key, entry);
  while (metaCache.size > MAX_META_ENTRIES) {
    const oldest = metaCache.keys().next().value;
    metaCache.delete(oldest);
  }
}

export function addTrackAltTitle(id, altTitle) {
  const key = String(id ?? "").trim();
  const clean = String(altTitle ?? "").trim();
  if (!key || !clean || !metaCache.has(key)) return;
  const entry = metaCache.get(key);
  const merged = normalizeAltTitles([...(entry.altTitles ?? []), clean]);
  metaCache.delete(key);
  metaCache.set(key, { ...entry, altTitles: merged });
}

export function getCachedTrackMeta(id) {
  const key = String(id ?? "").trim();
  if (!key || !metaCache.has(key)) return null;
  const entry = metaCache.get(key);
  metaCache.delete(key);
  metaCache.set(key, entry);
  return entry;
}

export function clearTrackMetaCache() {
  metaCache.clear();
}

export function extractSongResourceMeta(resource) {
  const a = resource?.attributes ?? {};
  const linked = resource?.relationships?.catalog?.data?.find((item) => item?.type === "songs");
  const ca = linked?.attributes ?? {};
  const title = String(a.name ?? ca.name ?? "").trim();
  if (!title) return null;
  const artistNames = (resource?.relationships?.artists?.data ?? [])
    .map((entry) => entry?.attributes?.name)
    .filter((name) => typeof name === "string" && name.trim());
  const fallbackArtist = String(a.artistName ?? ca.artistName ?? "").trim();
  const artists = artistNames.length ? artistNames : (fallbackArtist ? [fallbackArtist] : []);
  const album = String(
    resource?.relationships?.albums?.data?.[0]?.attributes?.name ??
    a.albumName ??
    ca.albumName ??
    "",
  ).trim();
  const duration = Number(a.durationInMillis ?? ca.durationInMillis ?? 0) || 0;
  const isrc = String(a.isrc ?? ca.isrc ?? "").trim().toUpperCase();
  const audioLocale = String(a.audioLocale ?? ca.audioLocale ?? "").trim();
  const hasLyrics = typeof a.hasLyrics === "boolean"
    ? a.hasLyrics
    : typeof ca.hasLyrics === "boolean"
      ? ca.hasLyrics
      : undefined;
  const catalogId = typeof resource?.id === "string" && /^\d+$/.test(resource.id)
    ? resource.id
    : typeof linked?.id === "string" && /^\d+$/.test(linked.id)
      ? linked.id
      : "";
  return {
    title,
    artists,
    album,
    duration,
    isrc,
    audioLocale,
    ...(typeof hasLyrics === "boolean" ? { hasLyrics } : {}),
    catalogId,
  };
}
