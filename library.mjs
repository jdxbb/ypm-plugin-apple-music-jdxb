import { error, hasSession, personalClient, publicCatalog, onSessionReset } from "./account.mjs";
import { equivalentSongs, parseCatalogId } from "./catalog.mjs";
import { hydrateJapaneseTrackMeta, restoreReleaseNames, localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { artworkUrl, isCatalogSong, toItem, toTrack, toTracks } from "./models.mjs";
import { allPages, pageOffset, visiblePages } from "./pagination.mjs";
import { noteActive } from "./stats.mjs";

export const libraryPath = "/v1/me/library";
const listing = visiblePages();
const followed = visiblePages();
const pageSize = 50;
let playlistRequest;

onSessionReset(() => {
  listing.clear();
  followed.clear();
  playlistRequest = undefined;
});

export function invalidateLibrary(group, id, ...related) {
  listing.clear();
  if (group === "artists") followed.clear();
  if (group === "playlists") playlistRequest = undefined;
  host.cache?.invalidate?.([`library/${group}`, ...(id ? [`${group === "albums" ? "album" : "playlist"}/${id}`] : []), ...related]);
}

function libraryArtist(entry, storefront) {
  if (entry?.type !== "library-artists") return null;
  const catalog = entry.relationships?.catalog?.data?.find((item) => item?.type === "artists" && isCatalogSong(item.id));
  const favorite = entry.attributes?.inFavorites === true
    || catalog?.attributes?.inFavorites === true
    || entry.attributes?.isFavorite === true;
  const base = catalog ? toItem(catalog, storefront) : toItem(entry, storefront);
  if (!base.name && entry.attributes?.name) base.name = entry.attributes.name;
  return { ...base, following: Boolean(favorite) };
}

export async function followedArtists({ offset = 0, limit = 50 } = {}) {
  const client = personalClient();
  const size = Math.min(Math.max(1, Number(limit) || 50), 100);
  const { items, more } = await followed.read({
    offset: pageOffset(offset),
    get: client.get,
    first: `${libraryPath}/artists?limit=${size}&include=catalog&extend=inFavorites`,
    map: (entries) => {
      const seen = new Set();
      const out = [];
      for (const entry of entries) {
        const artist = libraryArtist(entry, client.storefront);
        if (!artist || !artist.id || seen.has(artist.id)) continue;
        seen.add(artist.id);
        out.push(artist);
      }
      return out;
    },
  });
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

export async function library({ kind = "tracks", offset = 0 } = {}) {
  const group = kind === "tracks" ? "songs" : kind;
  if (!["songs", "albums", "artists", "playlists"].includes(group)) return { more: false };
  const client = personalClient();
  noteActive();
  const include = { songs: "artists,albums,catalog", albums: "artists,catalog" }[group] ?? "";
  const albumAttrs = new Map();
  const { items, more } = await listing.read({
    offset: pageOffset(offset),
    get: client.get,
    first: `${libraryPath}/${group}?limit=${pageSize}${include ? `&include=${include}` : ""}`,
    map: (entries) => group === "songs" ? toTracks(entries, client.storefront)
      : entries.filter((item) => item?.type === `library-${group}`).map((entry) => {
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
      { mixedLibrary: true },
    );
  }
  return { [kind]: items, more };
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
  const get = catalog ? publicCatalog : client.get;
  const include = group === "albums" ? (catalog ? "tracks,artists" : "tracks,artists,catalog") : "tracks";
  const sameRegion = catalog && client?.storefront === storefront;
  const metadata = `${path}?include=${include}`;
  const [result, otherRegionSaved] = await Promise.all([
    sameRegion ? client.get(`${metadata}&relate=library`).catch((err) => {
      if (err.code !== "signIn") throw err;
      return publicCatalog(metadata);
    }) : get(metadata),
    catalog && client && !sameRegion ? findLibraryId(client, group, catalog).catch(() => null) : null,
  ]);
  const resource = result?.data?.[0];
  if (!resource) throw error("unavailable", "This Apple Music item is unavailable.");
  const item = toItem(resource, storefront, 1600);
  if (catalog) {
    const pattern = resourceIdPattern(group);
    item.saved = Boolean(otherRegionSaved || resource.relationships?.library?.data?.some((entry) => pattern.test(entry.id)));
  }
  const relationship = resource.relationships?.tracks;
  const initial = Array.isArray(relationship?.data) ? relationship : undefined;
  const songs = await allPages(get, `${path}/tracks?limit=100`, initial).catch((err) => {
    if (!initial && !catalog && err.code === "unavailable" && !item.trackCount) return [];
    throw err;
  });
  const tracks = toTracks(songs, storefront, 1200);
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
  if (group === "albums") {
    await restoreReleaseNames([{ item, attrs: albumReleaseAttrs(resource) }], tracks, storefront, { detail: true });
  }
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

async function paginateArtistView(get, view, { maxItems = 50, timeoutMs = 4000 } = {}) {
  const items = Array.isArray(view?.data) ? [...view.data] : [];
  let next = typeof view?.next === "string" ? view.next : "";
  if (!next || items.length >= maxItems) return items.slice(0, maxItems);
  const deadline = Date.now() + timeoutMs;
  const seenPaths = new Set();
  while (next && items.length < maxItems && seenPaths.size < 8) {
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
  const basePath = `/v1/catalog/${storefront}/artists/${catalogId}?views=top-songs,full-albums,singles,similar-artists`;
  let getView = publicCatalog;
  const result = hasSession()
    ? await personalClient().get(`${basePath}&extend=inFavorites`).then((res) => {
      getView = (path, opts) => personalClient().get(path, opts).catch((err) => {
        if (err?.code !== "signIn") throw err;
        return publicCatalog(path, opts);
      });
      return res;
    }).catch((err) => {
      if (err.code !== "signIn") throw err;
      return publicCatalog(basePath);
    })
    : await publicCatalog(basePath);
  const item = result?.data?.[0];
  if (!item) throw error("unavailable", "This Apple Music item is unavailable.");
  const views = item.views ?? {};
  const [fullAlbums, singles] = await Promise.all([
    paginateArtistView(getView, views["full-albums"], { maxItems: 50, timeoutMs: 4000 }),
    paginateArtistView(getView, views.singles, { maxItems: 50, timeoutMs: 4000 }),
  ]);
  const releases = new Map();
  for (const [entries, singleView] of [[fullAlbums,false],[singles,true]]) {
    for (const entry of entries) {
      const attrs = albumReleaseAttrs(entry);
      const item = toItem(entry, storefront);
      const row = releases.get(item.id) ?? {item, attrs, priority:0};
      const suffix = /\s+-\s+(EP|Single)\s*$/i.exec(attrs.name)?.[1].toLowerCase();
      const kind = suffix || item.kind || (singleView ? "single" : "");
      const priority = !kind ? 0 : kind === "ep" ? 4 :
        (suffix || item.kind === "single" || attrs.isSingle) ? 3 : item.kind ? 2 : 1;
      if (priority > row.priority) {
        row.item.kind = kind;
        row.priority = priority;
      }
      releases.set(item.id,row);
    }
  }
  const tracks = toTracks(views["top-songs"]?.data, storefront, 1200);
  await localizeJapaneseTrackTitles(tracks, storefront);
  await restoreReleaseNames([...releases.values()], tracks, storefront);
  return {
    artist: toItem(item, storefront, 1600),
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
