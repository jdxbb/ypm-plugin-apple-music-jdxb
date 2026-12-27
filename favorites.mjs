import { accountStorefront, error, hasSession, onSessionReset, personalClient } from "./account.mjs";
import { parseCatalogId } from "./catalog.mjs";
import { diagEvent } from "./diag.mjs";
import { localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { fillTrackAlbums, findLibraryId, invalidateLibrary, libraryPath, libraryPlaylists } from "./library.mjs";
import { toTracks } from "./models.mjs";
import { pageOffset, visiblePages } from "./pagination.mjs";

const songRatingsPath = "/v1/me/ratings/songs";
const pageSize = 100;
const libraryIds = {
  albums: /^l\.[\w.-]+$/,
  playlists: /^p\.[\w.-]+$/,
};

function songId(id) {
  return typeof id === "string" ? /^(?:[a-z]{2}:)?(\d+)$/i.exec(id)?.[1] : undefined;
}

async function getIfAvailable(client, path) {
  try {
    return await client.get(path);
  } catch (err) {
    if (err.code !== "unavailable") throw err;
    return null;
  }
}

const pages = visiblePages();
const ratingEdits = new Map();
const ratingQueueTimeoutMs = 20_000;
let favoriteLookup;

onSessionReset(() => {
  favoriteLookup = undefined;
  pages.clear();
  ratingEdits.clear();
});

function favoritePlaylist(client) {
  if (favoriteLookup?.until > Date.now()) return favoriteLookup.job;
  const job = libraryPlaylists(client).then((entries) => {
    const valid = entries.filter(({ id, attributes }) => libraryIds.playlists.test(id) && attributes);
    // Apple doesn't expose a dedicated favorites playlist ID in the library response.
    const names = /^(?:(?:my\s+)?favou?rite songs|我?(?:最|已)?(?:喜[爱愛欢歡]|爱|愛|收藏)的?歌曲|お気に入りの曲|즐겨찾는 노래|lieblingssongs|morceaux favoris|canciones favoritas|brani preferiti|músicas favoritas)$/iu;
    const matchesName = (item) => item.attributes.isFavoriteSongs === true || names.test(item.attributes.name?.trim() ?? "");
    const pick = (list) => {
      const matched = list.filter(matchesName);
      return matched.length === 1 ? matched[0].id : null;
    };
    const found =
      pick(valid.filter(({ attributes }) => attributes.canDelete === false && !attributes.hasCatalog))
      ?? pick(valid.filter(({ attributes }) => attributes.canDelete !== true && !attributes.hasCatalog))
      ?? pick(valid.filter(({ attributes }) => !attributes.hasCatalog));
    if (!found && favoriteLookup?.job === job) favoriteLookup = undefined;
    return found;
  });
  favoriteLookup = { until: Date.now() + 60_000, job };
  void job.catch(() => { if (favoriteLookup?.job === job) favoriteLookup = undefined; });
  return job;
}

export async function favoritePage(offset) {
  const client = personalClient();
  const read = async (id) => {
    const page = await pages.read({
      offset: pageOffset(offset),
      get: client.get,
      first: `${libraryPath}/playlists/${id}/tracks?limit=${pageSize}&include=catalog`,
      map: (items) => toTracks(items, client.storefront),
    });
    await fillTrackAlbums(client, page.items);
    return page;
  };
  let id = await favoritePlaylist(client);
  if (id) {
    try {
      return await read(id);
    } catch (err) {
      if (err.code !== "unavailable") throw err;
      favoriteLookup = undefined;
      pages.clear();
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
  return { items: [], more: false, previous: 0 };
}

export async function liked({ offset = 0 } = {}) {
  const { items: tracks, more } = await favoritePage(offset);
  await localizeJapaneseTrackTitles(tracks, accountStorefront());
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
  return match?.attributes?.value ?? 0;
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

export async function like({ id, on }) {
  const catalogId = songId(id);
  if (!catalogId || typeof on !== "boolean") {
    throw error("unsupported", "Only Apple Music catalog songs can be favorited.");
  }

  return queueRating(catalogId, async (client) => {
    const path = `${songRatingsPath}/${catalogId}`;
    if (on) {
      await writeRatingWithReadback(client, catalogId, 1, () =>
        client.put(path, { type: "rating", attributes: { value: 1 } }),
      );
      // Adding the song to the library and native Favorites playlist is best effort once the rating is saved.
      await Promise.allSettled([
        addToLibrary(client, "songs", catalogId),
        client.post(`/v1/me/favorites?${new URLSearchParams({ "ids[songs]": catalogId })}`),
      ]);
      invalidateLibrary("tracks");
    } else {
      await writeRatingWithReadback(client, catalogId, 0, () => client.delete(path));
    }
    pages.clear();
    if (on) favoriteLookup = undefined;
    host.cache?.invalidate?.("browse/favorites");
  });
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
    pages.clear();
    host.cache?.invalidate?.("browse/favorites");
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

export async function saveAlbum({ id, on }) {
  await saveResource("albums", id, on);
}

export async function savePlaylist({ id, on }) {
  await saveResource("playlists", id, on);
}
