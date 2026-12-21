import { error, playbackClient, onSessionReset } from "./account.mjs";
import { equivalentSongs } from "./catalog.mjs";
import { resolveAAC, uploadLink } from "./mygo-playback.mjs";

import { isCatalogSong, isLibrarySong } from "./models.mjs";

import { probeUpload } from "./alac.mjs";
import { beginStream, drainResponse } from "./net-guard.mjs";

function policy() {
  const mode = host.setting("audioPolicy");
  return mode === "strict" || mode === "prefer" ? mode : "original";
}

const cacheKey = "appleMusicPlaybackCache";
const playbackCacheFile = "playback-cache-v1.json";
const cacheLimit = 3000;
let playback;
let local;

function hasHostFiles() {
  return (
    typeof host?.files?.readText === "function" &&
    typeof host?.files?.write === "function"
  );
}

function clearPersistedPlaybackCache() {
  if (typeof host?.files?.remove === "function") {
    try {
      host.files.remove(playbackCacheFile);
    } catch {
      // Ignore missing playback cache file.
    }
  }
  try {
    host.storage?.remove?.(cacheKey);
  } catch {
    // Ignore storage removal errors.
  }
}

function loadPersistedPlaybackCache(accountId, storefront) {
  const validFor = (data) =>
    data?.accountId === accountId &&
    data.storefront === storefront &&
    Array.isArray(data.songs)
      ? data.songs
      : null;

  if (hasHostFiles()) {
    try {
      const raw = host.files.readText(playbackCacheFile);
      if (raw) {
        const entries = validFor(JSON.parse(raw));
        if (entries) {
          try {
            if (host.storage?.get?.(cacheKey) !== undefined) {
              host.storage.remove?.(cacheKey);
            }
          } catch {
            // Keep working even if legacy cleanup fails.
          }
          return entries;
        }
      }
    } catch {
      // Ignore damaged playback cache file and start fresh.
    }
    try {
      const legacy = host.storage?.get?.(cacheKey);
      if (legacy !== undefined) {
        const entries = validFor(legacy);
        if (entries) {
          try {
            host.files.write(
              playbackCacheFile,
              JSON.stringify({ accountId, storefront, songs: entries }),
            );
          } catch {
            // Best-effort migration to host.files.
          }
        }
        host.storage.remove?.(cacheKey);
        return entries ?? [];
      }
    } catch {
      // Ignore legacy read/migration failures.
    }
    return [];
  }

  const persisted = host.storage?.get?.(cacheKey);
  return validFor(persisted) ?? [];
}

function persistPlaybackCache(state) {
  const payload = {
    accountId: state.account.id,
    storefront: state.account.storefront,
    songs: [...state.songs],
  };
  if (hasHostFiles()) {
    host.files.write(playbackCacheFile, JSON.stringify(payload));
    if (host.storage?.get?.(cacheKey) !== undefined) {
      host.storage.remove?.(cacheKey);
    }
    return;
  }
  host.storage.set(cacheKey, payload);
}

export function resetPlayback() {
  stopLocal();
  const previous = playback;
  playback = undefined;
  if (previous?.persistTimer !== undefined) clearTimeout(previous.persistTimer);
  previous?.helper?.process?.kill();
  clearPersistedPlaybackCache();
}

onSessionReset(resetPlayback);

function helperProgram() {
  const x64 =
    host.arch === "amd64" || host.arch === "x64" || host.arch === "x86_64";
  if (host.platform === "windows" && x64) return "bin/amhelper.exe";
  if (host.platform === "darwin" && host.arch === "arm64")
    return "bin/amhelper";
  if (host.platform === "darwin" && x64) return "bin/amhelper-macos-x64";
  if (host.platform === "linux" && x64) return "bin/amhelper-linux-x64";
  throw error(
    "unsupported",
    "Apple Music playback supports Windows x64, macOS Apple Silicon and Intel, and Linux x64 in this plugin.",
  );
}

function checkAccount(state) {
  if (state.directory) {
    if (local !== state || state.directory !== host.setting("alacDirectory").trim())
      throw error("failed", "Quality changed. Please retry.");
    return;
  }
  if (playback !== state)
    throw error("signIn", "The Apple Music account changed.");
  state.account.check();
}

async function startHelper(state, attempt, command) {
  let timer;
  try {
    let child;
    try {
      child = host.spawn(command, []);
    } catch (cause) {
      // The host reports non-executable files the same way as missing files.
      if (
        command.endsWith(".exe") ||
        !host.dir?.startsWith("/") ||
        cause?.message !== `spawn: ${command} was not found`
      ) {
        throw cause;
      }
      const repair = host.spawn("/bin/chmod", [
        "u+x",
        `${host.dir}/${command}`,
      ]);
      attempt.process = repair;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 3000);
      });
      const exitCode = await Promise.race([repair.wait(), timeout]);
      clearTimeout(timer);
      checkAccount(state);
      if (exitCode !== 0)
        throw new Error("Could not restore playback helper permission");
      attempt.process = undefined;
      child = host.spawn(command, []);
    }
    attempt.process = child;
    const onExit = () => {
      if (state.helper === attempt) state.helper = undefined;
      return null;
    };
    const stopped = child.wait().then(onExit, onExit);
    const config = state.directory ? {directory:state.directory}
      : {uploads:`${host.dataDir}/uploads-${host.crypto.md5(state.account.id)}`};
    child.write(JSON.stringify(config) + "\n");
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), 5000);
    });
    const line = await Promise.race([child.readLine(), stopped, timeout]);
    checkAccount(state);
    const hello = line ? JSON.parse(line) : null;
    if (
      state.helper !== attempt ||
      !Number.isInteger(hello?.port) ||
      hello.port < 1 ||
      hello.port > 65535 ||
      typeof hello.secret !== "string" ||
      !/^[0-9a-f]{32}$/.test(hello.secret)
    ) {
      throw new Error("Invalid playback helper handshake");
    }
    return `http://127.0.0.1:${hello.port}/${hello.secret}`;
  } catch (cause) {
    if (state.helper === attempt) {
      state.helper = undefined;
      attempt.process?.kill();
    }
    checkAccount(state);
    if (/allow/i.test(cause?.message ?? "")) {
      throw error(
        "setup",
        "Allow Apple Music to start programs in its settings, to play songs",
      );
    }
    throw error(
      "setup",
      "The Apple Music playback helper could not start. Check the plugin's permission to run programs and the helper's executable permission on macOS or Linux.",
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function helperAttempt(state, command) {
  checkAccount(state);
  if (!state.helper) {
    const helper = {};
    state.helper = helper;
    helper.ready = startHelper(state, helper, command);
    return helper;
  }
  return state.helper;
}

async function register(state, command, path, payload, timeout) {
  for (let attempt = 0; ; attempt++) {
    const helper = helperAttempt(state, command);
    const base = await helper.ready;
    checkAccount(state);
    try {
      const response = await fetch(`${base}/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeout ?? (path.startsWith("upload/") ? 35000 : 15000)),
      });
      const body = (await response.json().catch(() => null)) ?? {};
      checkAccount(state);
      if (state.helper !== helper) throw new Error("Playback helper exited");
      if (!response.ok) {
        throw Object.assign(
          error(
            "failed",
            "The Apple Music playback helper could not prepare this song.",
          ),
          {
            stale: body?.code === "media",
          },
        );
      }
      return { url: `${base}/${path}.m4a`, body };
    } catch (cause) {
      checkAccount(state);
      if (state.helper !== helper && attempt === 0) continue;
      if (cause?.stale === true) throw cause;
      throw error(
        "failed",
        "The Apple Music playback helper could not prepare this song.",
      );
    }
  }
}

function remember(state, id, song) {
  const { songs } = state;
  songs.delete(id);
  songs.set(id, song);
  if (songs.size > cacheLimit) songs.delete(songs.keys().next().value);
  schedulePersistence(state);
}

function schedulePersistence(state) {
  if (state.persistTimer !== undefined) return;
  state.persistTimer = setTimeout(() => {
    state.persistTimer = undefined;
    if (playback !== state) return;
    try {
      state.account.check();
      persistPlaybackCache(state);
    } catch {
      // Keep the in-memory cache if the host cannot persist it.
    }
  }, 1000);
}

function streamGain(loudness) {
  const lkfs = loudness?.lkfs;
  if (!Number.isFinite(lkfs) || lkfs === 0) return {};
  // YesPlayMusic uses the fallback gain directly. Target Apple Sound Check's -16 LKFS.
  const gain = Math.round((-16 - lkfs) * 100) / 100;
  if (!gain) return {};
  const peak = loudness?.peak;
  return gain > 0 && Number.isFinite(peak) && peak > 0
    ? { gain, peak }
    : { gain };
}

async function resolveCatalogSong(state, id) {
  const { request, storefront } = state.account;
  const check = () => checkAccount(state);
  try {
    return await resolveAAC(id, request, check);
  } catch (cause) {
    if (!cause?.tryEquivalent) throw cause;
    check();
    const replacement = (await equivalentSongs(storefront, [id])).get(id);
    check();
    if (!replacement || replacement.id === id) throw cause;
    return resolveAAC(replacement.id, request, check);
  }
}

// Keep the upstream selection for normal playback. Additional clear M4A
// candidates are considered only for the same personal upload.
async function playUpload(state, command, id, mode) {
  const deadline = Date.now() + 54000;
  const alternatives = new Set();
  const [first] = await Promise.all([
    uploadLink(id, async (...args) => {
      const response = await state.account.request(...args);
      if (mode !== "original" && response?.songList?.length === 1) {
        for (const asset of response.songList[0].assets ?? []) {
          if (asset.metadata?.fileExtension === "m4a" &&
              /^https:\/\/[a-z0-9.-]+\.blobstore\.apple\.com\//i.test(asset.URL)) {
            alternatives.add(asset.URL);
          }
        }
      }
      return response;
    }),
    helperAttempt(state, command).ready,
  ]);
  alternatives.delete(first);
  let fallback;
  let firstFailure;
  for (const link of [first, ...alternatives].slice(0, 3)) {
    const remaining = deadline - Date.now();
    if (remaining < 1000) break;
    checkAccount(state);
    if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
    // Helper caches uploads by ID, so never reuse the original key for another asset.
    const key = link === first ? id : "i.alt_" + host.crypto.md5(id + "/" + link);
    let registered;
    try {
      registered = await register(state, command, `upload/${key}`, {url:link}, Math.min(remaining, 35000));
    } catch (cause) {
      if (cause.code !== "failed") throw cause;
      firstFailure ??= cause;
      continue;
    }
    const {url, body:{size}} = registered;
    const candidate = {url, type:"m4a"};
    if (Number.isSafeInteger(size) && size > 0) candidate.size = size;
    fallback ??= candidate;
    if (mode === "original") return candidate;
    let alac;
    try {
      alac = await probeUpload(url, size, Math.max(1, deadline - Date.now()));
    } catch {
      // A failed metadata read must not break normal M4A playback.
    }
    checkAccount(state);
    if (alac) return {...candidate, quality:"lossless"};
  }
  if (!fallback && firstFailure) throw firstFailure;
  if (mode === "strict" || !fallback) {
    throw error("unavailable", "This upload could not be verified as ALAC.");
  }
  return fallback;
}

async function play(state, command, id, mode) {
  if (isLibrarySong(id)) return playUpload(state, command, id, mode);
  const result = { type: "m4a", quality: "high", bitRate: 256000 };
  const path = `aac/${id}`;
  let song = state.songs.get(id);
  if (song) {
    try {
      const { url, body } = await register(state, command, path, song);
      return { ...result, url, ...streamGain(body.loudness) };
    } catch (cause) {
      if (!cause?.stale) throw cause;
      state.songs.delete(id);
      schedulePersistence(state);
    }
  }
  [song] = await Promise.all([
    resolveCatalogSong(state, id),
    helperAttempt(state, command).ready,
  ]);
  const { url, body } = await register(state, command, path, song);
  checkAccount(state);
  remember(state, id, song);
  return { ...result, url, ...streamGain(body.loudness) };
}

function stopLocal() {
  const old = local;
  local = undefined;
  old?.helper?.process?.kill();
}

async function localStream(state, id) {
  const program = helperProgram().replace("amhelper", "amlocal");
  for (let attempt = 0; ; attempt++) {
    const helper = helperAttempt(state, program);
    const base = await helper.ready;
    checkAccount(state);
    const path = `${base}/${id}.m4a`;
    let response;
    try {
      response = await fetch(path, {method:"HEAD", signal:AbortSignal.timeout(3000)});
      checkAccount(state);
      if (state.helper !== helper) throw new Error("Local helper exited");
    } catch (cause) {
      checkAccount(state);
      if (state.helper !== helper && attempt === 0) continue;
      throw cause;
    }
    if (response.status === 404 || !response.ok) {
      drainResponse(response);
      return null;
    }
    drainResponse(response);
    const version = response.headers.get("X-File-Version");
    if (!/^[a-f0-9]+--?[a-f0-9]+$/.test(version ?? "")) return null;
    const url = path + "?v=" + version;
    const size = Number(response.headers.get("Content-Length"));
    let alac;
    try {
      alac = await probeUpload(url, size);
    } catch {
      checkAccount(state);
      if (state.helper !== helper && attempt === 0) continue;
      return null;
    }
    checkAccount(state);
    return alac ? {url, size, type:"m4a", quality:"lossless"} : null;
  }
}

async function matchLocal(directory, id, mode) {
  const state = local ??= {directory, pending:new Map()};
  if (!state.pending.has(id)) {
    const job = localStream(state, id);
    state.pending.set(id, job);
    const clear = () => state.pending.delete(id);
    void job.then(clear, clear);
  }
  try {
    return await state.pending.get(id);
  } catch {
    if (mode === "strict") throw error("setup", "Check your local ALAC folder and program permission.");
    return null;
  } finally {
    checkAccount(state);
    if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
  }
}

export async function stream({ id }) {
  if (!isCatalogSong(id) && !isLibrarySong(id)) {
    throw error("unavailable", "Apple Music won't play this song");
  }
  const releaseStream = beginStream();
  try {
    const mode = policy();
    const directory = mode === "original" ? "" : host.setting("alacDirectory").trim();
    if (local && local.directory !== directory) stopLocal();
    if (directory && isCatalogSong(id)) {
      const found = await matchLocal(directory, id, mode);
      if (found) return found;
    }
    if (mode === "strict" && isCatalogSong(id)) {
      throw error("unavailable", "No verified ALAC stream for this catalog song.");
    }
    const account = playbackClient();
    const command = helperProgram();
    if (playback && (playback.account.id !== account.id ||
        playback.account.storefront !== account.storefront)) resetPlayback();
    if (!playback) {
      const entries = loadPersistedPlaybackCache(account.id, account.storefront);
      playback = { account, songs: new Map(entries), pending: new Map() };
    }
    const state = playback;
    const key = mode + "/" + id;
    let job = state.pending.get(key);
    if (!job) {
      job = play(state, command, id, mode);
      state.pending.set(key, job);
      const done = () => state.pending.delete(key);
      void job.then(done, done);
    }
    try {
      const result = await job;
      if (mode !== policy()) throw error("failed", "Quality changed. Please retry.");
      return result;
    } finally {
      checkAccount(state);
    }
  } finally {
    releaseStream();
  }
}
