// Per-track lyric source rotation hints.
// A refresh records the current external lyric sources. The hint is activated only
// when the same track starts a new playback generation, then remains available for
// retries during that generation.

const STORAGE_KEY = "lyrics-refresh-preferences-v1";
const MAX_PENDING = 128;
const RESTART_DISTANCE_MS = 3000;
const START_POSITION_MS = 1500;
const RUNTIME_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

const EXTERNAL_LYRIC_SOURCES = new Set([
  "amll",
  "netease",
  "qq",
  "kugou",
  "soda",
  "kuwo",
  "migu",
  "deezer",
  "lrclib",
]);

let loaded = false;
let pending = new Map();
let active = null;
let playbackState = {
  key: "",
  track: null,
  playing: false,
  position: 0,
  token: 0,
  awaitingStart: true,
};

function norm(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function artistNames(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((artist) => typeof artist === "string" ? artist : artist?.name)
    .map(norm)
    .filter(Boolean);
}

function albumName(value) {
  if (typeof value === "string") return norm(value);
  return norm(value?.name);
}

function durationSeconds(value) {
  const ms = Number(value) || 0;
  return ms > 0 ? Math.round(ms / 1000) : 0;
}

export function trackIdentity(track = {}, fallbackSource = "") {
  const id = String(track?.id ?? "").trim();
  if (!id) return "";
  const source = String(track?.source ?? fallbackSource ?? "").trim();
  return `${source}|${id}`;
}

export function metadataIdentities({ title = "", name = "", artists = [], album = "", duration = 0 } = {}) {
  const cleanTitle = norm(title || name);
  const cleanArtists = artistNames(artists);
  if (!cleanTitle || !cleanArtists.length) return [];
  const artistKey = cleanArtists.join(",");
  const full = `meta|${cleanTitle}|${artistKey}|${albumName(album)}|${durationSeconds(duration)}`;
  const weak = `meta|${cleanTitle}|${artistKey}`;
  return [...new Set([full, weak])];
}

function sourceParts(value) {
  return String(value ?? "")
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

export function externalLyricSources(value) {
  return [...new Set(sourceParts(value).filter((source) => EXTERNAL_LYRIC_SOURCES.has(source)))];
}

export function isExternalLyricSource(source) {
  return externalLyricSources(source).length > 0;
}

export function sourceIsDemoted(source, preference, role = "original") {
  const values = role === "translation"
    ? preference?.translationSources
    : preference?.originalSources;
  if (!Array.isArray(values) || !values.length) return false;
  const demoted = new Set(values.map((item) => String(item ?? "").trim().toLowerCase()).filter(Boolean));
  return externalLyricSources(source).some((item) => demoted.has(item));
}

function loadPending() {
  if (loaded) return;
  loaded = true;
  pending = new Map();
  try {
    const raw = typeof host?.storage?.get === "function" ? host.storage.get(STORAGE_KEY) : null;
    const entries = Array.isArray(raw) ? raw : Object.values(raw ?? {});
    for (const entry of entries) {
      if (!entry?.key || (!Array.isArray(entry.originalSources) && !Array.isArray(entry.translationSources))) continue;
      const sameRuntime = String(entry.runtimeId ?? "") === RUNTIME_ID;
      pending.set(String(entry.key), {
        key: String(entry.key),
        metaKeys: Array.isArray(entry.metaKeys) ? entry.metaKeys.map(String).filter(Boolean) : [],
        originalSources: Array.isArray(entry.originalSources) ? [...new Set(entry.originalSources.map(String).filter(Boolean))] : [],
        translationSources: Array.isArray(entry.translationSources) ? [...new Set(entry.translationSources.map(String).filter(Boolean))] : [],
        minToken: sameRuntime && Number.isFinite(Number(entry.minToken)) ? Number(entry.minToken) : 0,
        createdAt: Number(entry.createdAt) || Date.now(),
        runtimeId: RUNTIME_ID,
      });
    }
  } catch {
    pending = new Map();
  }
}

function persistPending() {
  if (typeof host?.storage?.set !== "function") return;
  try {
    if (!pending.size) {
      host.storage.remove?.(STORAGE_KEY);
      return;
    }
    host.storage.set(STORAGE_KEY, [...pending.values()].map((entry) => ({
      key: entry.key,
      metaKeys: entry.metaKeys,
      originalSources: entry.originalSources,
      translationSources: entry.translationSources,
      minToken: entry.minToken,
      createdAt: entry.createdAt,
      runtimeId: entry.runtimeId,
    })));
  } catch {
    // Rotation hints are best effort. The current process still keeps the memory copy.
  }
}

function trimPending() {
  while (pending.size > MAX_PENDING) {
    const oldest = [...pending.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!oldest) break;
    pending.delete(oldest.key);
  }
}

function mergedSources(oldValues, nextValues) {
  return [...new Set([...(oldValues ?? []), ...(nextValues ?? [])])]
    .map((value) => String(value).trim().toLowerCase())
    .filter(Boolean);
}

export function rememberRefreshPreference(track = {}, provenance = {}, fallbackSource = "") {
  loadPending();
  const key = trackIdentity(track, fallbackSource);
  if (!key) return null;
  const originalSources = externalLyricSources(provenance?.lyricSource);
  const translationSources = externalLyricSources(provenance?.translationSource);
  if (!originalSources.length && !translationSources.length) return null;

  const old = pending.get(key);
  const metaKeys = metadataIdentities({
    title: track?.name,
    artists: track?.artists,
    album: track?.album,
    duration: track?.duration,
  });
  const entry = {
    key,
    metaKeys: [...new Set([...(old?.metaKeys ?? []), ...metaKeys])],
    originalSources: mergedSources(old?.originalSources, originalSources),
    translationSources: mergedSources(old?.translationSources, translationSources),
    minToken: Math.max(Number(old?.minToken) || 0, playbackState.token),
    createdAt: Date.now(),
    runtimeId: RUNTIME_ID,
  };
  pending.set(key, entry);
  trimPending();
  persistPending();
  return {
    originalSources: entry.originalSources,
    translationSources: entry.translationSources,
  };
}

function sameMeta(keys, entry) {
  if (!keys.length || !entry?.metaKeys?.length) return false;
  const available = new Set(entry.metaKeys);
  return keys.some((key) => available.has(key));
}

export function activeLyricsPreference({ id = "", title = "", name = "", artists = [], album = "", duration = 0 } = {}, fallbackSource = "") {
  const currentKey = playbackState.key;
  if (!active || !currentKey || active.key !== currentKey || active.token !== playbackState.token) return null;
  const key = id ? trackIdentity({ id, source: fallbackSource }, fallbackSource) : "";
  const metaKeys = metadataIdentities({ title, name, artists, album, duration });
  if (key && key !== active.key && !sameMeta(metaKeys, active)) return null;
  if (!key && !sameMeta(metaKeys, active)) return null;
  return {
    originalSources: [...active.originalSources],
    translationSources: [...active.translationSources],
  };
}

export function playbackGeneration() {
  return playbackState.token;
}

export function observeLyricsPlayback({ track = null, playing = false, position = 0 } = {}, fallbackSource = "") {
  const key = track ? trackIdentity(track, fallbackSource) : "";
  const nextPosition = Math.max(0, Number(position) || 0);
  const nextPlaying = Boolean(playing);
  const trackChanged = key !== playbackState.key;
  const previousPosition = playbackState.position;

  if (trackChanged) {
    if (active && active.key !== key) active = null;
    playbackState = {
      key,
      track,
      playing: nextPlaying,
      position: nextPosition,
      token: playbackState.token,
      awaitingStart: Boolean(key),
    };
  } else {
    if (nextPosition + RESTART_DISTANCE_MS < previousPosition) {
      playbackState.awaitingStart = true;
    }
    playbackState.track = track || playbackState.track;
  }

  const startsNewPlayback = Boolean(
    key && nextPlaying && playbackState.awaitingStart && nextPosition <= START_POSITION_MS,
  );
  let activated = null;
  if (startsNewPlayback) {
    playbackState.token += 1;
    playbackState.awaitingStart = false;
    active = null;
    loadPending();
    const entry = pending.get(key);
    if (entry && playbackState.token > entry.minToken) {
      activated = {
        key,
        token: playbackState.token,
        metaKeys: entry.metaKeys,
        originalSources: entry.originalSources,
        translationSources: entry.translationSources,
      };
      active = activated;
      pending.delete(key);
      persistPending();
    }
  } else if (key && nextPlaying && playbackState.awaitingStart && nextPosition > START_POSITION_MS) {
    // A callback arriving after the song is already underway establishes the current
    // playback generation without consuming a refresh hint meant for the next start.
    playbackState.awaitingStart = false;
  }

  playbackState.playing = nextPlaying;
  playbackState.position = nextPosition;
  return activated;
}

export function resetLyricsPreferenceState({ clearStored = true } = {}) {
  loaded = false;
  pending.clear();
  active = null;
  playbackState = {
    key: "",
    track: null,
    playing: false,
    position: 0,
    token: 0,
    awaitingStart: true,
  };
  if (clearStored) {
    try {
      host?.storage?.remove?.(STORAGE_KEY);
    } catch {
      // Ignore unavailable storage during teardown.
    }
  }
}

