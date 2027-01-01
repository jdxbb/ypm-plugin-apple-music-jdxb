import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import { registerHooks } from "node:module";

// Only this test module supplies synthetic successful resolutions. No disk seed.
const target = new URL("../mygo-playback.mjs", import.meta.url).href;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== "./mygo-playback.mjs" || !context.parentURL?.endsWith("/playback.mjs")) return next(name, context);
    const source = `import {resolveAAC as original, uploadLink} from ${JSON.stringify(target)};
      export {uploadLink};
      export function resolveAAC(id, ...args) {
        return globalThis.fixtureSong(id) ?? original(id, ...args);
      }`;
    return {shortCircuit:true, url:"data:text/javascript," + encodeURIComponent(source)};
  },
});
const { stream } = await import("../index.mjs");
const { signOut } = await import("../account.mjs");
const { resetPlayback, resolvePolicy } = await import("../playback.mjs");
const { statsPingMark } = await import("../stats.mjs");
hooks.deregister();

const developerToken = `test.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.test`;
const account = {
  id: "account-a",
  userToken: "test-user-a",
  storefront: "us",
};
const cacheKey = "appleMusicPlaybackCache";
const song = {
  media: "https://media.apple.com/a.mp4",
  key: "0".repeat(32),
  seconds: 60,
};
const upload = "https://content.blobstore.apple.com/song.m4a";
const originalFetch = globalThis.fetch;
let storage;
let processes;
let requests;

function child(command) {
  const exited = Promise.withResolvers();
  const process = {
    command,
    config: undefined,
    killed: false,
    readLine: async () =>
      JSON.stringify({
        port: 28000 + processes.length,
        secret: "b".repeat(32),
      }),
    write: (line) => {
      process.config = JSON.parse(line);
    },
    wait: () => exited.promise,
    kill() {
      process.killed = true;
      exited.resolve(0);
    },
  };
  processes.push(process);
  return process;
}

beforeEach(() => {
  storage = new Map([
    ["appleMusicAccount", account],
    ["appleMusicDeveloperToken", developerToken],
    ["statsLastPing", statsPingMark()],
  ]);
  globalThis.fixtureSong = id => ["123","456"].includes(id) ? song : null;
  processes = [];
  requests = [];
  globalThis.host = {
    platform: "darwin",
    arch: "arm64",
    dir: "/Applications/Test Plugins/jdxb.apple-music",
    dataDir: "/plugin-data",
    t: (text) => text,
    setting: (key) => (key === "audioPolicy" ? "aac" : ""),
    storage: {
      get: (key) => storage.get(key),
      set: (key, value) => storage.set(key, value),
      remove: (key) => storage.delete(key),
    },
    spawn: child,
    crypto: { md5: (value) => createHash("md5").update(value).digest("hex") },
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url: new URL(url), options });
    return Response.json({ loudness: { lkfs: -18 } });
  };
});

afterEach(() => {
  delete globalThis.fixtureSong;
  resetPlayback();
  globalThis.fetch = originalFetch;
});

test("deduplicates one song while sharing the helper between songs", async () => {
  const [a, b, c] = await Promise.all([
    stream({ id: "123" }),
    stream({ id: "123" }),
    stream({ id: "456" }),
  ]);
  assert.deepEqual(a, b);
  assert.notEqual(a.url, c.url);
  assert.equal(a.type, "m4a");
  assert.equal(a.bitRate, 256000);
  assert.equal(a.gain, 2);
  assert.equal(processes.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.method, "POST");
  assert.equal(storage.get("appleMusicAccount"), account);
  assert.equal(storage.has(cacheKey), false);
});

test("recovers from a synchronous spawn failure and a malformed handshake", async () => {
  host.spawn = (command) => {
    assert.equal(command, "bin/amhelper");
    throw new Error("starting programs is not allowed");
  };
  await assert.rejects(stream({ id: "123" }), {
    code: "setup",
    diagnostic: "process_denied",
    message: "In Plugin Settings, enable “Run local programs” and click Save.",
  });
  host.spawn = (command) => {
    const process = child(command);
    process.readLine = async () =>
      '{"port":123,"secret":["bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]}';
    return process;
  };
  await assert.rejects(stream({ id: "123" }), {
    code: "setup",
    message: /Playback helper unavailable/,
  });
  assert.equal(processes[0].killed, true);
  host.spawn = child;
  await stream({ id: "123" });
  assert.equal(processes.length, 2);
});

for (const [platform, arch, helper] of [
  ["darwin", "arm64", "bin/amhelper"],
  ["darwin", "amd64", "bin/amhelper-macos-x64"],
  ["darwin", "x64", "bin/amhelper-macos-x64"],
  ["linux", "amd64", "bin/amhelper-linux-x64"],
]) {
  test(`restores executable permission once for concurrent streams on ${platform}`, async () => {
    Object.assign(host, { platform, arch });
    const commands = [];
    let executable = false;
    host.spawn = (command, args) => {
      commands.push([command, args]);
      if (command === "/bin/chmod") {
        executable = true;
        return { wait: async () => 0 };
      }
      assert.equal(command, helper);
      if (!executable) throw new Error(`spawn: ${command} was not found`);
      return child(command);
    };
    await Promise.all([stream({ id: "123" }), stream({ id: "456" })]);
    assert.deepEqual(commands, [
      [helper, []],
      ["/bin/chmod", ["u+x", `${host.dir}/${helper}`]],
      [helper, []],
    ]);
    assert.equal(processes.length, 1);
  });
}

test("retains setup errors if chmod fails or the platform is Windows", async () => {
  const commands = [];
  host.spawn = (command) => {
    commands.push(command);
    if (command === "/bin/chmod") return { wait: async () => 1, kill() {} };
    throw new Error(`spawn: ${command} was not found`);
  };
  await assert.rejects(stream({ id: "123" }), { code: "setup" });
  assert.deepEqual(commands, ["bin/amhelper", "/bin/chmod"]);
  Object.assign(host, { platform: "windows", arch: "amd64" });
  await assert.rejects(stream({ id: "123" }), { code: "setup" });
  assert.deepEqual(commands, [
    "bin/amhelper",
    "/bin/chmod",
    "bin/amhelper.exe",
  ]);
});

test("sign-out stops the permission repair and prevents a late helper start", async () => {
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let helperCalls = 0;
  let killed = false;
  host.spawn = (command) => {
    if (command === "/bin/chmod") {
      started.resolve();
      return {
        wait: () => finished.promise,
        kill: () => {
          killed = true;
        },
      };
    }
    helperCalls++;
    throw new Error(`spawn: ${command} was not found`);
  };
  const pending = assert.rejects(stream({ id: "123" }), { code: "signIn" });
  await started.promise;
  signOut();
  finished.resolve(0);
  await pending;
  assert.equal(killed, true);
  assert.equal(helperCalls, 1);
});

test("re-registers a song when its helper exits during preparation", async () => {
  const next = globalThis.fetch;
  globalThis.fetch = async (...args) => {
    if (processes.length === 1) {
      processes[0].kill();
      throw new TypeError("fetch failed");
    }
    return next(...args);
  };
  const audio = await stream({ id: "123" });
  assert.equal(processes.length, 2);
  assert.equal(new URL(audio.url).port, "28002");
});

test("asks Apple again when the helper reports a stale cached media URL", async () => {
  await stream({id:"123"});
  globalThis.fixtureSong = () => null;
  const urls = [];
  globalThis.fetch = async (url, options) => {
    const { hostname } = new URL(url);
    urls.push(hostname);
    if (urls.length === 1)
      return Response.json({ code: "media" }, { status: 502 });
    if (hostname === "amp-api.music.apple.com")
      return Response.json({ data: [] });
    assert.equal(options.headers.Authorization, `Bearer ${developerToken}`);
    assert.equal(
      options.headers["X-Apple-Music-User-Token"],
      account.userToken,
    );
    assert.equal(JSON.parse(options.body).salableAdamId, "123");
    return Response.json({ failureType: "3076" });
  };
  await assert.rejects(stream({ id: "123" }), {
    code: "unavailable",
    message: /Unavailable in your account region.*Search in that region.*3076/,
  });
  assert.deepEqual(urls, [
    "127.0.0.1",
    "play.music.apple.com",
    "amp-api.music.apple.com",
  ]);
});

test("retries a retired catalog ID with Apple's equivalent in the account storefront", async () => {
  storage.set("appleMusicAccount", { ...account, storefront: "cn" });
  host.setting = (key) => (key === "storefront" ? "US" : key === "audioPolicy" ? "aac" : "");
  const attempts = [];
  globalThis.fetch = async (url, options) => {
    const target = new URL(url);
    if (target.hostname === "play.music.apple.com") {
      const { salableAdamId } = JSON.parse(options.body);
      attempts.push(salableAdamId);
      if (salableAdamId === "1062156034")
        return Response.json({ failureType: "3076" });
      assert.equal(salableAdamId, "1871400641");
      return Response.json({
        songList: [
          { "hls-playlist-url": "https://media.apple.com/replacement.m3u8" },
        ],
      });
    }
    if (target.hostname === "amp-api.music.apple.com") {
      assert.equal(target.pathname, "/v1/catalog/cn/songs");
      assert.equal(
        target.searchParams.get("filter[equivalents]"),
        "1062156034",
      );
      return Response.json({
        data: [{ id: "999", type: "songs" }],
        meta: {
          filters: {
            equivalents: { 1062156034: [{ id: "1871400641", type: "songs" }] },
          },
        },
      });
    }
    if (target.hostname === "play.itunes.apple.com") {
      assert.equal(JSON.parse(options.body).adamId, "1871400641");
      return Response.json({ failureType: "2002" });
    }
    assert.equal(target.href, "https://media.apple.com/replacement.m3u8");
    return new Response(
      [
        "#EXTM3U",
        '#EXT-X-KEY:URI="data:text/plain;base64,AAAA"',
        '#EXT-X-MAP:URI="https://media.apple.com/replacement.mp4"',
        "#EXTINF:60.0,",
      ].join("\n"),
    );
  };
  await assert.rejects(stream({ id: "1062156034" }), { code: "signIn" });
  assert.deepEqual(attempts, ["1062156034", "1871400641"]);
});

test("reports a rejected library track without a regional lookup", async () => {
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname, "play.music.apple.com");
    assert.equal(JSON.parse(options.body).universalLibraryId, "i.missing");
    return Response.json({ failureType: "3077" });
  };
  await assert.rejects(stream({ id: "i.missing" }), {
    code: "unavailable",
    message: /Library track unavailable/,
  });
});

test("rejects old requests on sign-out and routes personal uploads to the new account's helper", async () => {
  const registered = Promise.withResolvers();
  const response = Promise.withResolvers();
  globalThis.fetch = () => {
    registered.resolve();
    return response.promise;
  };
  const old = stream({ id: "123" });
  const rejected = assert.rejects(old, { code: "signIn" });
  await registered.promise;
  signOut();
  assert.equal(processes[0].killed, true);
  assert.equal(storage.has(cacheKey), false);
  storage.set("appleMusicAccount", {
    ...account,
    id: "account-b",
    userToken: "test-user-b",
  });
  host.platform = "linux";
  host.arch = "amd64";
  globalThis.fetch = async (url, options) => {
    if (new URL(url).hostname === "play.music.apple.com") {
      assert.equal(options.headers["X-Apple-Music-User-Token"], "test-user-b");
      assert.deepEqual(JSON.parse(options.body), {
        universalLibraryId: "i.upload",
        isLibrary: true,
        language: "en-US",
      });
      return Response.json({
        songList: [
          { assets: [{ metadata: { fileExtension: "m4a" }, URL: upload }] },
        ],
      });
    }
    assert.match(new URL(url).pathname, /\/upload\/i\.upload$/);
    assert.deepEqual(JSON.parse(options.body), { url: upload });
    return Response.json({ size: 321 });
  };
  const uploaded = await stream({ id: "i.upload" });
  assert.equal(uploaded.size, 321);
  assert.equal(processes[1].command, "bin/amhelper-linux-x64");
  assert.notEqual(processes[0].config.uploads, processes[1].config.uploads);
  response.resolve(Response.json({}));
  await rejected;
  assert.equal(storage.has(cacheKey), false);
  assert.equal(processes[1].killed, false);
});

test("stops a fresh AAC lookup when the account changes while the playlist is loading", async () => {
  const loading = Promise.withResolvers();
  const playlist = Promise.withResolvers();
  globalThis.fetch = async (url) => {
    const hostname = new URL(url).hostname;
    if (hostname === "play.music.apple.com") {
      return Response.json({
        songList: [{ "hls-playlist-url": "https://media.apple.com/a.m3u8" }],
      });
    }
    assert.equal(
      hostname,
      "media.apple.com",
      "An expired session must not request a license",
    );
    loading.resolve();
    return playlist.promise;
  };

  const old = stream({ id: "789" });
  const rejected = assert.rejects(old, { code: "signIn" });
  await loading.promise;
  signOut();
  playlist.resolve(
    new Response(
      [
        "#EXTM3U",
        '#EXT-X-KEY:URI="data:text/plain;base64,AAAA"',
        '#EXT-X-MAP:URI="https://media.apple.com/a.mp4"',
        "#EXTINF:60.0,",
      ].join("\n"),
    ),
  );
  await rejected;
  assert.equal(processes.length, 1);
  assert.equal(processes[0].killed, true);
  assert.equal(storage.has(cacheKey), false);
});

test("legacy strict policy maps to hires and falls back to AAC when lossless is unavailable", async () => {
  assert.equal(resolvePolicy("strict"), "hires");
  host.setting = key => key === "audioPolicy" ? "strict" : "";
  const audio = await stream({id:"123", quality:"high"});
  assert.equal(audio.type, "m4a");
  assert.equal(audio.bitRate, 256000);
  assert.ok(processes.some(p => p.config?.mode === "sidecar"));
});

test("changing policy discards an in-flight AAC result", async () => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const next = globalThis.fetch;
  globalThis.fetch = async () => { started.resolve(); return pending.promise; };
  const old = stream({id:"123"});
  await started.promise;
  host.setting = key => key === "audioPolicy" ? "hires" : "";
  pending.resolve(Response.json({}));
  await assert.rejects(old, {code:"failed"});
  globalThis.fetch = next;
  const audio = await stream({id:"123"});
  assert.equal(audio.type, "m4a");
  assert.ok(processes.some(p => p.config?.mode === "sidecar"));
});

test("successful resolutions are persisted and refresh evicts disk entries", async () => {
  const {menuAction} = await import("../index.mjs");
  const files = new Map();
  host.cache = { invalidate() {} };
  host.files = {readText:k=>files.get(k),write:(k,v)=>files.set(k,v),remove:k=>files.delete(k)};
  await stream({id:"123"});
  await new Promise(resolve => setTimeout(resolve,1100));
  const ids = () => JSON.parse(files.get("playback-cache-v1.json")).songs.map(([id])=>id);
  assert.deepEqual(ids(),["123"]);
  await menuAction({id:"refresh-source",track:{id:"123"}});
  assert.deepEqual(ids(),[]);
});

test("refresh during registration discards the old result and only evicts that song", async () => {
  const { menuAction } = await import("../index.mjs");
  host.cache = {invalidate() {}};
  let count = 0;
  globalThis.fixtureSong = () => { count++; return song; };
  await stream({id:"456"});
  const started = Promise.withResolvers(), late = Promise.withResolvers();
  const next = globalThis.fetch;
  globalThis.fetch = () => { started.resolve(); return late.promise; };
  const old = assert.rejects(stream({id:"123"}));
  await started.promise;
  await menuAction({id:"refresh-source",track:{id:"123"}});
  globalThis.fetch = next;
  await stream({id:"123"});
  late.resolve(Response.json({}));
  await old;
  await stream({id:"456"});
  await stream({id:"123"});
  assert.equal(count, 3);
});

test("catalog registration is not cut off by an upload-only budget", async t => {
  const start = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => start + elapsed);
  globalThis.fetch = async () => {
    elapsed = 54001;
    return Response.json({});
  };
  assert.equal((await stream({id:"123"})).type,"m4a");
});
