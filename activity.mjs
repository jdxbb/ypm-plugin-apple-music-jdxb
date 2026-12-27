// Activity event fields are adapted from MyGo Apple Music (AGPL-3.0-only).
import { hasSession, listeningClient, onSessionReset } from "./account.mjs";
import { diagEvent } from "./diag.mjs";
import { isCatalogSong } from "./models.mjs";

const pluginId = "jdxb.apple-music";
const maxReported = 500;
const reported = new Set();

onSessionReset(() => reported.clear());

function eventFields(track, storefront) {
  return {
    "build-version": "AppleMusic/1.0 macOS/10.15.7 model/MacIntel build/2644.9.0-external",
    "source-type": 16,
    type: 1,
    "media-type": 0,
    "container-type": 0,
    "feature-name": "music_kit-integration",
    ids: { "subscription-adam-id": track.id },
    "media-duration-in-milliseconds": track.duration,
    "play-mode": { "auto-play-mode": 0, "repeat-play-mode": 0, "shuffle-play-mode": 0 },
    "private-enabled": false,
    "sb-enabled": true,
    "siri-initiated": false,
    "internal-build": false,
    "store-front": storefront,
    offline: false,
    "utc-offset-in-seconds": -new Date().getTimezoneOffset() * 60,
    "start-position-in-milliseconds": 0,
  };
}

function event(fields, time, type, data) {
  return {
    ...fields,
    "persistent-id": host.crypto.md5(`${time}:${Math.random()}`).slice(0, 16),
    "event-type": type,
    "milliseconds-since-play": Math.max(Date.now() - time, 0),
    ...data,
  };
}

export async function scrobble({ track, startedAt, played } = {}) {
  if (host.setting("listeningHistory") !== "true" || track?.source !== pluginId ||
      !isCatalogSong(track.id) || !hasSession()) return;
  const start = Date.parse(startedAt);
  const duration = track.duration;
  if (!Number.isFinite(start) || !Number.isFinite(duration) || duration < 30000 ||
      !Number.isFinite(played) || played < Math.min(duration / 2, 240000)) return;

  const client = listeningClient();
  const key = `${client.storefront}:${track.id}:${start}`;
  if (reported.has(key)) {
    diagEvent("activity", "scrobble_dedup", { id: track.id });
    return;
  }
  reported.add(key);
  if (reported.size > maxReported) reported.delete(reported.values().next().value);

  const fields = eventFields(track, client.storefront);
  const listened = Math.min(duration, Math.round(played));
  const complete = listened >= duration;
  let sent = false;
  try {
    await client.send(event(fields, start, 1, { "event-reason-hint-type": 0 }));
    sent = true;
    await client.send(event(fields, Date.now(), 0, {
      "end-position-in-milliseconds": listened,
      "end-reason-type": complete ? 7 : 0,
    }));
    diagEvent("activity", "scrobble_ok", { id: track.id, complete: complete ? "yes" : "no" });
  } catch (err) {
    if (!sent) reported.delete(key);
    diagEvent("activity", "scrobble_fail", { id: track.id, status: err?.status || 0, code: err?.code || "error" });
    throw err;
  }
}
