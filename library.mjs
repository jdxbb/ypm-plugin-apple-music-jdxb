import { appleApiLanguage, error, hasSession, personalClient, publicCatalog, onSessionReset } from "./account.mjs";
import { sameAlbumRelease } from "./album-dedupe.mjs";

export { appleApiLanguage };
import { equivalentSongs, parseCatalogId, search as searchCatalog } from "./catalog.mjs";
import { diagEvent } from "./diag.mjs";
import {
  hydrateJapaneseTrackMeta,
  JP_TITLE_ARTIST_TIMEOUT_MS,
  localizeJapaneseAlbumTitles,
  restoreReleaseNames,
  localizeJapaneseTrackTitles,
} from "./jp-titles.mjs";
import { artworkUrl, clearAlbumFavoriteState, isCatalogSong, rememberAlbumFavoriteState, toItem, toTrack, toTracks } from "./models.mjs";
import { allPages, pageOffset, visiblePages } from "./pagination.mjs";
import { noteActive } from "./stats.mjs";
import { notifyPlatformOnce } from "./lossless-bundle.mjs";

export const libraryPath = "/v1/me/library";
const listing = visiblePages();
const followed = visiblePages();
const favoriteSongsListing = visiblePages();
const favoriteAlbumsListing = visiblePages();
const pageSize = 50;
let playlistRequest;
let favoriteLookup;

onSessionReset(() => {
  listing.clear();
  followed.clear();
  favoriteAlbumsListing.clear();
  clearFavoritePlaylistCache();
  clearAlbumFavoriteState();
  playlistRequest = undefined;
});

function readFavoriteFlag(attrs, treatAbsentAsFalse = false) {
  if (attrs && typeof attrs === "object") {
    if (typeof attrs.inFavorites === "boolean") return attrs.inFavorites;
    if (typeof attrs.isFavorite === "boolean") return attrs.isFavorite;
    if (typeof attrs.personalRating === "number") return attrs.personalRating === 1;
  }
  return treatAbsentAsFalse ? false : undefined;
}

export { readFavoriteFlag };

function favoriteFlag(...attrsList) {
  let known = false;
  for (const attrs of attrsList) {
    const flag = readFavoriteFlag(attrs);
    if (flag === true) return true;
    if (flag === false) known = true;
  }
  return known ? false : undefined;
}

function metaTotal(value) {
  const total = Number(value);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

function collectFavoriteFlags(body, resourceType, out) {
  const mapped = body?.resources?.[resourceType];
  if (mapped && typeof mapped === "object") {
    for (const [key, entry] of Object.entries(mapped)) {
      const id = String(entry?.id ?? key);
      const flag = readFavoriteFlag(entry?.attributes, Boolean(entry?.attributes?.name));
      if (id && typeof flag === "boolean") out.set(id, flag);
    }
  }
  for (const entry of body?.data ?? []) {
    if (!entry?.id) continue;
    const flag = readFavoriteFlag(entry.attributes, Boolean(entry.attributes?.name));
    if (typeof flag === "boolean" && !out.has(String(entry.id))) {
      out.set(String(entry.id), flag);
    }
  }
}

// Mirrors music.apple.com's GetInLibrary/tS query: amp-api exposes artist favorite state via
// fields[artists]=inLibrary,personalRating (personalRating === 1), NOT extend=inFavorites.
export async function fetchArtistFavoriteStates(client, storefront, catalogIds = [], libraryArtistIds = [], { timeoutMs = 4000 } = {}) {
  const out = new Map();
  const catUnique = [...new Set(catalogIds.map((id) => String(id ?? "")).filter((id) => /^\d+$/.test(id)))];
  const libUnique = [...new Set(libraryArtistIds.map((id) => String(id ?? "")).filter((id) => /^r\.[\w.-]+$/.test(id)))];
  if (!catUnique.length && !libUnique.length) return out;
  const lang = appleApiLanguage();
  const region = /^[a-z]{2}$/i.test(storefront ?? "") ? storefront.toLowerCase() : client.storefront;
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined;
  const tasks = [];
  for (let i = 0; i < catUnique.length; i += 100) {
    const batch = catUnique.slice(i, i + 100);
    const params = new URLSearchParams({
      "ids[artists]": batch.join(","),
      "fields[artists]": "name,inLibrary,personalRating",
      relate: "library",
      "omit[resource]": "autos",
      l: lang,
      platform: "web",
      "format[resources]": "map",
    });
    tasks.push(
      client.get(`/v1/catalog/${region}?${params}`, { signal }).then((body) => {
        collectFavoriteFlags(body, "artists", out);
      }),
    );
  }
  for (let i = 0; i < libUnique.length; i += 100) {
    const batch = libUnique.slice(i, i + 100);
    const params = new URLSearchParams({
      "ids[library-artists]": batch.join(","),
      "fields[library-artists]": "name,personalRating",
      relate: "library",
      "omit[resource]": "autos",
      l: lang,
      platform: "web",
      "format[resources]": "map",
    });
    tasks.push(
      client.get(`${libraryPath}?${params}`, { signal }).then((body) => {
        collectFavoriteFlags(body, "library-artists", out);
      }),
    );
  }
  await Promise.all(tasks);
  client.check();
  return out;
}

export function clearLibraryCache(group) {
  listing.clear();
  if (group === "albums") favoriteAlbumsListing.clear();
  if (group === "artists") followed.clear();
  if (group === "playlists") {
    playlistRequest = undefined;
    clearFavoritePlaylistCache();
  }
}

export function clearFavoritePlaylistCache() {
  favoriteLookup = undefined;
  favoriteSongsListing.clear();
}

export function invalidateLibrary(group, id, ...related) {
  clearLibraryCache(group);
  host.cache?.invalidate?.([
    `library/${group}`,
    ...(id ? [`${group === "albums" ? "album" : "playlist"}/${id}`] : []),
    ...related,
  ]);
}

function libraryArtist(entry, storefront) {
  if (entry?.type !== "library-artists") return null;
  const catalog = entry.relationships?.catalog?.data?.find((item) => item?.type === "artists" && isCatalogSong(item.id));
  const favorite = favoriteFlag(entry.attributes, catalog?.attributes);
  const base = catalog ? toItem(catalog, storefront) : toItem(entry, storefront);
  if (!base.name && entry.attributes?.name) base.name = entry.attributes.name;
  return { ...base, ...(typeof favorite === "boolean" ? { following: favorite } : {}) };
}

async function hydrateArtistFollowing(client, items, required = false) {
  if (!items.length) return;
  const ids = items.map(item => parseCatalogId(item.id, "artists")?.id ?? item.id);
  const region = parseCatalogId(items[0].id, "artists")?.storefront ?? client.storefront;
  let states;
  try {
    states = await fetchArtistFavoriteStates(client, region, ids.filter(isCatalogSong), ids.filter(id => id?.startsWith("r.")));
  } catch (err) {
    client.check();
    if (required && items.some(item => typeof item.following !== "boolean")) throw err;
    return;
  }
  client.check();
  items.forEach((item, i) => {
    if (states.has(ids[i])) item.following = states.get(ids[i]);
    if (required && typeof item.following !== "boolean") {
      throw error("failed", "Apple Music could not load every page. Try again.");
    }
  });
}

export async function search(args) {
  const client = args?.kind === "artists" && hasSession() ? personalClient() : null;
  const page = await searchCatalog(args);
  if (client) await hydrateArtistFollowing(client, page.artists);
  return page;
}

export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  void notifyPlatformOnce();
  const client = personalClient();
  const size = Math.min(Math.max(1, Number(limit) || 50), 100);
  const onlyFavorites = favoritesOnly();
  const getFollowedPage = async (path, options) => {
    const page = await client.get(path, options);
    const seen = new Set();
    const mapped = [];
    for (const entry of page?.data ?? []) {
      const artist = libraryArtist(entry, client.storefront);
      if (!artist || !artist.id || seen.has(artist.id)) continue;
      seen.add(artist.id);
      mapped.push(artist);
    }
    // The host counts visible rows and marks every returned artist as followed.
    await hydrateArtistFollowing(client, mapped, onlyFavorites);
    return { ...page, data: onlyFavorites ? mapped.filter((item) => item.following === true) : mapped };
  };
  const { items, more } = await followed.read({
    offset: pageOffset(offset),
    get: getFollowedPage,
    first: `${libraryPath}/artists?limit=${size}&include=catalog&platform=web`,
    map: (entries) => entries,
  });
  client.check();
  return { artists: items, more };
}

function albumReleaseAttrs(resource) {
  const base = resource?.attributes ?? {};
  const cat = resource?.relationships?.catalog?.data?.find((entry) => entry?.type === "albums");
  const catAttrs = cat?.attributes ?? {};
  const catalogId = cat?.id ?? (resource?.type === "albums" ? resource.id : "");
  return {
    ...base,
    ...catAttrs,
    ...(catalogId ? { catalogId } : {}),
  };
}

// A library album can exist because just one of its tracks was added.
// Resolve missing ratings in a single batch before counting visible rows.
function albumCatalogId(album) {
  return album?.relationships?.catalog?.data?.find((item) => item?.type === "albums" && /^\d+$/.test(String(item.id ?? "")))?.id;
}

function localizedAlbumScore(album) {
  const name = String(album?.attributes?.name ?? "");
  const language = typeof host.language === "function" ? String(host.language()).toLowerCase() : "";
  const cjk = (name.match(/[\u3400-\u9fff]/g) ?? []).length;
  const kana = (name.match(/[\u3040-\u30ff]/g) ?? []).length;
  const hangul = (name.match(/[\uac00-\ud7af]/g) ?? []).length;
  if (language.startsWith("zh")) return cjk * 4 + kana + hangul;
  if (language.startsWith("ja")) return kana * 4 + cjk + hangul;
  if (language.startsWith("ko")) return hangul * 4 + cjk + kana;
  return 0;
}

function albumEntryFavoriteState(album) {
  return favoriteFlag(
    album?.attributes,
    album?.relationships?.catalog?.data?.find((item) => item?.type === "albums")?.attributes,
  );
}

function mergeAlbumDisplay(primary, candidate) {
  const primaryScore = localizedAlbumScore(primary);
  const candidateScore = localizedAlbumScore(candidate);
  const display = candidateScore > primaryScore ? candidate : primary;
  const attrs = { ...(primary?.attributes ?? {}) };
  for (const field of ["name", "artistName", "artwork", "editorialNotes"]) {
    const value = display?.attributes?.[field];
    if (value !== undefined && value !== null && value !== "") attrs[field] = value;
  }
  return { ...primary, attributes: attrs };
}

function uniqueAlbumEntries(entries) {
  const unique = [];
  for (const entry of entries ?? []) {
    if (entry?.type !== "library-albums") continue;
    const previous = unique.findIndex((item) => sameAlbumRelease(item, entry));
    if (previous < 0) {
      unique.push(entry);
      continue;
    }
    const current = unique[previous];
    const currentFavorite = albumEntryFavoriteState(current);
    const entryFavorite = albumEntryFavoriteState(entry);
    if (entryFavorite === true && currentFavorite !== true) {
      unique[previous] = mergeAlbumDisplay(entry, current);
    } else if (currentFavorite !== true && entryFavorite !== true) {
      unique[previous] = mergeAlbumDisplay(current, entry);
    } else {
      unique[previous] = mergeAlbumDisplay(current, entry);
    }
  }
  return unique;
}

function albumPageDedupe() {
  return {
    init: () => ({ entries: [] }),
    restore: (snapshot) => ({ entries: [...(snapshot?.entries ?? [])] }),
    snapshot: (state) => ({ entries: [...state.entries] }),
    apply: (state, entries) => {
      const visible = [];
      for (const entry of entries ?? []) {
        if (entry?.type !== "library-albums") continue;
        const index = state.entries.findIndex((item) => sameAlbumRelease(item, entry));
        if (index < 0) {
          state.entries.push(entry);
          visible.push(entry);
          continue;
        }
        const current = state.entries[index];
        const merged = uniqueAlbumEntries([current, entry])[0] ?? current;
        const currentFavorite = albumEntryFavoriteState(current);
        const mergedFavorite = albumEntryFavoriteState(merged);
        state.entries[index] = merged;
        const visibleIndex = visible.findIndex((item) => sameAlbumRelease(item, current));
        if (visibleIndex >= 0) visible[visibleIndex] = merged;
        // A negative/unknown first page can become a positive row on a later
        // page. Emit the replacement so favorites pagination does not lose it.
        if (visibleIndex < 0 && currentFavorite !== true && mergedFavorite === true) visible.push(merged);
      }
      return visible;
    },
  };
}

async function hydrateAlbumFavoriteFlags(client, albums, strict) {
  const unknown = albums.filter((album) => favoriteFlag(
    album.attributes,
    album.relationships?.catalog?.data?.find((item) => item?.type === "albums")?.attributes,
  ) === undefined);
  if (!unknown.length) return;
  const params = new URLSearchParams({ ids: unknown.map((album) => album.id).join(",") });
  let ratings;
  try {
    ratings = await client.get(`/v1/me/ratings/library-albums?${params}`);
  } catch (err) {
    if (strict) throw err;
    return;
  }
  const values = new Map((ratings?.data ?? []).map((rating) => [String(rating.id), rating.attributes?.value]));
  for (const album of unknown) {
    const value = values.get(String(album.id)) ?? values.get(String(albumCatalogId(album) ?? ""));
    if (!Number.isFinite(value)) continue;
    album.attributes = { ...(album.attributes ?? {}), inFavorites: value === 1 };
  }
}

async function albumFavoriteState(client, resource, catalogId, storefront) {
  const linkedCatalog = resource?.relationships?.catalog?.data?.find((entry) => entry?.type === "albums");
  const linkedLibrary = resource?.relationships?.library?.data ?? [];
  const direct = favoriteFlag(
    resource?.attributes,
    linkedCatalog?.attributes,
    ...linkedLibrary.map((entry) => entry?.attributes),
  );
  if (typeof direct === "boolean") {
    if (catalogId) rememberAlbumFavoriteState(storefront, catalogId, direct);
    return direct;
  }

  let libraryId = linkedLibrary.find((entry) => /^l\.[\w.-]+$/.test(String(entry?.id ?? "")))?.id;
  if (!libraryId && resource?.type === "library-albums") libraryId = resource.id;
  if (!libraryId && catalogId && client) {
    libraryId = await findLibraryId(client, "albums", { id: catalogId, storefront }).catch(() => null);
  }
  if (!libraryId || !client) {
    if (catalogId) rememberAlbumFavoriteState(storefront, catalogId, false);
    return false;
  }
  const params = new URLSearchParams({ ids: libraryId });
  const ratings = await client.get(`/v1/me/ratings/library-albums?${params}`);
  const value = ratings?.data?.find((entry) => String(entry?.id) === String(libraryId))?.attributes?.value;
  client.check();
  const saved = Number.isFinite(value) ? value === 1 : false;
  if (catalogId) rememberAlbumFavoriteState(storefront, catalogId, saved);
  return saved;
}

async function libraryAlbumPage(client, path, options, onlyFavorites) {
  const page = await client.get(path, options);
  const albums = (page?.data ?? []).filter(item => item?.type === "library-albums");
  await hydrateAlbumFavoriteFlags(client, albums, onlyFavorites);
  return { ...page, data: albums };
}

export function favoritesOnly() {
  return host.setting("libraryMode") !== "full";
}

export async function library({ kind = "tracks", offset = 0 } = {}) {
  const group = kind === "tracks" ? "songs" : kind;
  if (!["songs", "albums", "artists", "playlists"].includes(group)) return { more: false };
  const favorites = group !== "playlists" && favoritesOnly();
  if (favorites && group === "artists") return followedArtists({ offset });
  void notifyPlatformOnce();
  const client = personalClient();
  noteActive();
  if (group === "songs" && favorites) {
    const { items, more } = await favoritePage(offset, client);
    return { [kind]: items, more };
  }
  const include = { songs: "artists,albums,catalog", albums: "artists,catalog" }[group] ?? "";
  const albumAttrs = new Map();
  // Settings saves refresh the host. Keep the two album cursor sets independent.
  const onlyLikedAlbums = group === "albums" && favorites;
  const { items, more } = await (onlyLikedAlbums ? favoriteAlbumsListing : listing).read({
    offset: pageOffset(offset),
    get: group === "albums" ? (path, options) => libraryAlbumPage(client, path, options, onlyLikedAlbums) : client.get,
    first: `${libraryPath}/${group}?limit=${pageSize}${include ? `&include=${include}` : ""}`,
    ...(group === "albums" ? { dedupe: albumPageDedupe() } : {}),
    map: (entries) => group === "songs" ? toTracks(entries, client.storefront)
      : (group === "albums"
        ? entries.filter((entry) => !onlyLikedAlbums || albumEntryFavoriteState(entry) === true)
        : entries.filter((item) => item?.type === `library-${group}`)).map((entry) => {
        const mapped = toItem(entry, client.storefront);
        if (group === "albums") albumAttrs.set(mapped.id, albumReleaseAttrs(entry));
        return mapped;
      }),
  });
  if (group === "songs") {
    await fillTrackAlbums(client, items);
    await localizeJapaneseTrackTitles(items, client.storefront);
  }
  if (group === "albums") {
    await fillLibraryAlbumCovers(client, items, albumAttrs);
    await restoreReleaseNames(
      items.map((item) => ({ item, attrs: albumAttrs.get(item.id) ?? {} })),
      [],
      client.storefront,
      { mixedLibrary: true, legacyLibrary: true },
    );
  }
  client.check();
  return { [kind]: items, more };
}

function favoritePlaylistId(entries) {
  const valid = (entries ?? []).filter(({ id, attributes }) => /^p\.[\w.-]+$/.test(id) && attributes);
  // The native marker takes priority. A user playlist can have the same title.
  const marked = valid.filter(item => item.attributes.isFavoriteSongs === true
    || item.attributes.isFavoriteSongs === 1 || item.attributes.isFavoriteSongs === "true");
  const normalizeName = (value) => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  const translated = typeof host.t === "function" ? host.t("Favorite Songs") : "";
  const names = new Set([
    translated,
    "Favorite Songs", "Favourite Songs", "Favorite song", "Favourite song",
    "我喜爱的歌曲", "我喜爱歌曲", "我喜欢的歌曲", "收藏的歌曲", "收藏歌曲",
    "喜爱的歌曲", "喜爱歌曲", "最喜爱的歌曲", "最爱歌曲", "最喜愛的歌曲", "最愛歌曲",
    "お気に入りの曲", "즐겨찾는 노래", "좋아하는 곡", "Lieblingssongs",
    "Titres favoris", "Morceaux favoris", "Canciones favoritas", "Brani preferiti",
    "Músicas favoritas", "Lagu Favorit", "Favoriete nummers", "Ulubione utwory",
    "Любимые песни", "Избранные песни", "เพลงโปรด", "Favori Şarkılar", "Bài hát yêu thích",
  ].map(normalizeName).filter(Boolean));
  const named = valid.filter(({ attributes: a }) => a.isFavoriteSongs !== false
    && names.has(normalizeName(a.name)));
  const fixed = named.filter(item => item.attributes.canDelete === false);
  const matches = marked.length ? marked : fixed.length ? fixed
    : named.filter(({ attributes: a }) => a.canEdit !== true);
  return matches.length === 1 ? matches[0].id : null;
}

function favoritePlaylist(client) {
  if (favoriteLookup?.until > Date.now()) return favoriteLookup.job;
  const job = libraryPlaylists(client).then((entries) => {
    const found = favoritePlaylistId(entries);
    if (!found && favoriteLookup?.job === job) favoriteLookup = undefined;
    return found;
  });
  favoriteLookup = { until: Date.now() + 60_000, job };
  void job.catch(() => { if (favoriteLookup?.job === job) favoriteLookup = undefined; });
  return job;
}

// Profile cards use the same native Favorite Songs playlist as the favorite
// library view. Apple returns its exact count in the playlist tracks metadata.
export async function favoriteSongsTotal(client = personalClient(), entries) {
  let id = favoritePlaylistId(entries);
  if (!id) id = await favoritePlaylist(client);
  if (!id) return 0;
  const page = await client.get(`${libraryPath}/playlists/${id}/tracks?limit=1&include=catalog`);
  client.check();
  return metaTotal(page?.meta?.total) ?? 0;
}

// Albums have no endpoint that lists only positive ratings. Reuse the exact
// filtered album page path used by the library and count its deduplicated rows.
export async function favoriteAlbumsTotal(client = personalClient()) {
  const entries = await allPages(
    (path, options) => libraryAlbumPage(client, path, options, true),
    `${libraryPath}/albums?limit=100&include=artists,catalog`,
  );
  client.check();
  return uniqueAlbumEntries(entries).filter((entry) => albumEntryFavoriteState(entry) === true).length;
}

export async function favoritePage(offset, client = personalClient()) {
  const read = async (id) => {
    const page = await favoriteSongsListing.read({
      offset: pageOffset(offset),
      get: client.get,
      first: `${libraryPath}/playlists/${id}/tracks?limit=100&include=catalog`,
      map: (items) => toTracks(items, client.storefront),
    });
    await fillTrackAlbums(client, page.items);
    await localizeJapaneseTrackTitles(page.items, client.storefront);
    client.check();
    return page;
  };
  let id = await favoritePlaylist(client);
  if (id) {
    try {
      return await read(id);
    } catch (err) {
      if (err.code !== "unavailable") throw err;
      clearFavoritePlaylistCache();
      id = await favoritePlaylist(client);
      if (id) {
        try {
          return await read(id);
        } catch (retry) {
          if (retry.code !== "unavailable") throw retry;
        }
      }
    }
  }
  client.check();
  return { items: [], more: false, previous: 0 };
}

export async function fillTrackAlbums(client, tracks, size) {
  const missing = tracks.filter((track) => isCatalogSong(track.id) && !track.album.imageUrl);
  if (!missing.length) return;
  const matches = await equivalentSongs(client.storefront, missing.map(({ id }) => id)).catch(() => null);
  client.check();
  for (const track of missing) {
    const resource = matches?.get(track.id)?.resource;
    if (!resource) continue;
    const album = toTrack(resource, client.storefront, size).album;
    track.album.id ||= album.id;
    track.album.name ||= album.name;
    if (album.imageUrl) track.album.imageUrl ||= album.imageUrl;
  }
}

// Recently-added and heavy-rotation can return library album shells without
// catalog relationships. The shared restoration helper expands visible shells
// only when the Japanese-title setting is enabled.
export async function localizeRecentlyAddedAlbums(client, albums, entries = []) {
  return localizeJapaneseAlbumTitles(albums, [], client.storefront, { client, entries });
}

function consistentCover(tracks) {
  const covers = new Set(tracks.map((track) => track.album.imageUrl).filter(Boolean));
  return covers.size === 1 ? covers.values().next().value : undefined;
}

async function fillLibraryAlbumCovers(client, albums, albumAttrs) {
  const missing = albums.filter((album) => !album.imageUrl && resourceIdPattern("albums").test(album.id));
  if (!missing.length) return;
  // Apple only includes an album's tracks when looking up one library album at a time.
  const signal = AbortSignal.timeout(8000);
  const unresolved = [];
  for (let offset = 0; offset < missing.length && !signal.aborted; offset += 5) {
    await Promise.all(missing.slice(offset, offset + 5).map(async (album) => {
      const result = await client.get(`${libraryPath}/albums/${album.id}?include=tracks,catalog`, { signal }).catch(() => null);
      client.check();
      const resource = result?.data?.find((item) => item.id === album.id);
      if (!resource) return;
      if (albumAttrs && !albumAttrs.get(album.id)?.upc) {
        albumAttrs.set(album.id, albumReleaseAttrs(resource));
      }
      const linkedArtwork = resource.relationships?.catalog?.data?.[0]?.attributes?.artwork;
      const tracks = toTracks(resource.relationships?.tracks?.data, client.storefront);
      const imageUrl = artworkUrl(resource.attributes?.artwork) || artworkUrl(linkedArtwork) || consistentCover(tracks);
      if (imageUrl) album.imageUrl = imageUrl;
      else unresolved.push({ album, tracks });
    }));
  }
  await fillTrackAlbums(client, unresolved.flatMap(({ tracks }) => tracks));
  for (const { album, tracks } of unresolved) {
    const imageUrl = consistentCover(tracks);
    if (imageUrl) album.imageUrl = imageUrl;
  }
}

export function libraryPlaylists(client) {
  if (playlistRequest) return playlistRequest;
  const job = allPages(client.get, `${libraryPath}/playlists?limit=100`);
  playlistRequest = job;
  const done = () => { if (playlistRequest === job) playlistRequest = undefined; };
  void job.then(done, done);
  return job;
}

export async function playlists() {
  const client = personalClient();
  noteActive();
  return (await libraryPlaylists(client)).map((item) => toItem(item, client.storefront));
}

export async function playlist({ id }) {
  const { item, tracks } = await collection("playlists", id);
  return { ...item, tracks, trackCount: tracks.length };
}

export async function album({ id }) {
  const { item, tracks } = await collection("albums", id);
  return { album: { ...item, trackCount: tracks.length }, tracks };
}

async function collection(group, value) {
  const catalog = parseCatalogId(value, group);
  const client = !catalog || hasSession() ? personalClient() : null;
  noteActive();
  const storefront = catalog?.storefront ?? client.storefront;
  const id = catalog?.id ?? value;
  const path = catalog ? `/v1/catalog/${storefront}/${group}/${id}` : collectionPath(group, id);
  const privateMix = group === "playlists" && id.startsWith("pl.pm-");
  const get = client && (!catalog || privateMix) ? client.get : publicCatalog;
  const include = group === "albums" ? (catalog ? "tracks,artists" : "tracks,artists,catalog") : "tracks";
  const sameRegion = catalog && client?.storefront === storefront;
  const metadata = `${path}?include=${include}`;
  const result = sameRegion ? await client.get(`${metadata}&relate=library`).catch((err) => {
    if (privateMix || err.code !== "signIn") throw err;
    return publicCatalog(metadata);
  }) : await get(metadata);
  let resource = result?.data?.[0];
  if (!resource) throw error("unavailable", "This Apple Music item is unavailable.");
  const linkedCatalog = resource.relationships?.catalog?.data?.find((entry) => entry?.type === "albums" && /^\d+$/.test(entry.id));
  const relationship = resource.relationships?.tracks;
  const initial = Array.isArray(relationship?.data) ? relationship : undefined;
  let songs = await allPages(get, `${path}/tracks?limit=100`, initial).catch((err) => {
    if (!initial && !catalog && err.code === "unavailable"
      && (!(resource.attributes?.trackCount > 0) || linkedCatalog)) return [];
    throw err;
  });
  let tracks = toTracks(songs, storefront, 1200);
  if (group === "albums" && !catalog && tracks.length === 0) {
    if (linkedCatalog) {
      const catalogPath = `/v1/catalog/${storefront}/albums/${linkedCatalog.id}`;
      const catalogResult = await publicCatalog(`${catalogPath}?include=tracks,artists`).catch((err) => {
        if (err.code === "unavailable") return null;
        throw err;
      });
      const catalogResource = catalogResult?.data?.find((entry) => entry?.type === "albums");
      const catalogInitial = catalogResource?.relationships?.tracks;
      const catalogSongs = catalogResource && (catalogInitial?.data?.length || catalogInitial?.next)
        ? await allPages(publicCatalog, `${catalogPath}/tracks?limit=100`, catalogInitial).catch(() => [])
        : await allPages(publicCatalog, `${catalogPath}/tracks?limit=100`).catch(() => []);
      if (catalogSongs.length) {
        resource = {
          ...resource,
          relationships: {
            ...resource.relationships,
            catalog: { data: [catalogResource ?? linkedCatalog] },
          },
        };
        songs = catalogSongs;
        tracks = toTracks(songs, storefront, 1200);
      }
    }
  }
  const item = toItem(resource, storefront, 1600);
  if (group === "albums" && client) {
    item.saved = await albumFavoriteState(client, resource, linkedCatalog?.id ?? (catalog ? id : ""), storefront);
  }
  if (group === "albums" && songs.length > 0 && tracks.length === 0) {
    throw error("unavailable", host.t("Only music videos are available for this item."));
  }
  if (group === "albums") {
    if (!catalog && !item.imageUrl) {
      const linkedArtwork = resource.relationships?.catalog?.data?.[0]?.attributes?.artwork;
      const imageUrl = artworkUrl(linkedArtwork, 1600) || consistentCover(tracks);
      if (imageUrl) item.imageUrl = imageUrl;
      else {
        await fillTrackAlbums(client, tracks, 1600);
        const fallback = consistentCover(tracks);
        if (fallback) item.imageUrl = fallback;
      }
    }
    for (const track of tracks) {
      track.album = {
        id: item.id,
        name: item.name,
        ...(item.imageUrl || track.album.imageUrl ? { imageUrl: item.imageUrl || track.album.imageUrl } : {}),
        ...(item.images || track.album.images ? { images: item.images || track.album.images } : {}),
        ...(item.released || track.album.released ? { released: item.released || track.album.released } : {}),
        ...(item.contentRating || track.album.contentRating ? { contentRating: item.contentRating || track.album.contentRating } : {}),
      };
    }
  } else if (!catalog) {
    await fillTrackAlbums(client, tracks, 1200);
  }
  if (!catalog) await hydrateJapaneseTrackMeta(tracks, storefront);
  await localizeJapaneseTrackTitles(tracks, storefront);
  if (group === "playlists" && tracks.length) {
    const albums = [...new Map(tracks.filter((track) => track?.album?.id).map((track) => [track.album.id, track.album])).values()];
    await localizeJapaneseAlbumTitles(albums, tracks, storefront, { client });
  }
  if (group === "albums") {
    await restoreReleaseNames([{ item, attrs: albumReleaseAttrs(resource) }], tracks, storefront, { detail: true });
  }
  if (client) client.check();
  return { item, tracks };
}

function resourceIdPattern(group) {
  return group === "albums" ? /^l\.[\w.-]+$/ : /^p\.[\w.-]+$/;
}

export async function findLibraryId(client, group, { id, storefront }) {
  const libraryId = resourceIdPattern(group);
  for (const region of new Set([client.storefront, storefront])) {
    let result;
    try {
      result = await client.get(`/v1/catalog/${region}/${group}/${id}?relate=library`);
    } catch (err) {
      if (err.code !== "unavailable") throw err;
      continue;
    }
    const related = result?.data?.[0]?.relationships?.library?.data ?? [];
    const match = related.find((item) => libraryId.test(item.id));
    if (match) return match.id;
  }
  return null;
}

async function findIfAvailable(get, path) {
  try {
    return await get(path);
  } catch (err) {
    if (err.code !== "unavailable") throw err;
    return null;
  }
}

function namedArtist(items, name) {
  const normalized = name.trim().normalize("NFC").toLowerCase();
  const matches = items.filter((item) => item.attributes?.name?.trim().normalize("NFC").toLowerCase() === normalized);
  return matches.length === 1 ? matches[0] : undefined;
}

export const ARTIST_TOP_SONGS_LIMIT = 50;
const ARTIST_RELEASE_LIMIT = 50;
const releaseViews = ["full-albums", "singles", "live-albums", "compilation-albums"];

async function artistViews(get, basePath) {
  // Ask for the same releases we already read via next. Some storefronts
  // still paginate, or reject per-view limits and require the original URL.
  const limits = releaseViews.map(key => `&limit%5Bartists%3A${key}%5D=${ARTIST_RELEASE_LIMIT}`).join("");
  try {
    return await get(basePath + limits);
  } catch (err) {
    if (err?.status !== 400 && err?.status !== 422) throw err;
    return get(basePath);
  }
}

async function paginateArtistView(get, view, { maxItems = 50, timeoutMs = 4000, maxPages = 8 } = {}) {
  const items = Array.isArray(view?.data) ? [...view.data] : [];
  let next = typeof view?.next === "string" ? view.next : "";
  if (!next || items.length >= maxItems) return items.slice(0, maxItems);
  const deadline = Date.now() + timeoutMs;
  const seenPaths = new Set();
  while (next && items.length < maxItems && seenPaths.size < maxPages) {
    const remaining = deadline - Date.now();
    if (remaining <= 150 || seenPaths.has(next)) break;
    seenPaths.add(next);
    const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(remaining) : undefined;
    const page = await get(next, { signal }).catch(() => null);
    const rows = Array.isArray(page?.data) ? page.data : [];
    if (!rows.length) break;
    items.push(...rows);
    next = typeof page?.next === "string" ? page.next : "";
  }
  return items.slice(0, maxItems);
}

function artistReleases(storefront, fullAlbums, singles, liveAlbums, compilationAlbums) {
  const releases = new Map();
  for (const [entries, fallbackKind] of [
    [fullAlbums, ""],
    [liveAlbums, ""],
    [compilationAlbums, "compilation"],
    [singles, "single"],
  ]) {
    for (const entry of entries) {
      const attrs = albumReleaseAttrs(entry);
      // Skip pure music-video albums (empty audioTraits, not a prerelease): Apple puts
      // concert video collections inside live-albums, which contain 0 playable audio songs.
      if (Array.isArray(attrs.audioTraits) && attrs.audioTraits.length === 0 && !attrs.isPrerelease) {
        continue;
      }
      const item = toItem(entry, storefront);
      const existing = releases.get(item.id);
      const row = existing ?? { item, attrs, priority: 0 };
      const suffix = /\s+-\s+(EP|Single)\s*$/i.exec(attrs.name)?.[1].toLowerCase();
      const viewFallback = existing && fallbackKind === "compilation" ? "" : fallbackKind;
      const kind = suffix || item.kind || viewFallback;
      const priority = !kind ? 0 : kind === "ep" ? 4 :
        (suffix || item.kind === "single" || attrs.isSingle) ? 3 : item.kind ? 2 : 1;
      if (priority > row.priority) {
        row.item.kind = kind;
        row.priority = priority;
      }
      releases.set(item.id, row);
    }
  }
  return releases;
}

export async function artist({ id }) {
  if (typeof id !== "string") throw error("unavailable", "This Apple Music item is unavailable.");
  let resolved = parseCatalogId(id, "artists");
  if (!resolved && /^r\.[\w.-]+$/.test(id)) {
    const client = personalClient();
    const result = await client.get(`${libraryPath}/artists/${id}?include=catalog`);
    const item = result?.data?.[0];
    const catalog = item?.relationships?.catalog?.data?.[0];
    resolved = catalog ? parseCatalogId(`${client.storefront}:${catalog.id}`, "artists") : null;
    if (!resolved && item?.attributes?.name) id = `${client.storefront}:artist-name:${item.attributes.name}`;
  }
  const fallback = /^([a-z]{2}):(?:song-artist:(\d+):|album-artist:(\d+):|artist-name:)(.+)$/s.exec(id);
  if (!resolved && fallback) {
    const [, storefront, song, album, name] = fallback;
    const path = `/v1/catalog/${storefront}`;
    const related = song || album
      ? await findIfAvailable(publicCatalog, `${path}/${song ? "songs" : "albums"}/${song || album}/artists`)
      : null;
    let match = namedArtist(related?.data ?? [], name);
    if (!match) {
      const params = new URLSearchParams({ term: name, types: "artists", limit: "10" });
      const found = await publicCatalog(`${path}/search?${params}`);
      match = namedArtist(found?.results?.artists?.data ?? [], name);
    }
    if (match) resolved = { id: match.id, storefront };
  }
  if (!resolved) throw error("unavailable", "This Apple Music item is unavailable.");
  noteActive();
  const { id: catalogId, storefront } = resolved;
  const basePath = `/v1/catalog/${storefront}/artists/${catalogId}?views=top-songs,full-albums,singles,live-albums,compilation-albums,similar-artists&limit%5Bartists%3Atop-songs%5D=${ARTIST_TOP_SONGS_LIMIT}`;
  let getView = publicCatalog;
  const signedIn = hasSession();
  const client = signedIn ? personalClient() : null;
  const favoriteStateJob = client
    ? fetchArtistFavoriteStates(client, client.storefront || storefront, [catalogId], [], { timeoutMs: 3500 }).catch(() => new Map())
    : Promise.resolve(new Map());
  const result = client
    ? await artistViews(client.get, basePath).then((res) => {
      getView = (path, opts) => client.get(path, opts).catch((err) => {
        if (err?.code !== "signIn") throw err;
        return publicCatalog(path, opts);
      });
      return res;
    }).catch((err) => {
      if (err.code !== "signIn") throw err;
      return artistViews(publicCatalog, basePath);
    })
    : await artistViews(publicCatalog, basePath);
  const item = result?.data?.[0];
  if (!item) throw error("unavailable", "This Apple Music item is unavailable.");
  const views = item.views ?? {};
  const topJob = paginateArtistView(getView, views["top-songs"], { maxItems: ARTIST_TOP_SONGS_LIMIT })
    .then(topSongs => {
      const seen = new Set();
      return toTracks(topSongs, storefront, 1200).filter(track => {
        if (!track.id) return true;
        if (seen.has(track.id)) return false;
        seen.add(track.id);
        return true;
      });
    });
  const tracksReady = topJob.then(tracks =>
    localizeJapaneseTrackTitles(tracks, storefront, { timeoutMs: JP_TITLE_ARTIST_TIMEOUT_MS }));
  const releaseJobs = releaseViews.map(key =>
    paginateArtistView(getView, views[key], { maxItems: ARTIST_RELEASE_LIMIT }));
  const releasesReady = Promise.all([topJob, ...releaseJobs]).then(async ([tracks, ...groups]) => {
    const releases = artistReleases(storefront, ...groups);
    await restoreReleaseNames([...releases.values()], tracks, storefront, {
      timeoutMs: JP_TITLE_ARTIST_TIMEOUT_MS,
      tracksReady,
      artistPage: true,
    });
    return releases;
  });
  const [tracks, releases, favoriteStates] = await Promise.all([tracksReady, releasesReady, favoriteStateJob]);
  const artistItem = toItem(item, storefront, 1600);
  if (favoriteStates.has(catalogId)) {
    artistItem.following = favoriteStates.get(catalogId);
  }
  if (client) client.check();
  if (signedIn) {
    diagEvent("artist", "favorite_state", {
      id: catalogId,
      known: favoriteStates.has(catalogId) ? "yes" : "no",
      following: artistItem.following === true ? "yes" : "no",
    });
  }
  return {
    artist: artistItem,
    related: (views["similar-artists"]?.data ?? []).map((resource) => toItem(resource, storefront)),
    tracks,
    albums: [...releases.values()].map(row => row.item),
  };
}

export function collectionPath(group, id) {
  if (typeof id !== "string" || !resourceIdPattern(group).test(id)) {
    throw error("unavailable", "This Apple Music item is unavailable.");
  }
  return `${libraryPath}/${group}/${id}`;
}
