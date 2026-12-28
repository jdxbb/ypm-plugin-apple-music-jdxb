// Unified privacy-safe diagnostic log persisted at <PluginDataDir>/files/feedback-log.txt.
// Strictly excludes tokens, cookies, API keys, emails, account IDs, user profile info,
// local filesystem paths, signed URLs, search queries, playlist/track titles, and lyrics text.

import { BUNDLE_VARIANT, isLosslessPlatformBundled } from "./lossless-bundle.mjs";

export const FEEDBACK_LOG_FILE = "feedback-log.txt";
export const DIAG_VERSION = "0.2.5";

const MAX_EVENTS = 500;
const MAX_SIDECAR_LINES = 200;
const MAX_ENGINE_LINES = 100;
const MAX_FILE_CHARS = 240_000;
const FLUSH_DEBOUNCE_MS = 800;

let loadedHost = null;
let eventLines = [];
let sidecarLines = [];
let engineLines = [];
let flushTimer;
let runtimeState = {};

function hasHostFiles() {
  return (
    typeof host === "object" &&
    host !== null &&
    typeof host.files?.write === "function"
  );
}

function readSettingSafe(key) {
  try {
    return typeof host?.setting === "function" ? String(host.setting(key) ?? "") : "";
  } catch {
    return "";
  }
}

function readStorageSafe(key) {
  try {
    return typeof host?.storage?.get === "function" ? host.storage.get(key) : undefined;
  } catch {
    return undefined;
  }
}

export function scrubDiagText(raw, maxLen = 220) {
  let s = String(raw ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, " ");
  s = s.replace(/https?:\/\/\S+/gi, "<url>");
  s = s.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<jwt>");
  s = s.replace(/[A-Za-z0-9._%+\-*]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
  s = s.replace(/\/(?:Users|var\/home|home|root|run\/user)\/[^\s"'<>]+/g, "<path>");
  s = s.replace(/[A-Za-z]:\\Users\\[^\s"'<>]+/g, "<path>");
  s = s.replace(/\b(?:bearer|token|secret|password|cookie|authorization|api[_-]?key|media-user-token)\s*[:=]\s*[^\s,;"]+/gi, "<redacted>");
  s = s.replace(/\s+/g, " ").trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

export function sanitizeApiRoute(urlStr) {
  try {
    const u = new URL(String(urlStr));
    const hostName = u.hostname;
    const cleanPath = u.pathname
      .replace(/\/[lipa]\.[\w.-]+/g, "/{libId}")
      .replace(/\/ra\.[\w.-]+/g, "/{stationId}")
      .replace(/\/pl\.[\w.-]+/g, "/{plId}")
      .replace(/\/\d{4,}/g, "/{id}");
    const eq = u.searchParams.has("filter[equivalents]") ? "?eq=1" : "";
    return `${hostName}${cleanPath}${eq}`.slice(0, 120);
  } catch {
    return "invalid-url";
  }
}

function ensureLoaded() {
  const currentHost = typeof host === "object" ? host : null;
  if (loadedHost === currentHost) return;
  loadedHost = currentHost;
  eventLines = [];
  sidecarLines = [];
  engineLines = [];
  runtimeState = {};
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (!hasHostFiles() || typeof host.files.readText !== "function") return;
  try {
    const existing = host.files.readText(FEEDBACK_LOG_FILE);
    if (typeof existing !== "string" || !existing) return;
    let section = "";
    for (const rawLine of existing.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line === "[events]" || line === "[sidecar]" || line === "[engine]") {
        section = line;
        continue;
      }
      if (line.startsWith("===") || line.startsWith("(none)")) continue;
      if (section === "[events]") eventLines.push(scrubDiagText(line, 260));
      else if (section === "[sidecar]") sidecarLines.push(scrubDiagText(line, 260));
      else if (section === "[engine]") engineLines.push(scrubDiagText(line, 260));
    }
    trimBuffers();
  } catch {
    // Ignore unreadable or corrupted feedback log and start fresh.
  }
}

function trimBuffers() {
  if (eventLines.length > MAX_EVENTS) {
    eventLines = eventLines.slice(-MAX_EVENTS);
  }
  if (sidecarLines.length > MAX_SIDECAR_LINES) {
    sidecarLines = sidecarLines.slice(-MAX_SIDECAR_LINES);
  }
  if (engineLines.length > MAX_ENGINE_LINES) {
    engineLines = engineLines.slice(-MAX_ENGINE_LINES);
  }
}

function resolvePolicySnapshot(raw) {
  if (raw === "aac" || raw === "lossless" || raw === "hires") return raw;
  if (raw === "prefer") return "lossless";
  if (raw === "strict") return "hires";
  if (raw === "original") return "aac";
  return "hires";
}

function buildHeaderSnapshot() {
  const platform = typeof host?.platform === "string" ? host.platform : "unknown";
  const arch = typeof host?.arch === "string" ? host.arch : "unknown";
  let lang = "unknown";
  try {
    if (typeof host?.language === "function") lang = String(host.language() || "unknown");
  } catch {}
  const rawPolicy = readSettingSafe("audioPolicy");
  const resolvedPolicy = resolvePolicySnapshot(rawPolicy);
  const sfSetting = readSettingSafe("storefront") || "auto";
  const session = readStorageSafe("appleMusicAccount");
  const signedIn = Boolean(session?.userToken);
  const accountSf = typeof session?.storefront === "string" && /^[a-z]{2}$/i.test(session.storefront)
    ? session.storefront.toLowerCase()
    : "none";
  const sessionSource = signedIn && ["amdl", "web", "manual"].includes(session?.source)
    ? session.source
    : signedIn ? "unknown" : "none";
  const hasLocalDir = readSettingSafe("alacDirectory").trim() ? "yes" : "no";
  const hasManualToken = readSettingSafe("mediaUserToken").trim() ? "yes" : "no";
  const listeningHistory = readSettingSafe("listeningHistory") || "default";
  const lyricsMode = readSettingSafe("lyricsMode") || "smart";
  const lyricsTransLang = readSettingSafe("lyricsTranslationLang") || "auto";
  const lyricsAutoTranslate = readSettingSafe("lyricsAutoTranslate") || "auto";
  const lyricsAiModel = readSettingSafe("lyricsAiModel") || "off";
  const disableAiPrefetch = readSettingSafe("disableAiLyricsPrefetch") || "true";
  const jpTitle = readSettingSafe("japaneseOriginalTitle") || "off";
  const aiKeys = [
    readSettingSafe("deepseekApiKey").trim() ? "deepseek" : "",
    readSettingSafe("openaiApiKey").trim() ? "openai" : "",
    readSettingSafe("siliconflowApiKey").trim() ? "siliconflow" : "",
  ].filter(Boolean).join(",") || "none";

  const losslessCapable = isLosslessPlatformBundled(platform, arch);

  const lines = [
    "=== Apple Music Plugin Feedback Log (Privacy-Safe / No Account Secrets) ===",
    `Generated: ${new Date().toISOString()}`,
    `Plugin: jdxb.apple-music v${DIAG_VERSION} (bundle=${scrubDiagText(BUNDLE_VARIANT, 24)})`,
    `Platform: ${scrubDiagText(platform, 24)}/${scrubDiagText(arch, 24)} | UI Language: ${scrubDiagText(lang, 24)} | OnlineLosslessSupported: ${losslessCapable ? "yes" : "no"}`,
    `Account: signedIn=${signedIn ? "yes" : "no"} source=${sessionSource} storefront=${accountSf} storefrontSetting=${scrubDiagText(sfSetting, 16)} manualToken=${hasManualToken}`,
    `Playback: audioPolicy=${resolvedPolicy} (raw=${scrubDiagText(rawPolicy || "default", 16)}) localAlacDir=${hasLocalDir} listeningHistory=${scrubDiagText(listeningHistory, 16)}`,
    `Lyrics: mode=${scrubDiagText(lyricsMode, 16)} transLang=${scrubDiagText(lyricsTransLang, 16)} autoTranslate=${scrubDiagText(lyricsAutoTranslate, 16)} aiModel=${scrubDiagText(lyricsAiModel, 24)} disableAiPrefetch=${scrubDiagText(disableAiPrefetch, 16)} aiKeys=${aiKeys} jpTitle=${scrubDiagText(jpTitle, 16)}`,
  ];

  const rtParts = Object.entries(runtimeState)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}=${scrubDiagText(v, 80)}`);
  if (rtParts.length) {
    lines.push(`Runtime: ${rtParts.join(" | ")}`);
  }
  return lines;
}

export function formatFeedbackLog() {
  ensureLoaded();
  trimBuffers();
  const render = (events, sidecar, engine) => [
    ...buildHeaderSnapshot(),
    "",
    "[events]",
    ...(events.length ? events : ["(none)"]),
    "",
    "[sidecar]",
    ...(sidecar.length ? sidecar : ["(none)"]),
    "",
    "[engine]",
    ...(engine.length ? engine : ["(none)"]),
    "",
  ].join("\n");

  let ev = eventLines;
  let sc = sidecarLines;
  let en = engineLines;
  let text = render(ev, sc, en);
  while (text.length > MAX_FILE_CHARS && (ev.length > 50 || sc.length > 30 || en.length > 20)) {
    if (ev.length > 50) ev = ev.slice(Math.ceil(ev.length / 4));
    if (sc.length > 30) sc = sc.slice(Math.ceil(sc.length / 4));
    if (en.length > 20) en = en.slice(Math.ceil(en.length / 4));
    text = render(ev, sc, en);
  }
  return text;
}

export function flushDiag() {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  if (!hasHostFiles()) return false;
  try {
    host.files.write(FEEDBACK_LOG_FILE, formatFeedbackLog());
    return true;
  } catch {
    return false;
  }
}

function scheduleFlush() {
  if (!hasHostFiles() || flushTimer !== undefined) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    flushDiag();
  }, FLUSH_DEBOUNCE_MS);
  if (flushTimer && typeof flushTimer.unref === "function") {
    flushTimer.unref();
  }
}

export function diagState(patch = {}) {
  ensureLoaded();
  for (const [k, v] of Object.entries(patch)) {
    if (!/^[a-zA-Z0-9_.-]{1,32}$/.test(k)) continue;
    if (v === undefined || v === null || v === "") delete runtimeState[k];
    else runtimeState[k] = scrubDiagText(v, 80);
  }
}

export function diagEvent(scope, event, fields = {}, { flush = false } = {}) {
  ensureLoaded();
  const safeScope = scrubDiagText(scope, 24).replace(/\s+/g, "_");
  const safeEvent = scrubDiagText(event, 40).replace(/\s+/g, "_");
  const parts = [`${new Date().toISOString()} ${safeScope}.${safeEvent}`];
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined || v === null || v === "") continue;
    if (!/^[a-zA-Z0-9_.-]{1,32}$/.test(k)) continue;
    const cleaned = scrubDiagText(v, 140);
    if (!cleaned) continue;
    parts.push(`${k}=${cleaned.includes(" ") ? JSON.stringify(cleaned) : cleaned}`);
  }
  eventLines.push(parts.join(" ").slice(0, 260));
  trimBuffers();
  if (flush) flushDiag();
  else scheduleFlush();
}

export async function syncSidecarDiag(base, { timeoutMs = 1500, force = false } = {}) {
  ensureLoaded();
  if (!force && !hasHostFiles()) return false;
  if (!base || typeof fetch !== "function") {
    flushDiag();
    return false;
  }
  try {
    const res = await fetch(`${base}/apple-music/diag`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      flushDiag();
      return false;
    }
    const body = await res.json().catch(() => null);
    if (!body || body.code !== 200) {
      flushDiag();
      return false;
    }
    if (body.amdlState) diagState({ amdlState: body.amdlState });
    if (body.loginProbe) diagState({ loginProbe: body.loginProbe });
    if (body.startupReason) diagState({ startupReason: body.startupReason });
    if (body.detectedStorefront) diagState({ engineStorefront: body.detectedStorefront });
    if (Array.isArray(body.regions) && body.regions.length) {
      diagState({ engineRegions: body.regions.join(",") });
    }
    if (Array.isArray(body.sidecar)) {
      sidecarLines = body.sidecar.map((l) => scrubDiagText(l, 260)).filter(Boolean);
    }
    if (Array.isArray(body.amdl)) {
      engineLines = body.amdl.map((l) => scrubDiagText(l, 260)).filter(Boolean);
    }
    trimBuffers();
    flushDiag();
    return true;
  } catch {
    flushDiag();
    return false;
  }
}

export function resetDiagForTest() {
  if (flushTimer !== undefined) {
    clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  loadedHost = null;
  eventLines = [];
  sidecarLines = [];
  engineLines = [];
  runtimeState = {};
}
