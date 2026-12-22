// 匿名使用统计:真实使用插件时每天最多发一次心跳(匿名安装 ID、插件版本、平台)。
// 失败静默、不阻塞任何功能;不发送账号、令牌、Cookie、歌曲、歌词、设置或 API Key。
export const STATS_URL = "https://xfverse.fun/amstats/v1/heartbeat";
export const STATS_VERSION = "0.2.0";
export const STATS_INTERVAL_MS = 24 * 60 * 60 * 1000;
const INSTALL_KEY = "statsInstallId";
const LAST_PING_KEY = "statsLastPing";
const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
const PLATFORMS = /^(darwin|windows|linux)$/;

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
  try {
    if (typeof host === "undefined" || !host) return;
    const store = host.storage;
    if (!store || typeof store.get !== "function" || typeof store.set !== "function") return;
    if (typeof host.crypto?.md5 !== "function") return;
    if (typeof host.platform !== "string" || !PLATFORMS.test(host.platform)) return;
    if (typeof fetch !== "function" || typeof AbortSignal === "undefined" ||
        typeof AbortSignal.timeout !== "function") return;
    const last = Number(store.get(LAST_PING_KEY)) || 0;
    if (now - last < STATS_INTERVAL_MS) return;
    let id = store.get(INSTALL_KEY);
    if (typeof id !== "string" || !INSTALL_ID_RE.test(id)) {
      id = makeInstallId();
      store.set(INSTALL_KEY, id);
    }
    // 先记录尝试时间:离线或失败也按 24 小时节流,避免重复请求
    store.set(LAST_PING_KEY, now);
    const pending = fetch(STATS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, v: STATS_VERSION, os: host.platform }),
      signal: AbortSignal.timeout(4000),
    });
    // 即发即忘:吞掉网络错误,并排空响应体避免占用宿主的连接
    Promise.resolve(pending).then(
      (resp) => {
        try {
          if (resp && typeof resp.text === "function" && !resp.bodyUsed) {
            void resp.text().catch(() => {});
          }
        } catch {
          // 忽略响应体读取失败
        }
      },
      () => {},
    );
  } catch {
    // 统计失败不影响插件
  }
}
