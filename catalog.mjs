import { withDeadline } from "./net-guard.mjs";
import { accountStorefront, hasSession, onSessionReset, personalClient, publicCatalog, similarCacheVersion } from "./account.mjs";
import { diagEvent, diagState } from "./diag.mjs";
import { localizeJapaneseAlbumTitles, localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { isCatalogSong, toItem, toTracks } from "./models.mjs";
import { pageOffset, visiblePages } from "./pagination.mjs";
import { noteActive } from "./stats.mjs";

const musicOrigin = "https://music.apple.com";
const results = visiblePages();
const libraryResults = visiblePages();
onSessionReset(() => libraryResults.clear());
const types = new Map([
  ["tracks", "songs"], ["albums", "albums"], ["artists", "artists"], ["playlists", "playlists"],
]);
const libraryScope = /^(?:lib|library|资料库)\s*[:：]\s*(.+)$/i;
const similarResultLimit = 20;
const similarBudgetMs = 26000;
const stationBudgetMs = 13000;
const directoryBudgetMs = 8500;
const similarStationLimit = 10;
const similarSeedArtistLimit = 3;
const similarRelatedArtistLimit = 4;
const similarArtistSongLimit = 15;
const similarRelatedSongLimit = 8;
const similarAlbumSongLimit = 12;

export function catalogStorefront() {
  const value = host.setting("storefront").trim().toLowerCase();
  return /^[a-z]{2}$/.test(value) ? value : accountStorefront() || "us";
}

export async function equivalentSongs(storefront, ids) {
  const matches = new Map();
  if (!/^[a-z]{2}$/.test(storefront)) return matches;
  const unique = [...new Set(ids.filter(isCatalogSong))];
  for (let offset = 0; offset < unique.length; offset += 100) {
    const batch = unique.slice(offset, offset + 100);
    const params = new URLSearchParams({ "filter[equivalents]": batch.join(",") });
    const response = await publicCatalog(`/v1/catalog/${storefront}/songs?${params}`).catch((err) => {
      if (err.code !== "unavailable") throw err;
      return null;
    });
    const byId = new Map((response?.data ?? []).filter((song) => song?.type === "songs").map((song) => [song.id, song]));
    const equivalents = response?.meta?.filters?.equivalents;
    for (const id of batch) {
      const candidates = equivalents?.[id];
      const match = Array.isArray(candidates) && candidates.find((song) => song?.type === "songs" && isCatalogSong(song.id));
      if (match) matches.set(id, { id: match.id, resource: byId.get(match.id) });
    }
  }
  return matches;
}

export function parseCatalogId(value, kind) {
  if (typeof value !== "string") return null;
  const parts = /^(?:([a-z]{2}):)?(.+)$/.exec(value);
  if (!parts) return null;
  const [, country, id] = parts;
  if (!(kind === "playlists" ? /^pl\.[\w.-]+$/ : /^\d+$/).test(id)) return null;
  return { id, storefront: country || catalogStorefront() };
}

export function parseMusicLink(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }

  if (url.origin !== musicOrigin || url.username || url.password) return null;
  const route = /^\/([a-z]{2})\/(song|album|artist|playlist)\/(?:[^/]+\/)?([\w.-]+)\/?$/.exec(url.pathname);
  if (!route) return null;
  const [, storefront, type, id] = route;
  if (!parseCatalogId(`${storefront}:${id}`, `${type}s`)) return null;
  const linkedSong = type === "album" ? url.searchParams.get("i") : null;
  if (linkedSong !== null && !isCatalogSong(linkedSong)) return null;
  return { storefront, type: linkedSong ? "song" : type, id: linkedSong ?? id, url: url.href };
}

export async function search({ query = "", kind = "tracks", offset = 0 } = {}) {
  const term = query.trim();
  const type = types.get(kind);
  const empty = type ? { [kind]: [], more: false } : { more: false };
  if (!type || !term) return empty;

  noteActive();
  offset = pageOffset(offset);
  const scoped = libraryScope.exec(term);
  if (scoped) {
    const libraryTerm = scoped[1].trim();
    if (!libraryTerm) return empty;
    const client = personalClient();
    const libraryType = `library-${type}`;
    const params = new URLSearchParams({ term: libraryTerm, types: libraryType, limit: "25" });
    const { items, more } = await libraryResults.read({
      offset,
      get: client.get,
      first: `/v1/me/library/search?${params}`,
      select: (body) => body?.results?.[libraryType],
      map: (entries) => type === "songs"
        ? toTracks(entries, client.storefront)
        : entries.filter((item) => item?.type === libraryType).map((item) => toItem(item, client.storefront)),
    });
    if (kind === "tracks") await localizeJapaneseTrackTitles(items, client.storefront);
    if (kind === "albums") await localizeJapaneseAlbumTitles(items, [], client.storefront, { client });
    client.check();
    return { [kind]: items, more };
  }

  const storefront = catalogStorefront();
  const link = parseMusicLink(term);
  const map = (region, size) => (items) => type === "songs" ? toTracks(items, region, size)
    : items.filter((item) => item?.type === type).map((item) => toItem(item, region, size));

  if (!link) {
    const params = new URLSearchParams({ term, types: type, limit: "25" });
    if (type === "songs" || type === "albums") params.set(`include[${type}]`, type === "songs" ? "artists,albums" : "artists");
    const { items, more } = await results.read({
      offset,
      get: publicCatalog,
      first: `/v1/catalog/${storefront}/search?${params}`,
      select: (body) => body?.results?.[type],
      map: map(storefront),
    });
    if (kind === "tracks") await localizeJapaneseTrackTitles(items, storefront);
    if (kind === "albums") await localizeJapaneseAlbumTitles(items, [], storefront, { client: hasSession() ? personalClient() : null });
    return { [kind]: items, more };
  }

  const albumTracks = link.type === "album" && kind === "tracks";
  if (!albumTracks && (offset || `${link.type}s` !== type)) return empty;
  const resource = albumTracks ? `albums/${link.id}/tracks?limit=100&include=artists,albums`
    : `${type}/${link.id}${type === "songs" ? "?include=artists,albums" : ""}`;
  for (const region of new Set([link.storefront, storefront])) {
    try {
      const { items, more } = await results.read({
        offset,
        get: publicCatalog,
        first: `/v1/catalog/${region}/${resource}`,
        map: map(region, 1600),
      });
      if (items.length) {
        if (kind === "tracks") await localizeJapaneseTrackTitles(items, region);
        if (kind === "albums") await localizeJapaneseAlbumTitles(items, [], region, { client: hasSession() ? personalClient() : null });
        return { [kind]: items, more };
      }
    } catch (err) {
      if (err.code !== "unavailable") throw err;
    }
  }
  return empty;
}

function normalizedSimilarityText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function numericSongId(resource) {
  return resource?.type === "songs" && isCatalogSong(String(resource.id ?? ""))
    ? String(resource.id)
    : "";
}

function resourceArtists(resource) {
  const attributes = resource?.attributes ?? {};
  const relationships = resource?.relationships?.artists?.data ?? [];
  const ids = relationships
    .filter((item) => item?.type === "artists" && isCatalogSong(String(item.id ?? "")))
    .map((item) => String(item.id));
  const names = relationships
    .map((item) => normalizedSimilarityText(item?.attributes?.name))
    .filter(Boolean);
  if (typeof attributes.artistName === "string" && attributes.artistName.trim()) {
    names.push(normalizedSimilarityText(attributes.artistName));
  }
  return { ids: [...new Set(ids)], names: [...new Set(names)] };
}

function resourceAlbumKey(resource) {
  const album = resource?.relationships?.albums?.data?.find((item) =>
    item?.type === "albums" || item?.type === "library-albums");
  if (album?.type === "albums" && String(album.id ?? "")) return `id:${album.id}`;
  const name = normalizedSimilarityText(resource?.attributes?.albumName);
  return name ? `name:${name}` : "";
}

function resourceRecordingKey(resource) {
  const attributes = resource?.attributes ?? {};
  const isrc = typeof attributes.isrc === "string" ? attributes.isrc.trim().toUpperCase() : "";
  if (isrc) return `isrc:${isrc}`;
  const title = normalizedSimilarityText(attributes.name);
  const artist = normalizedSimilarityText(attributes.artistName);
  const duration = Number(attributes.durationInMillis);
  const durationBucket = Number.isFinite(duration) && duration > 0 ? Math.round(duration / 5000) : 0;
  return title && artist ? `meta:${title}:${artist}:${durationBucket}` : "";
}

function resourceGenres(resource) {
  return new Set((resource?.attributes?.genreNames ?? [])
    .filter((genre) => typeof genre === "string")
    .map(normalizedSimilarityText)
    .filter(Boolean));
}

function resourceReleaseYear(resource) {
  const match = /^(\d{4})/.exec(String(resource?.attributes?.releaseDate ?? ""));
  return match ? Number(match[1]) : 0;
}

function similarityCandidate(resource, source, rank, storefront) {
  const id = numericSongId(resource);
  if (!id) return null;
  const track = toTracks([resource], storefront)[0];
  if (!track?.id || track.unavailable) return null;
  const artists = resourceArtists(resource);
  return {
    resource,
    track,
    id: track.id,
    source,
    rank,
    recordingKey: resourceRecordingKey(resource) || `id:${track.id}`,
    albumKey: resourceAlbumKey(resource),
    artistIds: new Set(artists.ids),
    artistNames: new Set(artists.names),
    genres: resourceGenres(resource),
    duration: Number(resource?.attributes?.durationInMillis) || 0,
    releaseYear: resourceReleaseYear(resource),
  };
}

function similarityCandidateSourceWeight(source) {
  if (source === "station") return 1;
  if (source === "artist") return 0.54;
  if (source === "related-artist") return 0.48;
  return 0.40;
}

function similarityRankSignal(rank) {
  return 1 / Math.log2(Math.max(2, Number(rank) + 2));
}

function similarityOverlap(left, right) {
  if (!left.size || !right.size) return 0.5;
  let common = 0;
  for (const value of left) if (right.has(value)) common++;
  return common / new Set([...left, ...right]).size;
}

function similarityMetadataScore(seed, candidate) {
  const seedArtists = resourceArtists(seed);
  const candidateArtistScore = similarityOverlap(
    new Set([...seedArtists.ids, ...seedArtists.names]),
    new Set([...candidate.artistIds, ...candidate.artistNames]),
  );
  const genreScore = similarityOverlap(resourceGenres(seed), candidate.genres);
  const seedDuration = Number(seed?.attributes?.durationInMillis) || 0;
  const durationScore = seedDuration && candidate.duration
    ? Math.min(seedDuration, candidate.duration) / Math.max(seedDuration, candidate.duration)
    : 0.5;
  const seedYear = resourceReleaseYear(seed);
  const releaseScore = seedYear && candidate.releaseYear
    ? 1 / (1 + Math.abs(seedYear - candidate.releaseYear))
    : 0.5;
  const seedRating = seed?.attributes?.contentRating;
  const candidateRating = candidate.resource?.attributes?.contentRating;
  const versionScore = seedRating && candidateRating ? (seedRating === candidateRating ? 1 : 0.3) : 0.5;
  return 0.35 * candidateArtistScore
    + 0.25 * genreScore
    + 0.15 * durationScore
    + 0.10 * releaseScore
    + 0.15 * versionScore;
}

function similarityBaseScore(seed, candidate) {
  const source = similarityCandidateSourceWeight(candidate.source);
  return source * (0.7 + 0.3 * similarityRankSignal(candidate.rank))
    + 0.15 * similarityMetadataScore(seed, candidate);
}

function similaritySelectionPenalty(candidate, selected) {
  const sameArtist = candidate.artistIds.size || candidate.artistNames.size
    ? selected.filter((item) => similarityOverlap(
      new Set([...candidate.artistIds, ...candidate.artistNames]),
      new Set([...item.artistIds, ...item.artistNames]),
    ) > 0).length
    : 0;
  const sameAlbum = candidate.albumKey ? selected.filter((item) => item.albumKey === candidate.albumKey).length : 0;
  let penalty = 0;
  if (sameAlbum >= 2) penalty += 0.18 * (sameAlbum - 1);
  if (sameArtist >= 3) penalty += 0.14 * (sameArtist - 2);
  if (sameArtist >= 4) penalty += 0.35;
  return penalty;
}

function dedupeSimilarityCandidates(seed, candidates) {
  const seedId = numericSongId(seed);
  const seedRecording = resourceRecordingKey(seed);
  const best = new Map();
  for (const candidate of candidates) {
    if (!candidate || candidate.id === seedId || (seedRecording && candidate.recordingKey === seedRecording)) continue;
    const key = candidate.recordingKey || `id:${candidate.id}`;
    const previous = best.get(key);
    if (!previous || similarityBaseScore(seed, candidate) > similarityBaseScore(seed, previous)) {
      best.set(key, candidate);
    }
  }
  return [...best.values()];
}

function selectDiverseSimilarityCandidates(seed, candidates, limit, already = []) {
  const remaining = [...candidates];
  const selected = [...already];
  while (selected.length < limit && remaining.length) {
    let bestIndex = 0;
    let bestScore = -Infinity;
    for (let index = 0; index < remaining.length; index++) {
      const candidate = remaining[index];
      const score = similarityBaseScore(seed, candidate)
        - similaritySelectionPenalty(candidate, selected);
      if (score > bestScore || (score === bestScore && String(candidate.id) < String(remaining[bestIndex]?.id ?? ""))) {
        bestScore = score;
        bestIndex = index;
      }
    }
    selected.push(remaining.splice(bestIndex, 1)[0]);
  }
  return selected;
}

function shuffleSimilarityCandidates(candidates) {
  const shuffled = [...candidates];
  for (let index = shuffled.length - 1; index > 0; index--) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
  }
  return shuffled;
}

async function fetchSongStationCandidates(storefront, id, client, request) {
  if (!client) return { resources: [], status: "skipped" };
  try {
    const path = `/v1/catalog/${storefront}`;
    const stationResult = await request((signal) => publicCatalog(`${path}/songs/${id}/station?limit=1`, { signal }));
    const station = stationResult?.data?.find((item) => item?.type === "stations" && String(item.id ?? ""));
    if (!station?.id) return { resources: [], status: "no_station" };
    const body = await request((signal) => client.post(
      `/v1/me/stations/next-tracks/${encodeURIComponent(station.id)}?limit=${similarStationLimit}`,
      undefined, { signal },
    ));
    client.check();
    return {
      resources: (body?.data ?? []).filter((item) => item?.type === "songs"),
      status: "ok",
    };
  } catch (err) {
    return { resources: [], status: err?.code === "signIn" ? "auth" : "error" };
  }
}

function seedArtistIds(seed) {
  return (seed?.relationships?.artists?.data ?? [])
    .filter((item) => item?.type === "artists" && isCatalogSong(String(item.id ?? "")))
    .map((item) => String(item.id))
    .filter((id, index, ids) => ids.indexOf(id) === index)
    .slice(0, similarSeedArtistLimit);
}

async function fetchSeedArtistCandidates(storefront, seed, get) {
  const path = `/v1/catalog/${storefront}`;
  const artistIds = seedArtistIds(seed);
  const candidates = [];
  const relatedIds = [];
  const artistResults = await Promise.allSettled(artistIds.map((artistId) =>
    get(`${path}/artists/${artistId}?views=top-songs,similar-artists`)));
  for (const result of artistResults) {
    if (result.status !== "fulfilled") continue;
    const view = result.value?.data?.[0]?.views;
    for (const [rank, item] of (view?.["top-songs"]?.data ?? []).entries()) {
      if (rank >= similarArtistSongLimit) break;
      candidates.push({ resource: item, source: "artist", rank });
    }
    for (const item of view?.["similar-artists"]?.data ?? []) {
      const id = item?.type === "artists" && isCatalogSong(String(item.id ?? "")) ? String(item.id) : "";
      if (id && !artistIds.includes(id) && !relatedIds.includes(id)) relatedIds.push(id);
      if (relatedIds.length >= similarRelatedArtistLimit) break;
    }
  }
  return { candidates, relatedIds };
}

async function fetchRelatedCandidates(path, relatedIds, get) {
  const candidates = [];
  const relatedResults = await Promise.allSettled(relatedIds.slice(0, similarRelatedArtistLimit).map((artistId) =>
    get(`${path}/artists/${artistId}/view/top-songs?limit=${similarRelatedSongLimit}`)));
  for (const result of relatedResults) {
    if (result.status !== "fulfilled") continue;
    for (const [rank, item] of (result.value?.data ?? []).entries()) {
      if (rank >= similarRelatedSongLimit) break;
      candidates.push({ resource: item, source: "related-artist", rank });
    }
  }
  return candidates;
}

async function fetchAlbumFallbackCandidates(storefront, seed, get) {
  const album = seed?.relationships?.albums?.data?.find((item) =>
    item?.type === "albums" && isCatalogSong(String(item.id ?? "")));
  if (!album) return [];
  try {
    const path = `/v1/catalog/${storefront}`;
    const body = await get(`${path}/albums/${album.id}/tracks?limit=100&include=artists,albums`);
    const seedTrackNumber = Number(seed?.attributes?.trackNumber);
    const songs = (body?.data ?? []).filter((item) => item?.type === "songs");
    songs.sort((left, right) => {
      if (!Number.isFinite(seedTrackNumber)) return 0;
      const leftNumber = Number(left?.attributes?.trackNumber);
      const rightNumber = Number(right?.attributes?.trackNumber);
      return Math.abs(leftNumber - seedTrackNumber) - Math.abs(rightNumber - seedTrackNumber);
    });
    return songs.slice(0, similarAlbumSongLimit).map((resource, rank) => ({ resource, source: "album", rank }));
  } catch {
    return [];
  }
}

export async function similar({ id } = {}) {
  if (!isCatalogSong(id)) return [];
  const storefront = accountStorefront() || catalogStorefront();
  const path = `/v1/catalog/${storefront}`;
  const client = hasSession() ? personalClient() : null;
  const deadline = Date.now() + similarBudgetMs;
  let failure;
  async function request(until, operation) {
    client?.check();
    try {
      return await withDeadline(Math.min(deadline, until), operation);
    } catch (err) {
      if (err?.code !== "unavailable") failure ??= err;
      throw err;
    }
  }
  const get = (route) => request(Date.now() + directoryBudgetMs, (signal) => publicCatalog(route, { signal }));
  try {
    const song = await request(Date.now() + 15_000, (signal) =>
      publicCatalog(`${path}/songs/${id}?include=artists,albums`, { signal }));
    client?.check();
    const seed = song?.data?.find((item) => item?.type === "songs" && String(item.id) === String(id));
    if (!seed) return [];

    const stationDeadline = Date.now() + stationBudgetMs;
    // At most ten station tracks can contribute to a twenty-track page.
    const [stationResult, directory] = await Promise.all([
      fetchSongStationCandidates(storefront, id, client, (operation) => request(stationDeadline, operation)),
      fetchSeedArtistCandidates(storefront, seed, get),
    ]);
    client?.check();
    const stationResources = stationResult.resources;
    const stationCandidates = stationResources
      .map((resource, rank) => similarityCandidate(resource, "station", rank, storefront))
      .filter(Boolean);

    let allCandidates = stationCandidates;
    function include(raw) {
      allCandidates = dedupeSimilarityCandidates(seed, [
        ...allCandidates,
        ...raw.map(({ resource, source, rank }) => similarityCandidate(resource, source, rank, storefront)),
      ]);
    }
    include(directory.candidates);
    if (allCandidates.length < similarResultLimit && Date.now() < deadline) {
      include(await fetchRelatedCandidates(path, directory.relatedIds, get));
    }
    if (allCandidates.length < similarResultLimit && Date.now() < deadline) {
      include(await fetchAlbumFallbackCandidates(storefront, seed, get));
    }
    client?.check();
    if (!allCandidates.length && failure) throw failure;
    const stationPool = allCandidates.filter((candidate) => candidate.source === "station");
    const fallbackPool = allCandidates.filter((candidate) => candidate.source !== "station");
    const selectedStation = selectDiverseSimilarityCandidates(seed, stationPool, similarResultLimit);
    const selected = selectedStation.length >= similarResultLimit
      ? selectedStation
      : selectDiverseSimilarityCandidates(
        seed,
        fallbackPool.filter((candidate) => !selectedStation.some((item) => item.recordingKey === candidate.recordingKey)),
        similarResultLimit,
        selectedStation,
      );
    const orderedSelected = shuffleSimilarityCandidates(selected).slice(0, similarResultLimit);
    const tracks = orderedSelected.map((candidate) => candidate.track);
    const remaining = deadline - Date.now();
    if (remaining > 0) await localizeJapaneseTrackTitles(tracks, storefront, { timeoutMs: Math.min(1800, remaining) });
    client?.check();
    const selectedFallback = Math.max(0, selected.length - selectedStation.length);
    const source = selectedStation.length
      ? selectedFallback ? "station+fallback" : "station"
      : selectedFallback ? "fallback" : "empty";
    const status = tracks.length ? "ok" : "empty";
    diagState({
      similarAlgorithm: similarCacheVersion,
      similarStatus: status,
      similarSource: source,
      similarCount: tracks.length,
      similarStationCount: selectedStation.length,
      similarFallbackCount: selectedFallback,
      similarOrder: "random",
    });
    diagEvent("similar", "result", {
      id,
      sf: storefront,
      stationStatus: stationResult.status,
      stationCandidates: stationCandidates.length,
      fallbackCandidates: fallbackPool.length,
      selectedStation: selectedStation.length,
      selectedFallback,
      dedupedCandidates: allCandidates.length,
      count: tracks.length,
      source,
      order: "random",
      status,
    }, { flush: true });
    return tracks;
  } catch (err) {
    diagState({
      similarAlgorithm: similarCacheVersion,
      similarStatus: err?.code === "unavailable" ? "unavailable" : "error",
      similarSource: "none",
      similarCount: 0,
      similarStationCount: 0,
      similarFallbackCount: 0,
      similarOrder: "random",
    });
    diagEvent("similar", "fail", {
      id,
      sf: storefront,
      code: err?.code || "error",
      status: err?.status || 0,
    }, { flush: true });
    if (err.code === "unavailable") return [];
    throw err;
  }
}

export async function suggest({ query = "" }) {
  const term = query.trim();
  if (!term || parseMusicLink(term) || libraryScope.test(term)) return [];
  const params = new URLSearchParams({ term, kinds: "terms", limit: "10" });
  const result = await publicCatalog(`/v1/catalog/${catalogStorefront()}/search/suggestions?${params}`);
  return [...new Set((result?.results?.suggestions ?? []).map((item) => item.displayTerm || item.searchTerm).filter(Boolean))];
}
