import { BUNDLE_VARIANT, notifyPlatformOnce } from "./lossless-bundle.mjs";

// 匿名使用统计:真实使用插件时按北京时间自然日(00:00 UTC+8)每天最多成功上报一次心跳
// (仅匿名安装 ID、插件版本、平台与安装仓库);同日升级到新版本或切换仓库时允许补报一次。
// 仅 2xx 成功响应后落盘当日标记，网络异常按 10 分钟内存退避避免锁死全天；
// 失败静默、不阻塞任何功能，不发送账号、令牌、Cookie、歌曲、歌词或设置。
export const STATS_URL = "https://xfverse.fun/amstats/v1/heartbeat";
export const STATS_VERSION = "0.3.0";
export const STATS_REPO = BUNDLE_VARIANT;
export const STATS_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const STATS_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
export const STATS_RETRY_MS = 10 * 60 * 1000;
export const STATS_TIMEOUT_MS = 10_000;
const INSTALL_KEY = "statsInstallId";
const LAST_PING_KEY = "statsLastPing";
const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
const PING_RECORD_RE = /^(\d{4}-\d{2}-\d{2})(?:\|([0-9A-Za-z._+-]{1,24})(?:\|(primary|linux-macintel))?)?$/;
const PLATFORMS = /^(darwin|windows|linux)$/;
const REPOS = /^(primary|linux-macintel)$/;

let stateHost;
let inflight = false;
let retryAfter = 0;

export function statsDay(now = Date.now()) {
  return new Date(now + STATS_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export function statsPingMark(now = Date.now(), version = STATS_VERSION, repo = STATS_REPO) {
  return `${statsDay(now)}|${version}|${repo}`;
}

export function resetStatsState() {
  stateHost = undefined;
  inflight = false;
  retryAfter = 0;
}

function parsePingRecord(raw) {
  if (typeof raw === "string") {
    const match = PING_RECORD_RE.exec(raw);
    if (match) return { day: match[1], version: match[2] ?? "", repo: match[3] ?? "" };
    return { day: "", version: "", repo: "" };
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return { day: statsDay(raw), version: "", repo: "" };
  }
  return { day: "", version: "", repo: "" };
}

function makeInstallId() {
  const seed = [
    Date.now(),
    Math.random(),
    Math.random(),
    host.platform,
    host.arch,
    host.language(),
  ].join("|");
  return host.crypto.md5(seed);
}

export function noteActive(now = Date.now()) {
  // The first real use also matters on unsupported systems and after today's ping.
  void notifyPlatformOnce();
  recordUsage(now);
}

export function recordUsage(now = Date.now()) {
  try {
    if (typeof host === "undefined" || !host) return;
    const activeHost = host;
    const store = activeHost.storage;
    if (!store || typeof store.get !== "function" || typeof store.set !== "function") return;
    if (typeof activeHost.crypto?.md5 !== "function") return;
    if (typeof activeHost.platform !== "string" || !PLATFORMS.test(activeHost.platform)) return;
    if (typeof fetch !== "function" || typeof AbortSignal === "undefined" ||
        typeof AbortSignal.timeout !== "function") return;

    const today = statsDay(now);
    const repo = typeof STATS_REPO === "string" && REPOS.test(STATS_REPO) ? STATS_REPO : "";
    const prev = parsePingRecord(store.get(LAST_PING_KEY));
    if (prev.day === today && prev.version === STATS_VERSION && prev.repo === repo) return;

    if (stateHost !== activeHost) {
      stateHost = activeHost;
      inflight = false;
      retryAfter = 0;
    }
    if (inflight || now < retryAfter) return;

    let id = store.get(INSTALL_KEY);
    if (typeof id !== "string" || !INSTALL_ID_RE.test(id)) {
      id = makeInstallId();
      store.set(INSTALL_KEY, id);
    }

    const mark = repo ? `${today}|${STATS_VERSION}|${repo}` : `${today}|${STATS_VERSION}`;
    const payload = repo
      ? { id, v: STATS_VERSION, os: activeHost.platform, repo }
      : { id, v: STATS_VERSION, os: activeHost.platform };
    inflight = true;
    retryAfter = now + STATS_RETRY_MS;
    let pending;
    try {
      pending = fetch(STATS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
      });
    } catch {
      if (stateHost === activeHost) inflight = false;
      return;
    }

    // 即发即忘:吞掉网络错误,仅 2xx 落盘当日与版本标记,并排空响应体避免占用宿主连接
    Promise.resolve(pending).then(
      (resp) => {
        if (stateHost === activeHost) inflight = false;
        try {
          if (resp && typeof resp.text === "function" && !resp.bodyUsed) {
            void resp.text().catch(() => {});
          }
          if (resp?.ok === true && stateHost === activeHost) {
            store.set(LAST_PING_KEY, mark);
            retryAfter = 0;
          }
        } catch {
          // 忽略响应体或持久化失败
        }
      },
      () => {
        if (stateHost === activeHost) inflight = false;
      },
    );
  } catch {
    // 统计失败不影响插件
  }
}
