import { catalogStorefront, parseMusicLink } from "./catalog.mjs";
import { accountStorefront, error, hasSession, publicCatalog } from "./account.mjs";
import { personalStation, songStation } from "./browse.mjs";
import { diagEvent, diagState, flushDiag } from "./diag.mjs";
import { BUNDLE_VARIANT, normalizePlatformArch, notifyPlatformOnce } from "./lossless-bundle.mjs";
import { localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { isCatalogSong, isLibrarySong, toTracks } from "./models.mjs";
import { noteActive } from "./stats.mjs";

import { signIn as accountSignIn, signOut as accountSignOut, signInWithToken, testConnection as accountConnection } from "./account.mjs";
export { account, profile } from "./account.mjs";
export { album, artist, followedArtists, library, playlist, playlists, search } from "./library.mjs";
export { addToPlaylist, createPlaylist, deletePlaylist, movePlaylistTrack, removeFromPlaylist, renamePlaylist } from "./playlists.mjs";
export { similar, suggest } from "./catalog.mjs";
export { browse, home, hotSearches, recent, station } from "./browse.mjs";
export { dislike, followArtist, liked, isLiked, like, saveAlbum, savePlaylist } from "./favorites.mjs";
import { refreshLyrics } from "./lyrics.mjs";
export { lookupLyrics, lyrics } from "./lyrics.mjs";
export { playback } from "./lyrics.mjs";
export { scrobble } from "./activity.mjs";
import {
  amdlLogout,
  amdlMediaToken,
  amdlSignIn,
  beginAmdlSignIn,
  beginAuthSidecarUse,
  clearLosslessSkip,
  endAuthSidecarUse,
  helperProgram,
  isAmdlSignInCurrent,
  markSidecarRetained,
  normalizeAlacDirectory,
  onlineLosslessSupported,
  probeTier,
  playbackNotice,
  playbackPermissionDenied,
  refreshSong,
  sanitizeLosslessDetail,
  resolvePolicy,
  stopAuthSidecar,
  stream,
  syncCurrentSidecarDiag,
  waitForAmdlReady,
  withPreservedSidecar,
} from "./playback.mjs";
export { stream };

function tr(en, zh) {
  const out = typeof host?.t === "function" ? host.t(en) : en;
  if (out && out !== en) return out;
  return zh && /^zh/i.test(host?.language?.() ?? "") ? zh : en;
}

async function confirmSignInWithoutPlayback() {
  try {
    const confirmed = await host.ui.dialog({
      title: host.t("Permission to run local programs is off"),
      message: host.t(
        "Both AAC and lossless playback require this permission.\n\n1. Open Plugin Settings and enable “Run local programs”.\n2. Click Save first. Don’t sign in yet.\n3. Reopen Plugin Settings and click Sign In.\n\nIf you sign in now, you can browse your library, but you won’t be able to play music.",
      ),
      cancelText: host.t("Enable first"),
      confirmText: host.t("Sign in anyway"),
    });
    return confirmed === true;
  } catch {
    console.log("[lossless] stage=permission_notice result=unavailable");
    return false;
  }
}

/**
 * 设置弹窗「测试连接」:账号连通性 + **后台音质档位自检**(0.1.19 B1.5)。
 * 档位自检不弹窗、不播放,只返回文字结果:按账号地区匹配测试曲经 amdl resolve
 * 快速探测当前所选档位实际到手的参数并判定是否匹配。
 */
export async function testConnection({ settings = {} } = {}) {
  void notifyPlatformOnce();
  const deadline = Date.now() + 26000; // 严守宿主 30s CallTimeout，留足余量避免覆盖账号成功结果
  let ok;
  try {
    ok = await accountConnection({ settings, deadline });
    noteActive();
    console.log("[lossless] stage=settings_connection result=ok");
    diagState({ lastTestConnection: "ok" });
    diagEvent("settings", "test_connection_ok", { storefront: accountStorefront() || "unknown" }, { flush: true });
  } catch (cause) {
    console.log("[lossless] stage=settings_connection result=failed");
    diagState({ lastTestConnection: "failed" });
    diagEvent("settings", "test_connection_fail", { code: cause?.code || "error", status: cause?.status || 0 }, { flush: true });
    throw cause;
  }
  let suffix = "";
  try {
    suffix = await tierReport(settings, deadline);
  } catch {
    // 档位自检失败不影响账号连通性结果
  }
  flushDiag();
  return ok + suffix;
}

async function tierReport(settings, deadline = Date.now() + 22000) {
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
  try {
    helperProgram();
  } catch (cause) {
    return head + " ✗ " + cause.message;
  }
  if (mode === "aac") {
    return head + " — " + host.t("AAC tier does not use the lossless engine.");
  }
  if (!onlineLosslessSupported()) {
    const normArch = normalizePlatformArch(host?.arch);
    const altHint =
      BUNDLE_VARIANT === "primary" &&
      (host?.platform === "linux" || host?.platform === "darwin") &&
      normArch === "x64"
        ? " (Linux x64 / macOS Intel lossless repo: jdxbb/ypm-plugin-apple-music-jdxb-linux-macintel)"
        : "";
    return head + " ✗ " + host.t("Online lossless is not supported on this platform; playback uses AAC.") + altHint;
  }
  const remaining = deadline - Date.now();
  if (remaining < 3000) {
    return head + " ✗ " + host.t("probe failed:") + " timeout";
  }
  beginAuthSidecarUse();
  try {
    const p = await probeTier(mode, undefined, { timeoutMs: remaining });
    if (p.code === 200) {
      const kbps = p.rate ? `${Math.round(p.rate / 100) / 10}kHz` : "?";
      const got = `${String(p.codec || "").toUpperCase()} ${kbps}/${p.bits || "?"}bit`;
      if (p.verdict === "alac") return head + " → " + got + " ✓";
      const fb = p.fallback ? ` (fallback: ${p.fallback})` : "";
      return head + " → " + got + fb + " ✗ " + host.t("does not match the selected tier");
    }
    if (p.code === 503 && String(p.message || "").startsWith("AMDL_LOGIN_REQUIRED")) {
      return head + " ✗ " + host.t("amdl is not signed in.");
    }
    if (p.code === 503) {
      return head + " ✗ " + host.t("amdl backend is unavailable.") + " " + sanitizeLosslessDetail(p.message);
    }
    const detail = sanitizeLosslessDetail(p.message);
    const help = detail.includes("apple_code=3058")
      ? (/^zh/i.test(host.language?.() ?? "") ? " https://support.apple.com/zh-cn/118292" : " https://support.apple.com/118292")
      : "";
    return head + " ✗ " + host.t("probe failed:") + " " + (playbackNotice(detail) || detail) + help;
  } catch (cause) {
    console.log(`[lossless] stage=settings_probe result=${cause?.diagnostic || "unavailable"}`);
    diagEvent("probe", "settings_error", {
      tier: mode,
      reason: cause?.diagnostic || cause?.code || "unavailable",
    }, { flush: true });
    if (cause?.diagnostic === "process_denied") return head + " ✗ " + cause.message;
    if (cause?.code === "setup") {
      return head + " ✗ " + host.t("amdl backend is unavailable.");
    }
    return head + " ✗ " + host.t("probe failed:") + " " + sanitizeLosslessDetail(cause?.message);
  } finally {
    endAuthSidecarUse();
    stopAuthSidecar();
  }
}

/**
 * 登录(0.1.19 一次登录):amdl 设备登录(极简登录页小弹窗)产出的 media-user-token
 * 直接作为插件账号会话(source:"amdl")——一次登录同时得到账号会话与在线无损解密。
 * 登录前先检查当前包的本机助手权限。手工 mediaUserToken 设置和不支持在线无损的包
 * 仍走各自原路径;缺 WebView2 时回退系统浏览器打开 /login 并在保持 sidecar 存活的同时轮询等待就绪。
 */
export async function signIn() {
  const manual = String(host.setting("mediaUserToken") ?? "").trim();
  const epoch = beginAmdlSignIn();
  const engineLogin = !manual && onlineLosslessSupported();
  const tier = resolvePolicy(host.setting("audioPolicy"));
  let fallback = "";
  if (engineLogin) {
    let keepSidecar = false;
    let stage = "engine_status";
    fallback = "engine_down";
    console.log(`[lossless] stage=login_start tier=${tier}`);
    diagEvent("auth", "login_start", { tier, route: "engine" }, { flush: true });
    beginAuthSidecarUse();
    try {
      let result = await amdlSignIn();
      if (!isAmdlSignInCurrent(epoch)) return null;
      console.log(`[lossless] stage=login_route action=${result.action}`);
      diagEvent("auth", "login_route", {
        action: result.action,
        startupReason: result.startupReason || "",
        amdlState: result.amdlState || "",
      }, { flush: true });
      if (result.startupReason) fallback = result.startupReason;
      if (result.action === "pending") fallback = "login_incomplete";
      if (result.action === "cancelled") {
        throw error("signIn", "Apple Music sign-in was cancelled.");
      }
      const hostAborted = Boolean(result.hostSignInAborted);
      if (result.action === "opened-browser") {
        const promptText = host.t("Complete Apple Music sign-in in the login window.");
        try {
          host.signInPrompt?.({ text: promptText });
        } catch {
          /* 宿主不支持 signInPrompt 时静默忽略 */
        }
        if (hostAborted) {
          // 宿主 v3.2.0 在 webSignIn 抛错后已清空 busy 并静默忽略 signInPrompt，
          // 改由不受 busy 限制的 host.ui.toast 向用户展示引导。
          try {
            host.ui?.toast?.(promptText);
          } catch {
            /* 忽略不支持 ui.toast 的宿主 */
          }
        }
        const waited = await waitForAmdlReady({ epoch });
        if (waited.amdlState === "ready") {
          result = { ...waited, action: "signed-in" };
        } else if (waited.amdlState === "cancelled") {
          throw error("signIn", "Apple Music sign-in was cancelled.");
        } else {
          throw error("signIn", host.t("Apple Music sign-in was not completed in the login window."));
        }
      }
      if (result.action === "ready" || result.action === "signed-in") {
        if (!isAmdlSignInCurrent(epoch)) return null;
        const check = result.action === "signed-in" ? result.loginProbe : "unchecked";
        console.log(`[lossless] stage=login_probe tier=${tier} result=${check}`);
        diagState({ loginProbe: check });
        diagEvent("auth", "login_probe", { tier, result: check }, { flush: true });
        await syncCurrentSidecarDiag(result.base);
        stage = "account_token";
        const token = await amdlMediaToken();
        if (!isAmdlSignInCurrent(epoch)) return null;
        stage = "account_verify";
        const account = await withPreservedSidecar(() =>
          signInWithToken(token.token, { source: "amdl" }),
        );
        if (!isAmdlSignInCurrent(epoch) || !account) {
          return null;
        }
        clearLosslessSkip();
        const playbackStatus = check === "alac" ? "probe_passed" : check === "unchecked" ? "unchecked" : "probe_failed";
        console.log(`[lossless] stage=account_login source=engine playback=${playbackStatus}`);
        diagEvent("auth", "account_login", {
          source: "engine",
          storefront: accountStorefront() || "unknown",
          playback: playbackStatus,
        }, { flush: true });
        const notice = playbackNotice(check);
        if (notice) {
          try { host.ui?.toast?.(notice); } catch {}
        }
        if (hostAborted) {
          // 宿主 v3.2.0 在 webSignIn 报错后已递增 gen，本次 signIn 返回值会被宿主忽略；
          // 会话与 amdl 登录态均已保存，提示用户再点一次「登录」即可立刻同步界面状态。
          try {
            host.ui?.toast?.(
              host.t("Sign-in complete. Click Sign In again if needed."),
            );
          } catch {
            /* 忽略不支持 ui.toast 的宿主 */
          }
        }
        if (resolvePolicy(host.setting("audioPolicy")) !== "aac") {
          markSidecarRetained();
          keepSidecar = true;
        }
        noteActive();
        return account;
      }
    } catch (cause) {
      if (cause?.code === "signIn") {
        console.log(`[lossless] stage=${stage} result=sign_in_incomplete`);
        diagEvent("auth", "login_incomplete", { stage }, { flush: true });
        throw cause;
      }
      if (!isAmdlSignInCurrent(epoch)) return null;
      fallback = cause?.diagnostic || stage + "_failed";
      console.log(`[lossless] stage=${stage} result=${fallback}`);
      diagEvent("auth", "login_stage_failed", { stage, reason: fallback }, { flush: true });
      await syncCurrentSidecarDiag();
    } finally {
      endAuthSidecarUse();
      if (!keepSidecar) stopAuthSidecar();
    }
    if (!isAmdlSignInCurrent(epoch)) return null;
  } else if (playbackPermissionDenied()) {
    fallback = "process_denied";
  } else {
    void notifyPlatformOnce();
  }
  // Ask once per click, before token verification or opening web sign-in.
  if (fallback === "process_denied") {
    const confirmed = await confirmSignInWithoutPlayback();
    if (!isAmdlSignInCurrent(epoch)) return null;
    if (!confirmed) throw error("signIn", "Apple Music sign-in was cancelled.");
  }
  if (engineLogin) {
    console.log(`[lossless] stage=login_route action=web reason=${fallback} tier=${tier}`);
    diagEvent("auth", "login_web_fallback", { reason: fallback, tier }, { flush: true });
    if (tier !== "aac" && fallback !== "process_denied") {
      const text = tr(
        "Lossless sign-in incomplete. Opening sign-in window (AAC only).",
        "无损登录未完成，将打开登录窗口，仅用于 AAC 播放。",
      );
      try {
        if (typeof host.ui?.toast === "function") host.ui.toast(text);
        else if (typeof host.signInPrompt === "function") host.signInPrompt({ text });
      } catch { console.log("[lossless] stage=login_notice result=unavailable"); }
    }
  }
  const route = manual ? "manual" : "web";
  try {
    const account = await accountSignIn();
    if (account) noteActive();
    console.log(`[lossless] stage=account_login source=${route} result=${account ? "connected" : "cancelled"} playback=unchecked`);
    diagEvent("auth", "account_login", {
      source: route,
      result: account ? "connected" : "cancelled",
      storefront: accountStorefront() || "none",
    }, { flush: true });
    return account;
  } catch (cause) {
    console.log(`[lossless] stage=account_login source=${route} result=failed`);
    diagEvent("auth", "account_login_failed", {
      source: route,
      code: cause?.code || "error",
      status: cause?.status || 0,
    }, { flush: true });
    throw cause;
  }
}

/** 退出登录:先清插件会话(期间暂留单实例 sidecar 供登出联动复用,避免 Windows 双进程争用 amdl.db)→ 登出 amdl → 强停 sidecar。 */
export async function signOut() {
  diagEvent("auth", "sign_out_start", { losslessSupported: onlineLosslessSupported() ? "yes" : "no" }, { flush: true });
  if (!onlineLosslessSupported()) {
    accountSignOut();
    return;
  }
  await withPreservedSidecar(() => accountSignOut());
  try {
    if (!await amdlLogout()) {
      host.ui?.toast?.(tr(
        "Plugin signed out. Engine status unconfirmed. Check before switching.",
        "插件已退出。引擎状态未确认，请先核对。",
      ));
    }
  } catch {
    // 忽略:登出联动失败不阻塞插件登出
  } finally {
    stopAuthSidecar({ force: true });
  }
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
  return (
    resolvePolicy(host.setting("audioPolicy")) !== "aac" &&
    normalizeAlacDirectory(host.setting("alacDirectory")) !== ""
  );
}

export function trackMenu({ track }) {
  const items = [];
  if (isCatalogSong(track.id)) {
    if (localAlacConfigured()) {
      items.push({ id: "copy-alac-name", title: host.t("Copy ALAC filename") });
    }
    items.push({ id: "refresh-source", title: host.t("Refresh audio source") });
    items.push({ id: "refresh-lyrics", title: host.t("Refresh lyrics") });
    items.push({ id: detailsAction, title: host.t("Song details") });
  } else if (isLibrarySong(track.id)) {
    items.push({ id: "refresh-source", title: host.t("Refresh audio source") });
    items.push({ id: "refresh-lyrics", title: host.t("Refresh lyrics") });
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

async function trackIsCurrentlyPlaying(track) {
  if (typeof host?.player?.current !== "function") return false;
  try {
    const snapshot = await host.player.current();
    const current = snapshot?.track;
    if (!snapshot?.playing || !current) return false;
    return String(current.id ?? "") === String(track?.id ?? "") &&
      (!track?.source || !current.source || current.source === track.source);
  } catch {
    return false;
  }
}

export async function menuAction({ id, track }) {
  if (isCatalogSong(track.id) && id === "copy-alac-name") {
    return { copy: track.id + ".m4a" };
  }
  if ((isCatalogSong(track.id) || isLibrarySong(track.id)) && id === "refresh-source") {
    await refreshSong(track.id);
    diagEvent("stream", "refresh_source", { id: isLibrarySong(track.id) ? "upload" : track.id });
    host.cache.invalidate("stream/" + track.id);
    return { toast: host.t("Source refreshed. Replay the song.") };
  }
  if ((isCatalogSong(track.id) || isLibrarySong(track.id)) && id === "refresh-lyrics") {
    const wasPlaying = await trackIsCurrentlyPlaying(track);
    const evicted = refreshLyrics(track);
    diagEvent("lyrics", "refresh_lyrics", { id: isLibrarySong(track.id) ? "upload" : track.id, evicted });
    const toast = wasPlaying
      ? host.t("Lyrics refreshed. Switch songs and replay.")
      : host.t("Lyrics refreshed. Replay it.");
    return { toast };
  }
  if (isCatalogSong(track.id) && id === detailsAction) {
    const link = parseMusicLink(track.url);
    const storefront = link?.storefront || accountStorefront() || catalogStorefront();
    const response = await publicCatalog(`/v1/catalog/${storefront}/songs/${track.id}?include=albums`);
    let song = response?.data?.[0];
    if (!song) throw error("unavailable", "This Apple Music item is unavailable.");
    const displayTracks = toTracks([song], storefront, 1200);
    await localizeJapaneseTrackTitles(displayTracks, storefront);
    const displayTrack = displayTracks[0];
    if (displayTrack?.name) {
      song = {
        ...song,
        attributes: {
          ...song.attributes,
          name: displayTrack.name,
          albumName: displayTrack.album?.name || song.attributes?.albumName,
        },
      };
    }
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
