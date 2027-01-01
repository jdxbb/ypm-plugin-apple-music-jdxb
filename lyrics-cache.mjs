// Two-layer persistent lyrics cache (L1 in-memory LRU + L2 host.files disk persistence).
// Covers both `lyrics({ id })` and `lookupLyrics(meta)` so replaying any song returns in < 1ms
// without re-fetching third-party lyrics sources, including across YesPlayMusic restarts.

const LEGACY_CACHE_FILES = ["lyrics-cache-v1.json", "lyrics-cache-v2.json", "lyrics-cache-v3.json"];
const CACHE_FILE = "lyrics-cache-v4.json";
const CACHE_SCHEMA_VERSION = 4;
const MAX_MEM_ENTRIES = 500;
const MAX_DISK_ENTRIES = 400;
const MAX_DISK_BYTES = 12 * 1024 * 1024;
const ENTRY_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const memCache = new Map();
let diskLoaded = false;

function hasHostFiles() {
  return typeof host?.files?.readText === "function" && typeof host?.files?.write === "function";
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
    for (const entry of parsed.entries) {
      if (!entry?.k || !Array.isArray(entry.lines) || !entry.lines.length) continue;
      if (now - (Number(entry.at) || 0) > ENTRY_TTL_MS) continue;
      memCache.set(entry.k, {
        needsAI: Boolean(entry.ai),
        refreshPinned: Boolean(entry.rp),
        lines: entry.lines,
        lyricSource: String(entry.ls ?? ""),
        translationSource: String(entry.ts ?? ""),
        at: Number(entry.at) || now,
      });
    }
    trimMemory();
  } catch {
    // Ignore corrupted cache file and start fresh.
  }
}

function trimMemory() {
  while (memCache.size > MAX_MEM_ENTRIES) {
    const oldest = memCache.keys().next().value;
    memCache.delete(oldest);
  }
}

function persistDisk() {
  if (!hasHostFiles()) return;
  try {
    const all = [...memCache.entries()].slice(-MAX_DISK_ENTRIES);
    const payload = {
      v: CACHE_SCHEMA_VERSION,
      entries: all.map(([k, v]) => ({
        k,
        at: v.at,
        ...(v.needsAI ? {ai:true} : {}),
        ...(v.refreshPinned ? {rp:true} : {}),
        ls: v.lyricSource || "",
        ts: v.translationSource || "",
        lines: v.lines,
      })),
    };
    let text = JSON.stringify(payload);
    while (text.length > MAX_DISK_BYTES && payload.entries.length > 10) {
      payload.entries = payload.entries.slice(Math.ceil(payload.entries.length / 4));
      text = JSON.stringify(payload);
    }
    host.files.write(CACHE_FILE, text);
  } catch {
    // Best-effort disk persistence; memory cache remains active.
  }
}

const norm = value => String(value ?? "").trim().toLowerCase().replace(/\s+/g, " ");

function lyricIdentity(title, artists) {
  const names = Array.isArray(artists)
    ? artists.map(a => norm(typeof a === "string" ? a : a?.name)).filter(Boolean).join(",")
    : norm(artists);
  return `|${norm(title)}|${names}|`;
}

export function lyricsCacheKey({ kind, id = "", title = "", artists = [], album = "", duration = 0, mode, targetLang, translateMode }) {
  const settingsSig = `${mode}|${targetLang || "none"}|${translateMode || "off"}`;
  if (kind === "id" && id) {
    return `id|${settingsSig}|${id}`;
  }
  const durMs = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0;
  return `meta|${settingsSig}${lyricIdentity(title, artists)}${norm(album)}|${durMs}`;
}

// A refresh result also gets a stable companion key that deliberately omits the
// request-specific AI/deferred suffix. Host prefetch and playback calls can use
// different variants while referring to the same track and settings.
export function lyricsRotationCacheKey(spec = {}) {
  return lyricsCacheKey({
    ...spec,
    translateMode: String(spec?.translateMode ?? "").replace(/\|ai-v\d+:[^|]+$/, ""),
  }).replace(/^(id|meta)\|/, "$1|rotated|");
}

export function getCachedLyrics(key) {
  if (!key) return null;
  loadDiskOnce();
  if (!memCache.has(key)) return null;
  const entry = memCache.get(key);
  if (Date.now() - entry.at > ENTRY_TTL_MS) {
    memCache.delete(key);
    return null;
  }
  // Refresh LRU recency.
  memCache.delete(key);
  memCache.set(key, entry);
  return {
    ...(entry.needsAI ? {needsAI:true} : {}),
    lines: entry.lines,
    lyricSource: entry.lyricSource || "",
    translationSource: entry.translationSource || "",
  };
}

export function putCachedLyrics(key, value) {
  const lines = Array.isArray(value) ? value : value?.lines;
  if (!key || !Array.isArray(lines) || !lines.length) return;
  const lyricSource = Array.isArray(value) ? "" : String(value?.lyricSource ?? "");
  const translationSource = Array.isArray(value) ? "" : String(value?.translationSource ?? "");
  const refreshPinned = !Array.isArray(value) && value?.refreshPinned === true;
  loadDiskOnce();
  const existing = memCache.get(key);
  if (existing?.refreshPinned && !refreshPinned) return;
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, {
    lines,
    needsAI:Boolean(value.needsAI),
    refreshPinned,
    lyricSource,
    translationSource,
    at: Date.now(),
  });
  trimMemory();
  persistDisk();
}

function trackKeyMatches(key, cleanId, identity, hasTitle = true) {
  const matchesMeta = hasTitle && Boolean(identity) && key.startsWith("meta|") && key.includes(identity);
  const storedId = key.replace(/\|deferred$/, "").split("|").pop();
  const matchId = Boolean(cleanId) && key.startsWith("id|") && (storedId === cleanId || storedId.endsWith(`:${cleanId}`));
  return matchId || matchesMeta;
}

export function peekLyricsProvenance({ id = "", title = "", artists = [] } = {}) {
  loadDiskOnce();
  const cleanId = String(id).trim();
  const identity = lyricIdentity(title, artists);
  let best = null;
  for (const [key, entry] of memCache.entries()) {
    if (!trackKeyMatches(key, cleanId, identity, Boolean(norm(title)))) continue;
    if (!entry?.lyricSource && !entry?.translationSource) continue;
    if (!best || (Number(entry.at) || 0) > (Number(best.at) || 0)) {
      best = entry;
    }
  }
  return best
    ? { lyricSource: best.lyricSource || "", translationSource: best.translationSource || "" }
    : null;
}

export function evictLyricsForTrack({ id = "", title = "", artists = [] } = {}, pending) {
  loadDiskOnce();
  const cleanId = String(id).trim();
  const identity = lyricIdentity(title, artists);
  const matchesMeta = key => norm(title) && key.startsWith("meta|") && key.includes(identity);
  for (const key of pending?.keys() ?? []) {
    if ((key.startsWith("id|") && key.split("|")[2] === cleanId) || matchesMeta(key)) pending.delete(key);
  }
  let removed = 0;
  for (const key of memCache.keys()) {
    if (trackKeyMatches(key, cleanId, identity, Boolean(norm(title)))) {
      memCache.delete(key);
      removed++;
    }
  }
  if (removed > 0) persistDisk();
  return removed;
}

export function resetLyricsCache({ clearDisk = false } = {}) {
  memCache.clear();
  diskLoaded = false;
  if (clearDisk && typeof host?.files?.remove === "function") {
    for (const file of [CACHE_FILE, ...LEGACY_CACHE_FILES]) {
      try {
        host.files.remove(file);
      } catch {
        // Ignore cleanup failures.
      }
    }
  }
}
