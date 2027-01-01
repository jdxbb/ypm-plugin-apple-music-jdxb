import { drainResponse } from "./net-guard.mjs";

import { diagEvent, sanitizeApiRoute } from "./diag.mjs";

export const webOrigin = "https://music.apple.com";
const apiOrigin = "https://amp-api.music.apple.com";
export const userAgent =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const developerTokenKey = "appleMusicDeveloperToken";
const playbackEndpoints = new Map([
  ["playback", "https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback"],
  ["license", "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense"],
]);

let developerTokenValue = "";
let developerTokenRefresh;
let developerTokenRefreshFailAt = 0;
const developerTokenRefreshCooldownMs = 60_000;
const catalogProbeTimeoutMs = 4_000;

export function error(code, text) {
  return Object.assign(new Error(host.t(text)), { code });
}

export function resetDeveloperTokenCache() {
  developerTokenValue = "";
  developerTokenRefreshFailAt = 0;
}

function jwtExpiry(token) {
  try {
    const part = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(part + "=".repeat((4 - (part.length % 4)) % 4)));
    return Number.isFinite(claims.exp) ? claims.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function validDeveloperToken(token) {
  return (
    typeof token === "string" &&
    token.length <= 4096 &&
    /^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) &&
    jwtExpiry(token) > Date.now() + 5 * 60_000
  );
}

function cachedDeveloperToken() {
  if (validDeveloperToken(developerTokenValue)) return developerTokenValue;

  const saved = host.storage.get(developerTokenKey);
  if (validDeveloperToken(saved)) {
    developerTokenValue = saved;
    return saved;
  }

  // Keep an existing 0.2 session usable while it still has a valid credential.
  const settingDevToken = typeof host.setting === "function" ? host.setting("developerToken") : "";
  const legacy = host.storage.get("appleMusicAccount")?.developerToken ?? String(settingDevToken ?? "").trim();
  if (validDeveloperToken(legacy)) {
    developerTokenValue = legacy;
    host.storage.set(developerTokenKey, legacy);
    return legacy;
  }
  return "";
}

async function fetchText(url, signal) {
  const response = await fetch(url, {
    headers: { "User-Agent": userAgent },
    redirect: "follow",
    signal,
  });
  if (!response.ok) {
    throw new Error(`${host.t("Apple Music web player request failed.")} (HTTP ${response.status})`);
  }
  return response.text();
}

async function refreshDeveloperToken(rejected = "", outerSignal = null) {
  if (developerTokenRefresh) return developerTokenRefresh;
  if (
    rejected &&
    developerTokenRefreshFailAt > 0 &&
    Date.now() - developerTokenRefreshFailAt < developerTokenRefreshCooldownMs
  ) {
    throw error("failed", "Could not read the Apple Music web player token.");
  }
  developerTokenRefresh = (async () => {
    const cached = cachedDeveloperToken();
    if (cached && cached !== rejected) return cached;

    const signal = outerSignal ?? AbortSignal.timeout(15_000);
    const page = await fetchText(`${webOrigin}/us/browse`, signal);
    const find = (text) => (text.match(/eyJ[\w-]{10,}\.[\w-]+\.[\w-]+/g) ?? [])
      .find((candidate) => candidate !== rejected && validDeveloperToken(candidate));
    let token = find(page);
    const scripts = [
      ...new Set(page.match(/\/assets\/index[~-][^"'\s]+\.js/g) ?? []),
    ].slice(0, 12);
    for (const path of scripts) {
      if (token) break;
      const script = await fetchText(webOrigin + path, signal).catch((err) => {
        if (signal?.aborted) throw err;
        return "";
      });
      token = find(script);
    }
    if (!token) {
      if (rejected) developerTokenRefreshFailAt = Date.now();
      diagEvent("api", "dev_token_fail", { refreshed: rejected ? "yes" : "no" });
      throw error("failed", "Could not read the Apple Music web player token.");
    }
    developerTokenRefreshFailAt = 0;
    if (signal?.aborted) throw signal.reason ?? error("failed", "Could not read the Apple Music web player token.");
    developerTokenValue = token;
    host.storage.set(developerTokenKey, token);
    diagEvent("api", "dev_token_ok", { refreshed: rejected ? "yes" : "no" });
    return token;
  })();
  try {
    return await developerTokenRefresh;
  } catch (err) {
    if (rejected) developerTokenRefreshFailAt = Date.now();
    throw err;
  } finally {
    developerTokenRefresh = undefined;
  }
}

async function developerToken(fresh = false, rejected = "", signal = null) {
  if (!fresh) {
    const cached = cachedDeveloperToken();
    if (cached && cached !== rejected) return cached;
  }
  return refreshDeveloperToken(rejected, signal);
}

/** 供 sidecar(登录页「账号连接」检查)使用的开发者令牌;无缓存时现取。 */
export async function currentDeveloperToken() {
  return developerToken();
}

export function checkedApiPath(path) {
  const url = new URL(path, apiOrigin);
  if (
    url.origin !== apiOrigin ||
    url.username ||
    url.password ||
    !/^\/v1\/(?:me(?:\/|$)|catalog(?:\/|$)|editorial(?:\/|$)|storefronts$)/.test(url.pathname)
  ) {
    throw error("failed", "Apple Music returned an invalid API link.");
  }
  return url;
}

async function inspectAuthRejection(response) {
  const contentType = typeof response.headers?.get === "function"
    ? String(response.headers.get("content-type") ?? "").toLowerCase()
    : "";
  const explicitNonJson = Boolean(contentType) && !contentType.includes("json");
  if (explicitNonJson) {
    drainResponse(response);
    return { appleJson: false, nonAppleBody: true, appleErrorCode: "" };
  }
  try {
    // Note: YesPlayMusic 3.2.0 prelude.js throws TypeError on response.clone().
    // Since appleRequest always throws after inspectAuthRejection, consuming the body directly is safe
    // and also frees the host's 32-entry pending body cache.
    let source = response;
    if (typeof response.clone === "function") {
      try {
        source = response.clone();
      } catch {
        source = response;
      }
    }
    if (typeof source.json !== "function") {
      drainResponse(response);
      return { appleJson: false, nonAppleBody: false, appleErrorCode: "" };
    }
    const payload = await source.json();
    if (source !== response) drainResponse(response);
    if (payload && typeof payload === "object") {
      const code = payload?.errors?.[0]?.code;
      return {
        appleJson: true,
        nonAppleBody: false,
        appleErrorCode: code === undefined || code === null ? "" : String(code),
      };
    }
  } catch {
    drainResponse(response);
    // Empty 401 or unreadable payload.
  }
  return { appleJson: false, nonAppleBody: false, appleErrorCode: "" };
}

async function appleRequest(url, token, userToken, options = {}) {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const headers = {
    Authorization: `Bearer ${token}`,
    Origin: webOrigin,
    Referer: `${webOrigin}/`,
    "User-Agent": userAgent,
    Accept: "application/json",
  };
  if (userToken) headers[options.userHeader ?? "media-user-token"] = userToken;
  const body = typeof options.body === "function" ? options.body(token) : options.body;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal: options.signal ?? AbortSignal.timeout(15_000),
  });
  if (response.status === 401 || response.status === 403) {
    const meta = await inspectAuthRejection(response);
    diagEvent("api", "http_auth_error", {
      method,
      route: sanitizeApiRoute(url),
      status: response.status,
      appleCode: meta.appleErrorCode || "",
      nonAppleBody: meta.nonAppleBody ? "yes" : "no",
    });
    if (response.status === 403 && meta.nonAppleBody) {
      const message = `${host.t("Apple Music request failed.")} (HTTP 403)`;
      throw Object.assign(new Error(message), { status: 403, ...meta });
    }
    throw Object.assign(error("signIn", "Apple Music authorization was rejected. Sign in again."), {
      status: response.status,
      ...meta,
    });
  }
  if (response.status === 404) {
    drainResponse(response);
    throw error("unavailable", "This Apple Music item is unavailable.");
  }
  if (!response.ok) {
    drainResponse(response);
    diagEvent("api", "http_error", { method, route: sanitizeApiRoute(url), status: response.status });
    const message = `${host.t("Apple Music request failed.")} (HTTP ${response.status})`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (options.ignoreBody || response.status === 204 || response.status === 202) {
    drainResponse(response);
    return null;
  }
  return response.json();
}

export async function probeCatalogHealth({ storefront = "us", token = "", signal } = {}) {
  const sf = /^[a-z]{2}$/i.test(storefront) ? storefront.toLowerCase() : "us";
  let activeToken = token;
  try {
    if (!activeToken) activeToken = await developerToken(false, "", signal);
    await appleRequest(
      checkedApiPath(`/v1/catalog/${sf}/charts?types=songs&limit=1`).href,
      activeToken,
      "",
      { signal: signal ?? AbortSignal.timeout(catalogProbeTimeoutMs) },
    );
    return { ok: true, status: 200, token: activeToken };
  } catch (err) {
    return {
      ok: false,
      status: err?.status ?? 0,
      nonAppleBody: Boolean(err?.nonAppleBody),
      token: activeToken,
      error: err,
    };
  }
}

export async function requestApple(
  url,
  { userToken = "", check, skipCatalogProbe = false, probeStorefront = "us", ...options } = {},
) {
  const token = await developerToken(false, "", options.signal);
  const checkRequest = () => {
    check?.();
    if (options.signal?.aborted) throw options.signal.reason ?? error("failed", "Apple Music request failed.");
  };
  // Let fetch receive an already-aborted signal. The host uses this to release
  // its request slot immediately, while the post-request check still prevents
  // an aborted operation from publishing a result.
  check?.();
  try {
    const result = await appleRequest(url, token, userToken, options);
    checkRequest();
    return result;
  } catch (err) {
    checkRequest();
    const isAuthStatus = (err?.status === 401 || err?.status === 403) && !err?.nonAppleBody;
    if (!isAuthStatus) throw err;
    if (!userToken) {
      if (err.status !== 401 && err.status !== 403) throw err;
      const refreshed = await developerToken(true, token, options.signal);
      checkRequest();
      const result = await appleRequest(url, refreshed, "", options);
      checkRequest();
      return result;
    }
    if (skipCatalogProbe) throw err;
    const probe = await probeCatalogHealth({ storefront: probeStorefront, token });
    checkRequest();
    if (probe.ok) {
      err.developerTokenValid = true;
      throw err;
    }
    if ((probe.status === 401 || probe.status === 403) && !probe.nonAppleBody) {
      const refreshed = await developerToken(true, token, options.signal);
      checkRequest();
      const result = await appleRequest(url, refreshed, userToken, options);
      checkRequest();
      return result;
    }
    err.developerTokenValid = false;
    throw err;
  }
}

export function publicCatalog(path, { signal } = {}) {
  return requestApple(checkedApiPath(path).href, { signal });
}

export function requestPlayback(endpoint, options) {
  const url = playbackEndpoints.get(endpoint);
  if (!url) throw error("failed", "Apple Music returned an invalid API link.");
  return requestApple(url, { ...options, userHeader: "X-Apple-Music-User-Token" });
}

export function sendListeningEvent(event, { userToken, check }) {
  return requestApple("https://universal-activity-service.itunes.apple.com/play", {
    method: "POST",
    userToken,
    check,
    ignoreBody: true,
    body: (token) => ({
      client_id: "JSCLIENT",
      event_type: "JSPLAY",
      data: [{ ...event, "developer-token": token, "user-token": userToken, "user-agent": userAgent }],
    }),
  });
}
