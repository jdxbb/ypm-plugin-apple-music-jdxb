import { catalogStorefront, parseMusicLink } from "./catalog.mjs";
import { accountStorefront, error, hasSession, publicCatalog } from "./account.mjs";
import { personalStation, songStation } from "./browse.mjs";
import { isCatalogSong, isLibrarySong } from "./models.mjs";

import { testConnection as accountConnection } from "./account.mjs";
export { account, profile, signIn, signOut } from "./account.mjs";
export { album, artist, followedArtists, library, playlist, playlists } from "./library.mjs";
export { addToPlaylist, createPlaylist, deletePlaylist, movePlaylistTrack, removeFromPlaylist, renamePlaylist } from "./playlists.mjs";
export { search, similar, suggest } from "./catalog.mjs";
export { browse, home, hotSearches, recent, station } from "./browse.mjs";
export { dislike, liked, isLiked, like, saveAlbum, savePlaylist } from "./favorites.mjs";
export { lookupLyrics, lyrics } from "./lyrics.mjs";
export { playback } from "./lyrics.mjs";
export { scrobble } from "./activity.mjs";
import { losslessStatus, stream } from "./playback.mjs";
export { stream };

/** 设置弹窗「测试连接」:账号连通性 + 在线无损(amdl)状态与登录引导。 */
export async function testConnection({ settings = {} } = {}) {
  const ok = await accountConnection({ settings });
  let suffix;
  try {
    const status = await losslessStatus();
    if (status.amdlState === "ready") {
      suffix = host.t(" Online lossless: amdl ready.");
    } else if (status.amdlState === "login-required" && status.amdlUrl) {
      // amdl 内置 Web 控制台完成 Apple ID + 两步验证(一次登录)
      host.openURL(`${status.amdlUrl}/console/`);
      suffix = host.t(
        " Online lossless: amdl needs a sign-in; its console is now open in your browser.",
      );
    } else if (status.amdlState === "login-required") {
      suffix = host.t(" Online lossless: amdl needs a sign-in. Open its console to sign in.");
    } else {
      suffix = host.t(" Online lossless: backend not running, so AAC playback is used.");
    }
  } catch (cause) {
    if (cause?.code === "signIn") {
      suffix = host.t(" Sign in to the plugin account to check online lossless.");
    } else {
      suffix = host.t(
        " Online lossless: unavailable (allow the plugin to run programs to check its state).",
      );
    }
  }
  return ok + suffix;
}

const openAction = "open-apple-music";
const copyLinkAction = "copy-apple-link";
const detailsAction = "song-details";
const stationAction = "play-personal-station";
const songStationAction = "play-song-station";

const variantLabels = {
  lossless: "Lossless",
  "hires-lossless": "Hi-Res Lossless",
  dolby: "Dolby Audio",
  "dolby-atmos": "Dolby Atmos",
  spatial: "Spatial Audio",
};

function formatSongDetails(song) {
  const a = song?.attributes ?? {};
  const albumAttr = song?.relationships?.albums?.data?.[0]?.attributes ?? {};
  const rows = [];
  if (a.artistName) rows.push(`${host.t("Artist")}: ${a.artistName}`);
  if (a.albumName) rows.push(`${host.t("Album")}: ${a.albumName}`);
  if (a.workName) {
    const part = a.movementName
      ? `${a.movementNumber ? `${a.movementNumber}${a.movementCount ? `/${a.movementCount}` : ""}. ` : ""}${a.movementName}`
      : "";
    rows.push(`${host.t("Work")}: ${part ? `${a.workName} — ${part}` : a.workName}`);
  }
  if (a.composerName) rows.push(`${host.t("Composer")}: ${a.composerName}`);
  if (a.discNumber || a.trackNumber) {
    const pos = [
      a.discNumber ? `${host.t("Disc")} ${a.discNumber}` : "",
      a.trackNumber ? `${host.t("Track")} ${a.trackNumber}` : "",
    ].filter(Boolean).join(" · ");
    if (pos) rows.push(pos);
  }
  if (a.releaseDate) rows.push(`${host.t("Released")}: ${a.releaseDate}`);
  if (a.isrc) rows.push(`ISRC: ${a.isrc}`);
  if (a.contentRating === "explicit" || a.contentRating === "clean") {
    rows.push(`${host.t("Rating")}: ${host.t(a.contentRating === "explicit" ? "Explicit" : "Clean")}`);
  }
  if (Array.isArray(a.audioVariants) && a.audioVariants.length) {
    const labels = [...new Set(a.audioVariants.map((v) => variantLabels[v] ?? v))];
    rows.push(`${host.t("Catalog formats (metadata only)")}: ${labels.join(", ")}`);
  }
  const label = albumAttr.recordLabel || "";
  if (label) rows.push(`${host.t("Record label")}: ${label}`);
  const copyright = albumAttr.copyright || "";
  if (copyright) rows.push(`${host.t("Copyright")}: ${copyright}`);
  const note = (a.editorialNotes?.standard || a.editorialNotes?.short || "").replace(/\s+/g, " ").trim();
  if (note) rows.push(`\n${note}`);
  const text = rows.join("\n").trim();
  return text.length > 980 ? text.slice(0, 977) + "..." : text;
}

function localAlacConfigured() {
  if (typeof host.setting !== "function") return false;
  const mode = host.setting("audioPolicy");
  return (mode === "prefer" || mode === "strict") && host.setting("alacDirectory").trim() !== "";
}

export function trackMenu({ track }) {
  const items = [];
  if (isCatalogSong(track.id)) {
    if (localAlacConfigured()) {
      items.push({ id: "copy-alac-name", title: host.t("Copy ALAC filename") });
    }
    items.push({ id: "refresh-source", title: host.t("Refresh audio source") });
    items.push({ id: detailsAction, title: host.t("Song details") });
  } else if (isLibrarySong(track.id)) {
    items.push({ id: "refresh-source", title: host.t("Refresh audio source") });
  }
  if (hasSession()) {
    items.push({ id: stationAction, title: host.t("Play Your Station") });
    if (isCatalogSong(track.id) && !track.unavailable) {
      items.push({ id: songStationAction, title: host.t("Play Song Station") });
    }
  }
  const link = parseMusicLink(track.url);
  if (link?.type === "song" && link.id === track.id) {
    items.push({ id: copyLinkAction, title: host.t("Copy Apple Music link") });
    items.push({ id: openAction, title: host.t("Open in Apple Music") });
  }
  if (isLibrarySong(track.id)) {
    return { items, hide: ["like", "similar"] };
  }
  return items;
}

export async function menuAction({ id, track }) {
  if (isCatalogSong(track.id) && id === "copy-alac-name") {
    return { copy: track.id + ".m4a" };
  }
  if ((isCatalogSong(track.id) || isLibrarySong(track.id)) && id === "refresh-source") {
    host.cache.invalidate("stream/" + track.id);
    return { toast: host.t("Source refreshed. Replay the song.") };
  }
  if (isCatalogSong(track.id) && id === detailsAction) {
    const link = parseMusicLink(track.url);
    const storefront = link?.storefront || accountStorefront() || catalogStorefront();
    const response = await publicCatalog(`/v1/catalog/${storefront}/songs/${track.id}?include=albums`);
    const song = response?.data?.[0];
    if (!song) throw error("unavailable", "This Apple Music item is unavailable.");
    const title = (song.attributes?.name || track.name || host.t("Song details")).slice(0, 80);
    const message = formatSongDetails(song) || host.t("No additional metadata available.");
    if (typeof host.ui?.dialog === "function") {
      await host.ui.dialog({ title, message, confirmText: host.t("OK") });
      return {};
    }
    return { toast: message.split("\n")[0] };
  }
  if (id === stationAction || (id === songStationAction && isCatalogSong(track.id))) {
    if (!hasSession()) throw error("signIn", "Sign in to play Apple Music songs.");
    const station = id === songStationAction ? await songStation(track.id) : await personalStation();
    if (!station) throw error("unavailable", "This Apple Music station is unavailable.");
    return { station: { id: station.id } };
  }
  const link = parseMusicLink(track.url);
  if (id === copyLinkAction && link?.type === "song" && link.id === track.id) {
    return { copy: link.url, toast: host.t("Link copied.") };
  }
  if (id !== openAction || link?.type !== "song" || link.id !== track.id) {
    throw Object.assign(new Error(host.t("This song has no Apple Music link.")), { code: "unavailable" });
  }
  host.openURL(link.url);
  return {};
}
