import { catalogStorefront, parseMusicLink } from "./catalog.mjs";
import { accountStorefront, error, hasSession, publicCatalog } from "./account.mjs";
import { personalStation, songStation } from "./browse.mjs";
import { isCatalogSong, isLibrarySong } from "./models.mjs";

import { signIn as accountSignIn, signOut as accountSignOut, signInWithToken, testConnection as accountConnection } from "./account.mjs";
export { account, profile } from "./account.mjs";
export { album, artist, followedArtists, library, playlist, playlists } from "./library.mjs";
export { addToPlaylist, createPlaylist, deletePlaylist, movePlaylistTrack, removeFromPlaylist, renamePlaylist } from "./playlists.mjs";
export { search, similar, suggest } from "./catalog.mjs";
export { browse, home, hotSearches, recent, station } from "./browse.mjs";
export { dislike, liked, isLiked, like, saveAlbum, savePlaylist } from "./favorites.mjs";
export { lookupLyrics, lyrics } from "./lyrics.mjs";
export { playback } from "./lyrics.mjs";
export { scrobble } from "./activity.mjs";
import { amdlLogout, amdlMediaToken, amdlSignIn, probeTier, resolvePolicy, stopAuthSidecar, stream } from "./playback.mjs";
export { stream };

/**
 * 设置弹窗「测试连接」:账号连通性 + **后台音质档位自检**(0.1.19 B1.5)。
 * 档位自检不弹窗、不播放,只返回文字结果:用固定测试曲(《听见下雨的声音》)经 amdl resolve
 * 快速探测当前所选档位实际到手的参数并判定是否匹配。
 */
export async function testConnection({ settings = {} } = {}) {
  const ok = await accountConnection({ settings });
  let suffix = "";
  try {
    suffix = await tierReport(settings);
  } catch {
    // 档位自检失败不影响账号连通性结果
  }
  return ok + suffix;
}

async function tierReport(settings) {
  const raw = typeof settings.audioPolicy === "string" && settings.audioPolicy !== ""
    ? settings.audioPolicy
    : host.setting("audioPolicy");
  const mode = resolvePolicy(raw);
  const label = mode === "hires"
    ? host.t("Hi-Res Lossless (up to 192kHz)")
    : mode === "lossless"
      ? host.t("Lossless (up to 48kHz)")
      : host.t("High Quality (AAC)");
  const head = host.t(" Quality check:") + " " + label;
  if (mode === "aac") {
    return head + " — " + host.t("AAC tier does not use the lossless engine.");
  }
  try {
    const p = await probeTier(mode);
    if (p.code === 200) {
      const kbps = p.rate ? `${Math.round(p.rate / 100) / 10}kHz` : "?";
      const got = `${String(p.codec || "").toUpperCase()} ${kbps}/${p.bits || "?"}bit`;
      const match = mode === "hires"
        ? p.quality === "hires"
        : p.quality === "lossless" && p.rate > 0 && p.rate <= 48000;
      if (match) return head + " → " + got + " ✓";
      const fb = p.fallback ? ` (fallback: ${p.fallback})` : "";
      return head + " → " + got + fb + " ✗ " + host.t("does not match the selected tier");
    }
    if (p.code === 503 && String(p.message || "").startsWith("AMDL_LOGIN_REQUIRED")) {
      return head + " ✗ " + host.t("amdl is not signed in.");
    }
    if (p.code === 503) {
      return head + " ✗ " + host.t("amdl backend is unavailable.");
    }
    return head + " ✗ " + host.t("probe failed:") + " " + String(p.message || p.code || "");
  } finally {
    stopAuthSidecar();
  }
}

/**
 * 登录(0.1.19 一次登录):amdl 设备登录(极简登录页小弹窗)产出的 media-user-token
 * 直接作为插件账号会话(source:"amdl")——一次登录同时得到账号会话与在线无损解密。
 * 手工 mediaUserToken 设置优先走原路径;amdl 不可用/失败时回退原有网页账号登录。
 */
export async function signIn() {
  const manual = String(host.setting("mediaUserToken") ?? "").trim();
  if (!manual) {
    try {
      const result = await amdlSignIn();
      if (result.action === "cancelled") {
        throw error("signIn", "Apple Music sign-in was cancelled.");
      }
      if (result.action === "ready" || result.action === "signed-in") {
        const token = await amdlMediaToken();
        const account = await signInWithToken(token.token, { source: "amdl" });
        if (account) return account;
      }
    } catch (cause) {
      if (cause?.code === "signIn") throw cause;
      // amdl 路径不可用 → 回退原有网页账号登录
    } finally {
      stopAuthSidecar();
    }
  }
  return accountSignIn();
}

/** 退出登录:账号登出 + 联动登出 amdl + 停 auth sidecar。 */
export async function signOut() {
  accountSignOut();
  try {
    await amdlLogout();
  } catch {
    // 忽略:登出联动失败不阻塞插件登出
  }
  stopAuthSidecar();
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
    const labels = [...new Set(a.audioVariants.map((v) => host.t(variantLabels[v] ?? v)))];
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
