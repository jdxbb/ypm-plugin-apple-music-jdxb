import { error, personalClient, onSessionReset } from "./account.mjs";
import { diagEvent } from "./diag.mjs";
import { collectionPath, invalidateLibrary, libraryPath } from "./library.mjs";
import { isCatalogSong, isLibrarySong, isSongResource, toItem, toTrack } from "./models.mjs";
import { allPages } from "./pagination.mjs";

const edits = new Map();
onSessionReset(() => edits.clear());

function editPlaylist(id, operation) {
  const client = personalClient();
  const path = collectionPath("playlists", id);
  const previous = edits.get(id);
  const job = (async () => {
    await previous?.catch(() => {});
    const result = await client.get(path);
    const item = result?.data?.[0];
    if (item?.id !== id || item.attributes?.canEdit !== true ||
        (item.attributes.canDelete === false && !item.attributes.hasCatalog)) {
      throw error("unsupported", "Only your editable Apple Music playlists can be changed.");
    }
    return operation(client, path, item);
  })();
  edits.set(id, job);
  const done = () => { if (edits.get(id) === job) edits.delete(id); };
  void job.then(done, done);
  return job;
}

function playlistName(name) {
  const title = typeof name === "string" ? name.trim() : "";
  if (!title) throw error("failed", "Enter a name for the playlist.");
  return title;
}

export async function createPlaylist({ name }) {
  const client = personalClient();
  const result = await client.post(`${libraryPath}/playlists`, { attributes: { name: playlistName(name) } });
  if (!result?.data?.[0]) throw error("failed", "Apple Music did not return the new playlist.");
  invalidateLibrary("playlists");
  return { ...toItem(result.data[0], client.storefront), mine: true, fixed: false, tracks: [] };
}

export function addToPlaylist({ id, trackIds }) {
  const data = trackIds.flatMap((id) => {
    if (isCatalogSong(id)) return [{ id, type: "songs" }];
    if (isLibrarySong(id)) return [{ id, type: "library-songs" }];
    return [];
  });
  if (!data.length || data.length !== trackIds.length) {
    throw error("unavailable", "Some tracks cannot be added to this Apple Music playlist.");
  }
  return editPlaylist(id, async (client, path) => {
    await client.post(`${path}/tracks`, { data });
    invalidateLibrary("playlists", id);
  });
}

export function renamePlaylist({ id, name }) {
  const title = playlistName(name);
  return editPlaylist(id, async (client, path) => {
    await client.patch(path, { attributes: { name: title } });
    invalidateLibrary("playlists", id);
  });
}

export function deletePlaylist({ id }) {
  return editPlaylist(id, async (client, path, item) => {
    if (item.attributes.canDelete === false) {
      throw error("unsupported", "Only your editable Apple Music playlists can be changed.");
    }
    await client.delete(path);
    invalidateLibrary("playlists", id);
  });
}

export function removeFromPlaylist({ id, trackIds }) {
  const wanted = new Set(trackIds);
  if (!wanted.size) return;
  return editPlaylist(id, async (client, path) => {
    const trackPath = `${path}/tracks`;
    const tracks = await allPages(client.get, `${trackPath}?limit=100`);
    const ids = new Set();
    const matched = new Set();
    for (const song of tracks) {
      if (song.type !== "library-songs") continue;
      const catalogId = toTrack(song, client.storefront).id;
      for (const key of [song.id, catalogId]) {
        if (wanted.has(key)) {
          ids.add(song.id);
          matched.add(key);
        }
      }
    }
    if (matched.size !== wanted.size) throw error("failed", "The Apple Music playlist changed. Refresh and try again.");

    let removed = 0;
    try {
      for (const song of ids) {
        const query = new URLSearchParams({ "ids[library-songs]": song, mode: "all" });
        await client.delete(`${trackPath}?${query}`);
        removed++;
      }
    } catch (err) {
      if (removed > 0 && err?.code !== "signIn") {
        diagEvent("playlists", "remove_partial_fail", { removed, total: ids.size, status: err?.status || 0 }, { flush: true });
        throw error("failed", "Some changes succeeded, but the remaining tracks could not be removed. Refresh and try again.");
      }
      diagEvent("playlists", "remove_fail", { status: err?.status || 0, code: err?.code || "error" });
      throw err;
    } finally {
      // A later deletion can fail after earlier requests succeeded.
      invalidateLibrary("playlists", id);
    }
  });
}

export function movePlaylistTrack({ id, from, to }) {
  return editPlaylist(id, async (client, path) => {
    const trackPath = `${path}/tracks`;
    const tracks = await allPages(client.get, `${trackPath}?limit=100`);
    const positions = tracks.flatMap((item, index) => isSongResource(item) ? [index] : []);
    if (![from, to].every((index) => Number.isInteger(index) && index >= 0 && index < positions.length)) {
      throw error("failed", "The Apple Music playlist changed. Refresh and try again.");
    }
    if (from === to) return;
    const songs = positions.map((index) => tracks[index]);
    songs.splice(to, 0, songs.splice(from, 1)[0]);
    positions.forEach((index, position) => { tracks[index] = songs[position]; });
    await client.put(trackPath, { data: tracks.map(({ id, type }) => ({ id, type })) });
    invalidateLibrary("playlists", id);
  });
}
