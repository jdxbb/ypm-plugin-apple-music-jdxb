// Cooperative network guard tailored for YesPlayMusic 3.2.0's plugin runtime:
// - Host caps total in-flight fetch() per plugin at `maxFetches = 8` (fetch.go:26).
// - Host evicts unread response bodies past 32 entries with "body is gone" (fetch.go:93).
//
// Two-tier cooperative slot policy:
// - Idle (no active playback stream): total lyrics fetches capped at 6/8 (2 slots always free
//   for playback/navigation), with initial Step-1 probes capped at 5/8 so Step-2 lyric downloads
//   and web translation requests (`followup: true`) always have an immediate fast-lane slot and
//   can NEVER be head-of-line blocked by slow/stalled Step-1 providers.
// - Active playback `stream()`: total lyrics fetches yield down to 1/8 (7/8 slots free for
//   stream(), capped at 2500ms so a hung stream can never deadlock lyrics).
// - Supports immediate AbortController cancellation while queued or in-flight, and automatically
//   drains discarded !resp.ok bodies so the host's 32-entry pending body cache never evicts playback.

export const LYRICS_FETCH_LIMIT_IDLE = 6;
export const LYRICS_FETCH_LIMIT_PROBE = 5;
export const LYRICS_FETCH_LIMIT_STREAMING = 1;
export const STREAM_YIELD_MAX_MS = 2500;

let activeStreams = 0;
let streamYieldUntil = 0;
let yieldWakeTimer = null;

let inflightLyricsFetches = 0;
const followupWaiters = [];
const probeWaiters = [];

function currentLyricsFetchLimit(followup = false) {
  if (activeStreams > 0 && Date.now() < streamYieldUntil) {
    return LYRICS_FETCH_LIMIT_STREAMING;
  }
  return followup ? LYRICS_FETCH_LIMIT_IDLE : LYRICS_FETCH_LIMIT_PROBE;
}

function scheduleYieldWake() {
  if (yieldWakeTimer !== null) {
    clearTimeout(yieldWakeTimer);
    yieldWakeTimer = null;
  }
  if (activeStreams <= 0) return;
  const remaining = Math.max(10, streamYieldUntil - Date.now());
  yieldWakeTimer = setTimeout(() => {
    yieldWakeTimer = null;
    pumpFetchWaiters();
  }, remaining);
}

function pumpQueue(queue, limit) {
  while (queue.length > 0 && inflightLyricsFetches < limit) {
    const waiter = queue.shift();
    if (!waiter || waiter.cancelled) continue;
    inflightLyricsFetches++;
    waiter.grant();
  }
}

function pumpFetchWaiters() {
  // Always wake Step-2 lyric fetches / web translations ahead of Step-1 probes.
  pumpQueue(followupWaiters, currentLyricsFetchLimit(true));
  pumpQueue(probeWaiters, currentLyricsFetchLimit(false));
}

export function beginStream() {
  activeStreams++;
  streamYieldUntil = Date.now() + STREAM_YIELD_MAX_MS;
  scheduleYieldWake();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeStreams = Math.max(0, activeStreams - 1);
    if (activeStreams === 0) {
      streamYieldUntil = 0;
      if (yieldWakeTimer !== null) {
        clearTimeout(yieldWakeTimer);
        yieldWakeTimer = null;
      }
    }
    pumpFetchWaiters();
  };
}

export function activeStreamCount() {
  return activeStreams;
}

export function inflightLyricsFetchCount() {
  return inflightLyricsFetches;
}

export function drainResponse(resp) {
  if (resp && !resp.bodyUsed && typeof resp.text === "function") {
    try {
      void resp.text().catch(() => {});
    } catch {
      // Ignore synchronous body consumption failures.
    }
  }
}

function makeAbortError(reason) {
  if (reason !== undefined && reason !== null) return reason;
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function makeTimeoutError() {
  const err = new Error("The operation timed out");
  err.name = "TimeoutError";
  return err;
}

// Pure QuickJS-ng compatible scoped AbortSignal (prelude.js has AbortController + setTimeout
// but does NOT implement AbortSignal.any).
export function createScopedSignal(timeoutMs, outerSignal = null) {
  const ac = new AbortController();
  let timer = null;
  const onOuterAbort = () => {
    ac.abort(makeAbortError(outerSignal?.reason));
  };

  if (outerSignal?.aborted) {
    ac.abort(makeAbortError(outerSignal.reason));
  } else {
    if (outerSignal && typeof outerSignal.addEventListener === "function") {
      outerSignal.addEventListener("abort", onOuterAbort);
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        ac.abort(makeTimeoutError());
      }, Math.max(1, Math.round(timeoutMs)));
    }
  }

  return {
    signal: ac.signal,
    cleanup() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (outerSignal && typeof outerSignal.removeEventListener === "function") {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

function acquireLyricsFetchSlot(signal, followup = false) {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason));
  }
  const limit = currentLyricsFetchLimit(followup);
  if (inflightLyricsFetches < limit && (followup || followupWaiters.length === 0)) {
    inflightLyricsFetches++;
    return Promise.resolve();
  }
  const queue = followup ? followupWaiters : probeWaiters;
  return new Promise((resolve, reject) => {
    const waiter = {
      cancelled: false,
      grant() {
        if (signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", onAbort);
        }
        resolve();
      },
    };
    const onAbort = () => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      const idx = queue.indexOf(waiter);
      if (idx >= 0) queue.splice(idx, 1);
      reject(makeAbortError(signal.reason));
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort);
    }
    queue.push(waiter);
  });
}

// Some providers absorb fetch errors when trying mirrors. Track failures per search,
// without retaining requests or sharing an error flag between concurrent songs.
const failedRounds = new WeakSet();
export function roundHadNetworkError(signal) {
  return failedRounds.has(signal);
}

export async function lyricsFetch(url, options = {}) {
  const {
    timeoutMs = 0,
    signal: outerSignal = null,
    keepErrorBody = false,
    followup = false,
    ...fetchInit
  } = options;
  const scoped = createScopedSignal(timeoutMs, outerSignal);
  let acquired = false;
  try {
    await acquireLyricsFetchSlot(scoped.signal, followup);
    acquired = true;
    const resp = await globalThis.fetch(url, {
      ...fetchInit,
      signal: scoped.signal,
    });
    if (outerSignal && resp && !resp.ok && resp.status !== 404) failedRounds.add(outerSignal);
    if (resp && !resp.ok && !keepErrorBody) {
      drainResponse(resp);
    }
    return resp;
  } catch (err) {
    if (outerSignal) failedRounds.add(outerSignal);
    throw err;
  } finally {
    scoped.cleanup();
    if (acquired) {
      inflightLyricsFetches = Math.max(0, inflightLyricsFetches - 1);
      pumpFetchWaiters();
    }
  }
}

export function resetNetGuardForTest() {
  activeStreams = 0;
  streamYieldUntil = 0;
  if (yieldWakeTimer !== null) {
    clearTimeout(yieldWakeTimer);
    yieldWakeTimer = null;
  }
  inflightLyricsFetches = 0;
  while (followupWaiters.length) {
    const w = followupWaiters.shift();
    if (w) w.cancelled = true;
  }
  while (probeWaiters.length) {
    const w = probeWaiters.shift();
    if (w) w.cancelled = true;
  }
}

// Also bound work performed before fetch (shared token refresh, host slot wait).
// A timeout rejects the caller even if the underlying operation ignores abort.
export async function withDeadline(deadline, operation) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw makeTimeoutError();
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = makeTimeoutError();
      reject(err);
      controller.abort(err);
    }, remaining);
  });
  try {
    return await Promise.race([operation(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}
