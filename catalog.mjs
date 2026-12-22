import { accountStorefront, onSessionReset, personalClient, publicCatalog } from "./account.mjs";
import { localizeJapaneseTrackTitles } from "./jp-titles.mjs";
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
        return { [kind]: items, more };
      }
    } catch (err) {
      if (err.code !== "unavailable") throw err;
    }
  }
  return empty;
}

export async function similar({ id } = {}) {
  if (!isCatalogSong(id)) return [];
  const storefront = accountStorefront() || catalogStorefront();
  const path = `/v1/catalog/${storefront}`;
  try {
    const song = await publicCatalog(`${path}/songs/${id}?include=artists`);
    const artist = song?.data?.[0]?.relationships?.artists?.data?.find((item) => item.type === "artists");
    if (!artist || !isCatalogSong(artist.id)) return [];
    const data = await publicCatalog(`${path}/artists/${artist.id}?views=top-songs,similar-artists`);
    const views = data?.data?.[0]?.views;
    const related = (views?.["similar-artists"]?.data ?? []).filter(({ id }) => isCatalogSong(id)).slice(0, 2);
    const sets = await Promise.allSettled(related.map(({ id }) => publicCatalog(`${path}/artists/${id}/view/top-songs?limit=5`)));
    const songs = toTracks([...(views?.["top-songs"]?.data ?? []), ...sets.flatMap((set) => set.value?.data ?? [])], storefront);
    const tracks = [...new Map(songs.filter((song) => !song.unavailable && song.id !== id).map((song) => [song.id, song])).values()].slice(0, 20);
    return localizeJapaneseTrackTitles(tracks, storefront);
  } catch (err) {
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
