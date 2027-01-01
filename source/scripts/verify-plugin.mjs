import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import * as plugin from "../index.mjs";

const publicToken = `x.${Buffer.from(JSON.stringify({ exp: Math.ceil(Date.now() / 1000) + 3600 })).toString("base64url")}.x`;
const oldSession = { id: "current", userToken: "existing-session", storefront: "cn" };
const liveFetch = globalThis.fetch;
const song = (id, extra = {}) => ({ id, type: "songs", attributes: { name: `Song ${id}`, playParams: { id }, ...extra } });
const librarySong = (id, catalogId) => ({ id, type: "library-songs", attributes: { name: id, playParams: { catalogId } } });
const libraryPlaylist = (id, attributes) => ({ id, type: "library-playlists", attributes });
const json = (data, status = 200) => Response.json(data, { status });
const noContent = () => new Response(null, { status: 204 });
let settings, store, invalidations;

function mockFetch(respond) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const request = {
      url: new URL(url),
      method: init.method,
      body: init.body && JSON.parse(init.body),
      token: init.headers?.["media-user-token"],
    };
    requests.push(request);
    return respond(request);
  };
  return requests;
}

beforeEach(() => {
  settings = {};
  store = new Map([["appleMusicDeveloperToken", publicToken]]);
  invalidations = [];
  globalThis.host = {
    t: (value) => value, setting: (key) => settings[key] ?? "", language: () => "zh-CN",
    crypto: { md5: (value) => createHash("md5").update(value).digest("hex") },
    cache: { invalidate(paths) { invalidations.push(paths); } },
    storage: {
      get: (key) => store.get(key),
      set: (key, value) => store.set(key, value),
      remove: (key) => store.delete(key),
    },
  };
});

afterEach(() => {
  plugin.signOut();
  globalThis.fetch = liveFetch;
});

test("expiry of the old session cannot cancel a new web sign-in", async () => {
  store.set("appleMusicAccount", oldSession);
  const oldCheck = Promise.withResolvers();
  const oldReply = Promise.withResolvers();
  const newCheck = Promise.withResolvers();
  const newReply = Promise.withResolvers();
  host.webSignIn = async () => ({ cookie: "media-user-token=fixture-new" });

  mockFetch(({ token, url }) => {
    if (!url.pathname.endsWith("/storefront")) return json({ data: [] });
    if (token === oldSession.userToken) {
      oldCheck.resolve();
      return oldReply.promise;
    }
    assert.equal(token, "fixture-new");
    newCheck.resolve();
    return newReply.promise;
  });
  const stale = plugin.account();
  await oldCheck.promise;
  const login = plugin.signIn();
  await newCheck.promise;
  oldReply.resolve(json({}, 403));
  assert.equal(await stale, null);
  newReply.resolve(json({ data: [{ id: "us" }] }));
  assert.match((await login)?.name ?? "", /US/);
  assert.equal(store.get("appleMusicAccount")?.userToken, "fixture-new");
});

test("web login and the profile use the established session", async () => {
  host.webSignIn = async (options) => {
    assert.deepEqual(options.until, ["media-user-token"]);
    return { cookie: "media-user-token=web-token; ignored=1" };
  };
  mockFetch(({ url }) => url.pathname.endsWith("/storefront") ? json({ data: [{ id: "us" }] })
    : json({ data: [{ attributes: { name: "Listener" } }] }));
  assert.equal((await plugin.signIn()).name, "Listener");
  assert.deepEqual(await plugin.profile(), {
    name: "Listener", imageUrl: undefined, facts: [{ label: "Account storefront", value: "US" }],
  });
});

test("library follows Apple's cursor after filtering and uses real album and artist IDs", async () => {
  settings.libraryMode = "full";
  store.set("appleMusicAccount", oldSession);
  const existingCover = { url: "https://is1.mzstatic.com/image/cover.jpg" };
  const requests = mockFetch(({ url }) => {
    if (url.searchParams.has("offset")) {
      assert.equal(url.searchParams.get("offset"), "2");
      const next = librarySong("i.b", "102");
      next.attributes.artwork = existingCover;
      return json({ data: [next] });
    }
    const first = librarySong("i.a", "101");
    first.relationships = {
      albums: { data: [{ type: "library-albums", id: "l.album", attributes: { name: "Album", artwork: existingCover } }] },
      artists: { data: [
        { type: "artists", id: "99", attributes: { name: "One" } },
        { type: "artists", id: "98", attributes: { name: "Two" } },
      ] },
    };
    return json({ data: [first, { type: "library-music-videos", id: "video" }], next: "/v1/me/library/songs?offset=2" });
  });
  const a = await plugin.library({ kind: "tracks" });
  assert.equal(a.tracks[0].album.id, "l.album");
  assert.deepEqual(a.tracks[0].artists.map(({ id }) => id), ["cn:99", "cn:98"]);
  const b = await plugin.library({ kind: "tracks", offset: a.tracks.length });
  assert.equal(b.tracks[0].id, "102");
  assert.equal(b.more, false);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.searchParams.get("include"), "artists,albums,catalog");
});

test("fills retired songs and library albums from Apple's catalog mapping while keeping the original IDs", async () => {
  settings.libraryMode = "full";
  store.set("appleMusicAccount", oldSession);
  const album = { id: "l.album", type: "library-albums", attributes: { name: "Original album" } };
  const retired = librarySong("i.retired", "101");
  retired.relationships = { albums: { data: [album] } };
  const second = librarySong("i.second", "102");
  const local = { id: "i.local", type: "library-songs", attributes: { name: "Local" } };
  const replacement = song("201", {
    artwork: { url: "https://is1.mzstatic.com/replacement/{w}x{h}.{f}" },
    url: "https://music.apple.com/cn/album/301?i=201",
  });
  const requests = mockFetch(({ url }) => {
    const ids = url.searchParams.get("filter[equivalents]");
    if (ids) {
      assert.equal(url.pathname, "/v1/catalog/cn/songs");
      assert.ok(["101", "101,102"].includes(ids));
      return json({
        data: [replacement],
        meta: { filters: { equivalents: { "101": [{ id: "201", type: "songs" }] } } },
      });
    }
    if (url.pathname === "/v1/me/library/songs") return json({ data: [retired, second, local] });
    if (url.pathname === "/v1/me/library/playlists/p.saved") {
      return json({ data: [{ ...libraryPlaylist("p.saved", { name: "Saved" }), relationships: { tracks: { data: [retired] } } }] });
    }
    if (url.pathname === "/v1/me/library/albums") return json({ data: [album] });
    if (url.pathname === "/v1/me/ratings/library-albums") return json({ data: [] });
    assert.equal(url.pathname, "/v1/me/library/albums/l.album");
    assert.match(url.searchParams.get("include"), /tracks,.*catalog/);
    return json({ data: [{ ...album, relationships: { tracks: { data: [retired] } } }] });
  });
  const { tracks } = await plugin.library({ kind: "tracks" });
  assert.deepEqual(tracks.map(({ id }) => id), ["101", "102", "i.local"]);
  assert.equal(tracks[0].album.id, "l.album");
  assert.match(tracks[0].album.imageUrl, /600x600\.jpg$/);
  assert.equal(tracks[1].album.imageUrl, undefined);
  const list = await plugin.library({ kind: "albums" });
  assert.match(list.albums[0].imageUrl, /600x600\.jpg$/);
  assert.equal(list.albums[0].id, "l.album");
  const detail = await plugin.album({ id: "l.album" });
  assert.match(detail.album.imageUrl, /1600x1600\.jpg$/);
  assert.equal(detail.tracks[0].album.imageUrl, detail.album.imageUrl);
  const playlist = await plugin.playlist({ id: "p.saved" });
  assert.equal(playlist.tracks[0].id, "101");
  assert.match(playlist.tracks[0].album.imageUrl, /1200x1200\.jpg$/);
  assert.equal(requests.filter(({ url }) => url.searchParams.get("filter[equivalents]") === "101,102").length, 1);
});

test("fetches lyrics for an old queue ID from the equivalent in the signed-in storefront", async () => {
  store.set("appleMusicAccount", oldSession);
  settings.storefront = "us";
  const requests = mockFetch(({ url }) => {
    if (url.pathname === "/v1/catalog/cn/songs") {
      assert.equal(url.searchParams.get("filter[equivalents]"), "101");
      return json({ meta: { filters: { equivalents: { "101": [{ id: "201", type: "songs" }] } } } });
    }
    if (url.pathname.startsWith("/v1/catalog/cn/songs/101/")) return json({}, 404);
    assert.equal(url.pathname, "/v1/catalog/cn/songs/201/syllable-lyrics");
    return json({ data: [{ attributes: { ttml: '<tt><body><p begin="1s">Lyric</p></body></tt>' } }] });
  });
  assert.deepEqual(await plugin.lyrics({ id: "101" }), { lines: [{ start: 1000, text: "Lyric" }] });
  assert.equal(requests.length, 4);
});

test("clears cached artwork pages and lyrics once after updating", async () => {
  assert.equal(await plugin.account(), null);
  assert.equal(await plugin.account(), null);
  assert.deepEqual(invalidations, [["home", "browse", "profile", "hotSearches", "library", "album", "artist", "playlist", "lyrics", "similar"]]);
});

test("album uses inline tracks and a single continuation with the larger detail cover", async () => {
  store.set("appleMusicAccount", oldSession);
  const artwork = { url: "https://is1.mzstatic.com/image/{w}x{h}.{f}", width: 3000, height: 3000 };
  const requests = mockFetch(({ url }) => url.pathname.includes("/tracks")
    ? json({ data: [song("12")] })
    : json({ data: [{
      id: "7", type: "albums", attributes: { name: "Example", artwork, copyright: "Copyright", isSingle: true, inFavorites: true },
      relationships: {
        library: { data: [{ id: "l.saved" }] },
        tracks: { data: [song("11")], next: "/v1/catalog/cn/albums/7/tracks?offset=1" },
      },
    }] }));
  const result = await plugin.album({ id: "cn:7" });
  assert.equal(result.album.saved, true);
  assert.equal(result.album.copyright, "Copyright");
  assert.equal(result.album.kind, "single");
  assert.deepEqual(result.tracks.map((track) => track.id), ["11", "12"]);
  assert.match(result.tracks[0].album.imageUrl, /1600x1600/);
  assert.equal(requests.length, 2);
});

test("artist fallback never chooses a different name; artist page includes similar artists", async () => {
  mockFetch(({ url }) => {
    if (url.pathname.endsWith("/songs/12/artists")) {
      return json({ data: [{ type: "artists", id: "55", attributes: { name: "Different" } }] });
    }
    if (url.pathname.endsWith("/search")) return json({ results: { artists: { data: [] } } });
    assert.ok(url.searchParams.get("views").includes("similar-artists"));
    return json({ data: [{
      type: "artists", id: "55", attributes: { name: "Different" },
      views: { "similar-artists": { data: [{ type: "artists", id: "56", attributes: { name: "Related" } }] } },
    }] });
  });
  await assert.rejects(plugin.artist({ id: "us:song-artist:12:Correct" }), { code: "unavailable" });
  assert.equal((await plugin.artist({ id: "us:55" })).related[0].id, "us:56");
});

test("favorites disambiguates fixed playlists and reuses the lookup", async () => {
  store.set("appleMusicAccount", oldSession);
  const fixed = { canDelete: false, hasCatalog: false };
  const requests = mockFetch(({ url }) => {
    if (url.pathname.endsWith("/playlists")) {
      return json({ data: [
        libraryPlaylist("p.other", { ...fixed, name: "Some other fixed playlist" }),
        libraryPlaylist("p.favorites", { ...fixed, name: "Favorite Songs" }),
      ] });
    }
    assert.match(url.pathname, /p\.favorites\/tracks$/);
    return json({ data: [librarySong("i.a", "11")] });
  });
  assert.equal((await plugin.liked()).tracks[0].id, "11");
  await plugin.liked();
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith("/playlists")).length, 1);
});

test("playlist edits are serialized, preserve non-song positions, and guard fixed playlists", async () => {
  store.set("appleMusicAccount", oldSession);
  let order = [librarySong("i.a", "11"), { type: "library-music-videos", id: "video" }, librarySong("i.b", "12")];
  const requests = mockFetch(({ url, method, body }) => {
    if (url.searchParams.has("filter[equivalents]")) return json({data:[]});
    if (url.pathname.endsWith("/p.fixed")) {
      return json({ data: [libraryPlaylist("p.fixed", { canEdit: true, canDelete: false, hasCatalog: false })] });
    }
    if (url.pathname.endsWith("/p.own")) return method === "GET"
      ? json({ data: [libraryPlaylist("p.own", { canEdit: true, canDelete: true })] }) : noContent();
    if (method === "GET") return json({ data: order });
    if (method === "PUT") {
      assert.deepEqual(body.data.map(({ id }) => id), ["i.b", "video", "i.a"]);
      order = body.data.map(({ id }) => order.find((item) => item.id === id));
    }
    if (method === "DELETE") {
      assert.equal(url.searchParams.get("ids[library-songs]"), "i.a");
      order = order.filter(item => item.id !== "i.a");
    }
    return noContent();
  });
  await assert.rejects(plugin.deletePlaylist({ id: "p.fixed" }), { code: "unsupported" });
  await plugin.playlist({ id: "p.own" });
  await Promise.all([
    plugin.movePlaylistTrack({ id: "p.own", from: 0, to: 1 }),
    plugin.removeFromPlaylist({ id: "p.own", trackIds: ["11"] }),
  ]);
  assert.ok(requests.findIndex(({ method }) => method === "PUT") < requests.findIndex(({ method }) => method === "DELETE"));
  assert.equal(invalidations.flat().filter((path) => path === "playlist/p.own").length, 2);
});

test("song radio uses the account storefront and charts use the selected genre", async () => {
  store.set("appleMusicAccount", oldSession);
  mockFetch(({ url }) => {
    if (url.pathname.endsWith("/station")) {
      assert.equal(url.pathname, "/v1/catalog/cn/songs/12/station");
      return json({ data: [{ type: "stations", id: "ra.1", attributes: { name: "Radio", isLive: false } }] });
    }
    assert.equal(url.searchParams.get("genre"), "5");
    return json({ results: { songs: [{ data: [song("12")], next: "/v1/catalog/cn/charts?offset=24" }] } });
  });
  const track = { id: "12", url: "https://music.apple.com/cn/song/12" };
  assert.ok(plugin.trackMenu({ track }).some((item) => item.id === "play-song-station"));
  assert.deepEqual(await plugin.menuAction({ id: "play-song-station", track }), { station: { id: "ra.1" } });
  const chart = await plugin.browse({ page: "charts/5" });
  assert.equal(chart.sections[0].morePage, "charts/5/songs");
});

test("a fixed playlist without a favorites identity is never substituted", async () => {
  store.set("appleMusicAccount", oldSession);
  const requests = mockFetch(() => json({ data: [
    libraryPlaylist("p.other", { canDelete: false, hasCatalog: false, name: "Some other fixed playlist" }),
  ] }));
  assert.deepEqual(await plugin.liked(), { tracks: [], more: false });
  assert.equal(requests.length, 1);
});

test("listening history reports qualified listens when enabled and stays off when disabled", async () => {
  store.set("appleMusicAccount", oldSession);
  const song = { id: "12", source: "jdxb.apple-music", duration: 200000 };
  const heard = { track: song, startedAt: "2026-11-01T00:00:00.000Z", played: 100000 };
  const requests = mockFetch(() => noContent());
  settings.listeningHistory = "false";
  await plugin.scrobble(heard);
  settings.listeningHistory = "true";
  await plugin.scrobble({ ...heard, track: { ...song, source: "local" } });
  await plugin.scrobble({ ...heard, track: { ...song, source: "apple-music-catalog" } });
  await plugin.scrobble({ ...heard, track: { ...song, source: "apple-music-ypm-dev" } });
  await plugin.scrobble({ ...heard, played: 99999 });
  assert.equal(requests.length, 0);
  await plugin.scrobble(heard);
  await plugin.scrobble(heard);
  assert.deepEqual(requests.map(({ body }) => body.data[0]["event-type"]), [1, 0]);
  assert.ok(requests.every(({ url }) => url.origin === "https://universal-activity-service.itunes.apple.com"));
  assert.equal(requests[1].body.data[0]["end-position-in-milliseconds"], 100000);
});

test("parallel catalog requests share token refresh and skip an unavailable web asset", async () => {
  const base64Json = (data) => Buffer.from(JSON.stringify(data)).toString("base64url");
  const nextToken = `${base64Json({ alg: "ES256", kid: "fixture" })}.${base64Json({ exp: Math.ceil(Date.now() / 1000) + 3600 })}.signature`;
  const requests = [];
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    requests.push(url.pathname);
    if (url.pathname === "/us/browse") {
      return new Response('<script src="/assets/index-missing.js"></script><script src="/assets/index-current.js"></script>');
    }
    if (url.pathname === "/assets/index-missing.js") return new Response(null, { status: 404 });
    if (url.pathname === "/assets/index-current.js") return new Response(nextToken);
    if (options.headers.Authorization !== `Bearer ${nextToken}`) return json({}, 401);
    return json({ results: { songs: { data: [song("12")] } } });
  };

  const result = await Promise.all([
    plugin.search({ query: "one" }),
    plugin.search({ query: "two" }),
  ]);
  assert.ok(result.every((page) => page.tracks[0]?.id === "12"));
  assert.equal(requests.filter((path) => path === "/us/browse").length, 1);
  assert.equal(requests.filter((path) => path === "/assets/index-current.js").length, 1);
  assert.equal(store.get("appleMusicDeveloperToken"), nextToken);
});

test("move uses current playlist rows without a display snapshot or success reread", async () => {
  store.set("appleMusicAccount", oldSession);
  const id = "p.own";
  const calls = mockFetch(({url,method}) => method === "PUT" ? noContent() : json({data:
    url.pathname.endsWith("/tracks") ? [librarySong("i.a","11"),librarySong("i.b","12")] :
      [libraryPlaylist(id,{canEdit:true,canDelete:true})]}));
  await plugin.movePlaylistTrack({id,from:0,to:1});
  assert.deepEqual(calls.map(c=>c.method),["GET","GET","PUT"]);
});

test("uncertain rating is read back and queued negative feedback cannot overtake it", async () => {
  store.set("appleMusicAccount", oldSession);
  const calls = mockFetch(({method}) => {
    if (method === "GET") return json({ data: [] });
    throw new Error("response lost");
  });
  const results = await Promise.allSettled([plugin.like({id:"cn:11", on:true}), plugin.dislike({id:"11"})]);
  assert.deepEqual(results.map(r => r.status), ["rejected", "rejected"]);
  assert.deepEqual(calls.map(c => c.method), ["PUT", "GET"]);
});

test("lost reply for a confirmed rating never triggers a second PUT", async () => {
  store.set("appleMusicAccount", oldSession);
  const calls = mockFetch(({method}) => {
    if (method === "GET") return json({data:[{id:"11", attributes:{value:-1}}]});
    throw new Error("response lost");
  });
  await plugin.dislike({id:"11"});
  assert.deepEqual(calls.map(c => c.method), ["PUT", "GET"]);
});

test("expired queued rating cannot send even if the first request completes late", async t => {
  store.set("appleMusicAccount", oldSession);
  const now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => now + elapsed);
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const calls = mockFetch(({method}) => {
    if (method === "GET") return json({data:[{id:"11",attributes:{value:-1}}]});
    started.resolve();
    return pending.promise;
  });
  const first = plugin.dislike({id:"11"});
  await started.promise;
  const second = plugin.like({id:"11",on:false});
  elapsed = 22000;
  pending.resolve(noContent());
  await first;
  await assert.rejects(second, /timed out/);
  assert.equal(calls.filter(r => r.method !== "GET").length, 1);
});

test("partial removal stops at the first failed item", async () => {
  store.set("appleMusicAccount", oldSession);
  const id = "p.own";
  let rows = [librarySong("i.a","11"), librarySong("i.b","12"), librarySong("i.c","13")];
  const calls = mockFetch(({url, method}) => {
    if (url.pathname.endsWith("/p.own")) return json({data:[libraryPlaylist(id,{canEdit:true,canDelete:true})]});
    if (method === "GET") return json({data:rows});
    if (url.searchParams.get("ids[library-songs]") !== "i.a") return json({}, 409);
    rows = rows.slice(1);
    return noContent();
  });
  await plugin.playlist({id});
  await assert.rejects(plugin.removeFromPlaylist({id,trackIds:["11","12","13"]}), /Some tracks were not removed/);
  assert.equal(calls.filter(c => c.method === "DELETE").length, 2);
});

test("sign-out cancels pending read and queued mutation", async () => {
  store.set("appleMusicAccount", oldSession);
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const calls = mockFetch(() => { started.resolve(); return pending.promise; });
  const id = "p.own";
  const edits = Promise.allSettled([plugin.renamePlaylist({id,name:"first"}), plugin.deletePlaylist({id})]);
  await started.promise;
  plugin.signOut();
  pending.resolve(json({data:[libraryPlaylist(id,{canEdit:true,canDelete:true})]}));
  assert.ok((await edits).every(result => result.status === "rejected"));
  assert.deepEqual(calls.map(c => c.method), ["GET"]);
});
