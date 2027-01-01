import { error, hasSession, onSessionReset, personalClient } from "./account.mjs";
import { parseCatalogId } from "./catalog.mjs";
import { diagEvent } from "./diag.mjs";
import {
  appleApiLanguage,
  clearFavoritePlaylistCache,
  clearLibraryCache,
  favoritePage,
  fetchArtistFavoriteStates,
  findLibraryId,
  invalidateLibrary,
  libraryPath,
  readFavoriteFlag,
} from "./library.mjs";
import { rememberAlbumFavoriteState } from "./models.mjs";
import { withDeadline } from "./net-guard.mjs";

const songRatingsPath = "/v1/me/ratings/songs";
const pageSize = 100;
let artistResolutionTail = Promise.resolve();
let albumResolutionTail = Promise.resolve();
const libraryIds = {
  albums: /^l\.[\w.-]+$/,
  artists: /^r\.[\w.-]+$/,
  playlists: /^p\.[\w.-]+$/,
};

function songId(id) {
  return typeof id === "string" ? /^(?:[a-z]{2}:)?(\d+)$/i.exec(id)?.[1] : undefined;
}

async function getIfAvailable(client, path, signal) {
  try {
    return await client.get(path, { signal });
  } catch (err) {
    if (err.code !== "unavailable") throw err;
    return null;
  }
}

const ratingEdits = new Map();
const artistEdits = new Map();
const albumEdits = new Map();
const ratingQueueTimeoutMs = 20_000;
const favoriteViewPaths = Object.freeze({
  albums: Object.freeze(["home", "browse", "profile", "library/albums", "album", "artist"]),
});
onSessionReset(() => {
  ratingEdits.clear();
  artistEdits.clear();
  albumEdits.clear();
  albumResolutionTail = Promise.resolve();
  artistResolutionTail = Promise.resolve();
});

export { favoritePage };

export async function liked({ offset = 0 } = {}) {
  const { items: tracks, more } = await favoritePage(offset);
  return { tracks, more };
}

export async function isLiked({ ids = [] } = {}) {
  const result = Object.fromEntries(ids.map((id) => [id, false]));
  const catalogIds = [...new Set(ids.map(songId).filter(Boolean))];
  if (!catalogIds.length || !hasSession()) return result;

  const client = personalClient();
  const positive = new Set();
  for (let i = 0; i < catalogIds.length; i += pageSize) {
    const params = new URLSearchParams({ ids: catalogIds.slice(i, i + pageSize).join(",") });
    const page = await client.get(`${songRatingsPath}?${params}`);
    for (const rating of page?.data ?? []) {
      if (rating.attributes?.value === 1) positive.add(rating.id);
    }
  }
  for (const id of ids) result[id] = positive.has(songId(id));
  return result;
}

function isUncertainWriteError(err) {
  if (!err) return false;
  if (err.code === "signIn" || err.code === "unavailable" || err.code === "unsupported") return false;
  if (Number.isInteger(err.status)) return err.status >= 500 || err.status === 408;
  return true;
}

async function readSongRating(client, catalogId) {
  const params = new URLSearchParams({ ids: catalogId });
  const page = await client.get(`${songRatingsPath}?${params}`);
  const match = (page?.data ?? []).find((item) => item.id === catalogId);
  const value = match?.attributes?.value;
  return Number.isFinite(value) ? value : null;
}

async function writeRatingWithReadback(client, catalogId, expected, write) {
  try {
    await write();
  } catch (err) {
    if (!isUncertainWriteError(err)) {
      diagEvent("favorites", "rating_fail", { id: catalogId, target: expected, status: err?.status || 0, code: err?.code || "error" });
      throw err;
    }
    let current;
    try {
      current = await readSongRating(client, catalogId);
    } catch {
      diagEvent("favorites", "rating_readback_fail", { id: catalogId, target: expected });
      throw err;
    }
    if (current !== expected) {
      diagEvent("favorites", "rating_unconfirmed", { id: catalogId, target: expected, actual: current });
      throw err;
    }
    diagEvent("favorites", "rating_readback_ok", { id: catalogId, target: expected });
  }
}

function queueRating(catalogId, operation) {
  const client = personalClient();
  const deadline = Date.now() + ratingQueueTimeoutMs;
  const previous = ratingEdits.get(catalogId);
  const job = (async () => {
    if (previous) await previous;
    client.check();
    if (Date.now() >= deadline) {
      diagEvent("favorites", "rating_queue_timeout", { id: catalogId });
      throw error("failed", "The Apple Music rating request timed out.");
    }
    return operation(client);
  })();
  ratingEdits.set(catalogId, job);
  const done = () => { if (ratingEdits.get(catalogId) === job) ratingEdits.delete(catalogId); };
  void job.then(done, done);
  return job;
}

function refreshFavoriteSongs() {
  clearFavoritePlaylistCache();
}

function notifyFavoriteToast(key) {
  try {
    if (typeof host === "undefined" || typeof host.ui?.toast !== "function") return;
    host.ui.toast(typeof host.t === "function" ? host.t(key) : key);
  } catch {
    // A feedback toast must never turn a confirmed Apple Music write into an error.
  }
}

function invalidateFavoriteViews(group) {
  const paths = favoriteViewPaths[group];
  if (paths) host.cache?.invalidate?.(paths);
}

export async function like({ id, on }) {
  const catalogId = songId(id);
  if (!catalogId || typeof on !== "boolean") {
    throw error("unsupported", "Only Apple Music catalog songs can be favorited.");
  }

  const result = await queueRating(catalogId, async (client) => {
    const path = `${songRatingsPath}/${catalogId}`;
    if (on) {
      await writeRatingWithReadback(client, catalogId, 1, () =>
        client.put(path, { type: "rating", attributes: { value: 1 } }),
      );
      // Keep the favorite state independent from the library. Apple Music applies
      // its own "Add & Delete Favorite Songs" setting when appropriate.
      try {
        await client.post(
          `/v1/me/favorites?${new URLSearchParams({ "ids[songs]": catalogId, l: appleApiLanguage(), platform: "web" })}`,
          undefined,
          { ignoreBody: true },
        );
      } catch (err) {
        // The rating is the authoritative favorite state. Native Favorites is an
        // optional mirror and must not turn a completed rating into a failure.
        client.check();
        diagEvent("favorites", "song_playlist_sync_fail", {
          id: catalogId,
          status: err?.status || 0,
          code: err?.code || "error",
        });
      }
    } else {
      await writeRatingWithReadback(client, catalogId, 0, () => client.delete(path));
    }
    refreshFavoriteSongs();
  });
  notifyFavoriteToast(on ? "Added to favorites." : "Removed from favorites.");
  return result;
}

export async function dislike({ id } = {}) {
  const catalogId = songId(id);
  if (!catalogId) {
    throw error("unsupported", "Only Apple Music catalog songs can be rated.");
  }
  return queueRating(catalogId, async (client) => {
    await writeRatingWithReadback(client, catalogId, -1, () =>
      client.put(`${songRatingsPath}/${catalogId}`, { type: "rating", attributes: { value: -1 } }),
    );
    refreshFavoriteSongs();
  });
}

function addToLibrary(client, group, id) {
  const params = new URLSearchParams({ [`ids[${group}]`]: id });
  return client.post(`${libraryPath}?${params}`);
}

async function saveResource(group, id, on) {
  const isLibraryId = typeof id === "string" && libraryIds[group].test(id);
  const catalog = isLibraryId ? null : parseCatalogId(id, group);
  if ((!isLibraryId && !catalog) || typeof on !== "boolean") {
    throw error("unavailable", "This Apple Music item is unavailable.");
  }

  const client = personalClient();
  if (on) {
    if (!catalog) return;
    await addToLibrary(client, group, catalog.id);
    const details = group === "albums" ? "album" : "playlist";
    invalidateLibrary(group, undefined, `${details}/${id}`);
    return;
  }

  const ownId = catalog ? await findLibraryId(client, group, catalog) : id;
  if (!ownId) return;

  const path = `${libraryPath}/${group}/${ownId}`;
  if (group === "playlists") {
    // Removing an owned playlist from the library would delete it for its owner.
    const page = await getIfAvailable(client, path);
    if (!page) return;
    const playlist = page.data?.[0];
    if (playlist?.id !== ownId || playlist.attributes?.canEdit !== false || playlist.attributes.canDelete === false) {
      throw error("unsupported", "Only saved playlists from other creators can be removed here.");
    }
  }

  try {
    await client.delete(path);
  } catch (err) {
    if (err.code !== "unavailable") throw err;
  }
  const details = group === "albums" ? "album" : "playlist";
  invalidateLibrary(group, ownId, ...(catalog ? [`${details}/${id}`] : []));
}

async function resolveAlbumFavoriteTarget(client, id, signal) {
  const catalog = parseCatalogId(id, "albums");
  if (catalog) return { type: "albums", targetId: catalog.id, libraryId: "", storefront: catalog.storefront };
  const result = await getIfAvailable(client, `${libraryPath}/albums/${id}?include=catalog`, signal);
  const linked = result?.data?.[0]?.relationships?.catalog?.data?.find(
    (entry) => entry?.type === "albums" && /^\d+$/.test(String(entry.id ?? "")),
  );
  if (linked) {
    return { type: "albums", targetId: String(linked.id), libraryId: id, storefront: client.storefront };
  }
  return { type: "library-albums", targetId: id, libraryId: id, storefront: client.storefront };
}

async function readAlbumFavorite(client, target) {
  const path = target.libraryId
    ? `${libraryPath}/albums/${target.libraryId}?include=catalog`
    : `/v1/catalog/${target.storefront || client.storefront}/albums/${target.targetId}?relate=library`;
  const resource = (await client.get(path))?.data?.[0];
  const catalog = resource?.relationships?.catalog?.data?.find((entry) => entry?.type === "albums");
  let known = false;
  const library = resource?.relationships?.library?.data ?? [];
  for (const attrs of [resource?.attributes, catalog?.attributes, ...library.map((entry) => entry?.attributes)]) {
    const flag = readFavoriteFlag(attrs);
    if (flag === true) return true;
    if (flag === false) known = true;
  }
  if (target.libraryId) {
    const params = new URLSearchParams({ ids: target.libraryId });
    const ratings = await client.get(`/v1/me/ratings/library-albums?${params}`);
    const value = ratings?.data?.find((entry) => String(entry?.id) === String(target.libraryId))?.attributes?.value;
    if (Number.isFinite(value)) return value === 1;
  }
  return known ? false : null;
}

function queueAlbumFavorite(client, target, deadline, operation) {
  const key = `${target.type}:${target.targetId}`;
  const previous = albumEdits.get(key);
  const job = (async () => {
    if (previous) await previous.catch(() => {});
    client.check();
    if (Date.now() >= deadline) {
      diagEvent("favorites", "album_queue_timeout", { id: target.targetId });
      throw error("failed", "The Apple Music album request timed out.");
    }
    return operation(target);
  })();
  albumEdits.set(key, job);
  const done = () => { if (albumEdits.get(key) === job) albumEdits.delete(key); };
  void job.then(done, done);
  return job;
}

export async function saveAlbum({ id, on }) {
  if (typeof id !== "string" || !id.trim() || typeof on !== "boolean") {
    throw error("unsupported", "Only Apple Music albums can be favorited.");
  }
  const cleanId = id.trim();
  if (!parseCatalogId(cleanId, "albums") && !libraryIds.albums.test(cleanId)) {
    throw error("unsupported", "Only Apple Music albums can be favorited.");
  }
  const client = personalClient();
  const deadline = Date.now() + ratingQueueTimeoutMs;
  // Start lookups together. Only registration must follow click order, since
  // a library ID and a storefront ID can resolve to the same write queue.
  const lookup = withDeadline(deadline, (signal) => resolveAlbumFavoriteTarget(client, cleanId, signal))
    .then(target => ({ target }), err => ({ err }));
  const registered = albumResolutionTail.then(async () => {
    const { target, err } = await lookup;
    client.check();
    if (err) throw err;
    return { job: queueAlbumFavorite(client, target, deadline, write) };
  });
  albumResolutionTail = registered.then(() => {}, () => {});
  return (await registered).job;

  async function write(target) {
    const params = new URLSearchParams({
      [`ids[${target.type}]`]: target.targetId,
      l: appleApiLanguage(),
      platform: "web",
    });
    const path = `/v1/me/favorites?${params}`;
    try {
      if (on) await client.post(path, undefined, { ignoreBody: true });
      else await client.delete(path, { ignoreBody: true });
    } catch (err) {
      if (!isUncertainWriteError(err)) throw err;
      const current = await readAlbumFavorite(client, target).catch(() => null);
      if (current !== on) throw err;
      diagEvent("favorites", "album_readback_ok", { id: target.targetId, on, type: target.type });
    }
    if (target.type === "albums") {
      rememberAlbumFavoriteState(target.storefront || client.storefront, target.targetId, on);
    }
    // Content.SaveAlbum already invalidates the detail key after this call.
    // The host has no row-level update for a plugin-provided full library, so
    // album favorite writes invalidate the related content views together.
    // Apple Music decides whether a canceled album also leaves the library,
    // so the library list must be re-read for either mode.
    clearLibraryCache("albums");
    invalidateFavoriteViews("albums");
  }
}

export async function savePlaylist({ id, on }) {
  await saveResource("playlists", id, on);
}

function queueArtistFollow(client, key, deadline, operation) {
  const previous = artistEdits.get(key);
  const job = (async () => {
    if (previous) await previous.catch(() => {});
    client.check();
    if (Date.now() >= deadline) {
      diagEvent("favorites", "follow_queue_timeout", { id: key.startsWith("r.") ? "library" : key });
      throw error("failed", "The Apple Music rating request timed out.");
    }
    return operation();
  })();
  artistEdits.set(key, job);
  const done = () => { if (artistEdits.get(key) === job) artistEdits.delete(key); };
  void job.then(done, done);
  return job;
}

async function resolveArtistFollowTarget(client, id) {
  const catalog = parseCatalogId(id, "artists");
  if (catalog) {
    return { type: "artists", targetId: catalog.id, libraryId: "" };
  }
  if (libraryIds.artists.test(id)) {
    const res = await getIfAvailable(client, `${libraryPath}/artists/${id}?include=catalog`);
    const linked = res?.data?.[0]?.relationships?.catalog?.data?.find(
      (entry) => entry?.type === "artists" && /^\d+$/.test(String(entry.id ?? "")),
    );
    if (linked) {
      return { type: "artists", targetId: String(linked.id), libraryId: id };
    }
    return { type: "library-artists", targetId: id, libraryId: id };
  }
  throw error("unsupported", "Only Apple Music artists can be followed.");
}

async function readArtistFollowing(client, target) {
  const states = target.type === "artists"
    ? await fetchArtistFavoriteStates(client, client.storefront, [target.targetId], [])
    : await fetchArtistFavoriteStates(client, client.storefront, [], [target.targetId]);
  return states.has(target.targetId) ? states.get(target.targetId) : null;
}

export async function followArtist({ id, on } = {}) {
  if (typeof id !== "string" || !id.trim() || typeof on !== "boolean") {
    throw error("unsupported", "Only Apple Music artists can be followed.");
  }
  const cleanId = id.trim();
  if (!parseCatalogId(cleanId, "artists") && !libraryIds.artists.test(cleanId)) {
    throw error("unsupported", "Only Apple Music artists can be followed.");
  }
  const client = personalClient();
  const deadline = Date.now() + ratingQueueTimeoutMs;
  // Resolve aliases in click order. Writes wait only for the same resolved artist.
  const resolving = artistResolutionTail.then(() => resolveArtistFollowTarget(client, cleanId));
  artistResolutionTail = resolving.catch(() => {});
  const target = await resolving;
  client.check();
  const result = await queueArtistFollow(client, target.targetId, deadline, async () => {
    const params = new URLSearchParams({
      [`ids[${target.type}]`]: target.targetId,
      l: appleApiLanguage(),
      platform: "web",
    });
    const path = `/v1/me/favorites?${params}`;
    const logId = target.type === "artists" ? target.targetId : "library";
    try {
      if (on) await client.post(path, undefined, { ignoreBody: true });
      else await client.delete(path, { ignoreBody: true });
    } catch (err) {
      if (!isUncertainWriteError(err)) {
        diagEvent("favorites", "follow_fail", { id: logId, on, type: target.type, status: err?.status || 0, code: err?.code || "error" });
        throw err;
      }
      let current = null;
      try {
        current = await readArtistFollowing(client, target);
      } catch {
        diagEvent("favorites", "follow_readback_fail", { id: logId, on, type: target.type });
        throw err;
      }
      if (current !== on) {
        diagEvent("favorites", "follow_unconfirmed", { id: logId, on, type: target.type, actual: String(current) });
        throw err;
      }
      diagEvent("favorites", "follow_readback_ok", { id: logId, on, type: target.type });
    }
    diagEvent("favorites", "follow_ok", { id: logId, on, type: target.type });
    // Host Content.FollowArtist already invalidates artist/<id> and library/followedArtists
    // silently and reloads the library in the background; avoid host.cache.invalidate here so
    // the visible artist page does not bump Content.Revision and reload wholesale.
    clearLibraryCache("artists");
  });
  notifyFavoriteToast(on ? "Followed artist." : "Unfollowed artist.");
  return result;
}
