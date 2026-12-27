import { accountProfileName, error, fetchReplay, hasSession, onSessionReset, personalClient, publicCatalog } from "./account.mjs";
import { catalogStorefront } from "./catalog.mjs";
import { localizeBrowseJapaneseTitles, localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { fillTrackAlbums } from "./library.mjs";
import { artworkImages, artworkUrl, toItem, toTracks } from "./models.mjs";
import { pages } from "./pagination.mjs";
import { noteActive } from "./stats.mjs";

const stationId = /^[a-z0-9][a-z0-9._-]*$/i;
const hitsCurator = "1526756058"; // Apple Music Hits
const baseGenres = [
  ["14", "Pop"], ["21", "Rock"], ["18", "Hip-Hop/Rap"], ["11", "Jazz"], ["5", "Classical"],
  ["15", "R&B/Soul"], ["7", "Electronic"], ["20", "Alternative"], ["17", "Dance"],
  ["51", "K-Pop"], ["16", "Soundtrack"],
];
const cpopStorefronts = new Set(["cn", "tw", "hk", "sg"]);
const allKnownGenres = new Set(["1250", ...baseGenres.map(([id]) => id)]);
function storefrontGenres(storefront) {
  return new Map(cpopStorefronts.has(storefront) ? [["1250", "C-Pop"], ...baseGenres] : baseGenres);
}
const chartKinds = [
  { type: "songs", slot: "tracks", title: "Top Songs", style: "songs" },
  { type: "albums", slot: "albums", title: "Top Albums", style: "shelf" },
  { type: "playlists", slot: "playlists", title: "Top Playlists", style: "shelf" },
];
let personalStationId = "";
onSessionReset(() => {
  personalStationId = "";
});

function catalogItems(resources, type, storefront) {
  return (resources ?? [])
    .filter((item) => item?.type === type && item.id && item.attributes)
    .map((item) => toItem(item, storefront));
}

async function chartSections(storefront, limit, kinds = chartKinds, genre = "") {
  const types = kinds.map(({ type }) => type).join(",");
  const params = new URLSearchParams({ types, limit: String(limit) });
  if (genre) params.set("genre", genre);
  const body = await publicCatalog(`/v1/catalog/${storefront}/charts?${params}`);
  const sections = [];
  for (const { type, slot, title, style } of kinds) {
    const charts = body?.results?.[type] ?? [];
    const chart = charts.find((item) => item.chart === "most-played") ?? charts[0];
    const items = type === "songs" ? toTracks(chart?.data, storefront) : catalogItems(chart?.data, type, storefront);
    if (items.length) sections.push({
      title: host.t(title), style, [slot]: items,
      ...(limit < 100 && chart?.next ? { morePage: `charts/${genre || "all"}/${type}` } : {}),
    });
  }
  return sections;
}

export async function hotSearches() {
  const [section] = await chartSections(catalogStorefront(), 10, chartKinds.slice(0, 1));
  const words = new Map();
  for (const track of section?.tracks ?? []) {
    if (track.name && !words.has(track.name)) {
      words.set(track.name, { word: track.name, hint: track.artists.map(({ name }) => name).join(", ") });
    }
  }
  return [...words.values()];
}

async function fetchRecommendations(client, { maxSections = 4, maxShelfItems = 10 } = {}) {
  const body = await client.get("/v1/me/recommendations?limit=10");
  const sections = [];
  const stations = [];
  const seenTitles = new Set();
  const seenStations = new Set();
  for (const recommendation of body?.data ?? []) {
    const contents = recommendation.relationships?.contents?.data ?? [];
    for (const entry of contents) {
      if (entry?.type !== "stations") continue;
      const item = stationItem(entry, "Radio");
      if (item && !seenStations.has(item.id)) {
        seenStations.add(item.id);
        stations.push(stationMode(item));
      }
    }
    if (sections.length >= maxSections) continue;
    const albums = catalogItems(contents, "albums", client.storefront);
    const playlists = catalogItems(contents, "playlists", client.storefront);
    const tracks = toTracks(contents, client.storefront);
    const title = recommendation.attributes?.title?.stringForDisplay?.trim() || host.t("Recommended for You");
    if (seenTitles.has(title)) continue;
    if (albums.length || playlists.length) {
      const shelfAlbums = albums.slice(0, maxShelfItems);
      const remaining = Math.max(0, maxShelfItems - shelfAlbums.length);
      const shelfPlaylists = playlists.slice(0, remaining);
      sections.push({
        title,
        style: "shelf",
        ...(shelfAlbums.length ? { albums: shelfAlbums } : {}),
        ...(shelfPlaylists.length ? { playlists: shelfPlaylists } : {}),
      });
      seenTitles.add(title);
    } else if (tracks.length) {
      sections.push({
        title,
        style: "songs",
        tracks: tracks.slice(0, 12),
      });
      seenTitles.add(title);
    }
  }
  return { sections, stations };
}

async function recentTracks(client, limit) {
  const songs = [];
  const params = new URLSearchParams({ types: "songs,library-songs", limit: String(Math.min(limit, 30)) });
  for await (const page of pages(client.get, `/v1/me/recent/played/tracks?${params}`)) {
    songs.push(...(page.data ?? []));
    if (songs.length >= limit) break;
  }
  const tracks = toTracks(songs, client.storefront).slice(0, limit);
  await fillTrackAlbums(client, tracks);
  return tracks;
}

export async function recent() {
  if (!hasSession()) return [];
  const client = personalClient();
  const tracks = await recentTracks(client, 50);
  return localizeJapaneseTrackTitles(tracks, client.storefront);
}

function personalStationTitle(fallback) {
  const name = accountProfileName();
  if (!name) return fallback || host.t("Your Station");
  const template = host.t("{name}'s Station");
  return template.includes("{name}") ? template.replace("{name}", name) : `${name} ${template}`;
}

function stationItem(resource, fallbackName) {
  const attributes = resource?.attributes;
  if (resource?.type !== "stations" || typeof resource.id !== "string" || !stationId.test(resource.id)
      || !attributes || attributes.isLive) return null;
  const images = artworkImages(attributes.artwork);
  const rawName = attributes.name || host.t(fallbackName);
  return {
    id: resource.id,
    name: personalStationId && resource.id === personalStationId ? personalStationTitle(rawName) : rawName,
    imageUrl: artworkUrl(attributes.artwork),
    ...(images ? { images } : {}),
    description: attributes.editorialNotes?.short ?? "",
  };
}

async function ownStation(client) {
  const body = await client.get(`/v1/catalog/${client.storefront}/stations?filter%5Bidentity%5D=personal`).catch((err) => {
    if (err.code === "unavailable") return null;
    throw err;
  });
  for (const resource of body?.data ?? []) {
    const item = stationItem(resource, "Your Station");
    if (item) {
      personalStationId = item.id;
      return { ...item, name: personalStationTitle(item.name) };
    }
  }
  return null;
}

export async function songStation(id) {
  const client = personalClient();
  const body = await client.get(`/v1/catalog/${client.storefront}/songs/${id}/station`);
  return (body?.data ?? []).map((item) => stationItem(item, "Radio")).find(Boolean) ?? null;
}

export async function personalStation() {
  return hasSession() ? ownStation(personalClient()) : null;
}

function stationMode({ id, name, imageUrl, images, description }) {
  return {
    title: name, subtitle: description, imageUrl, ...(images ? { images } : {}), station: id,
  };
}

function mergeModes(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const mode of list ?? []) {
      const key = mode?.station ? `station:${mode.station}` : `title:${mode?.title ?? ""}`;
      if (!mode || seen.has(key)) continue;
      seen.add(key);
      out.push(mode);
    }
  }
  return out;
}

async function fetchStationGenres(storefront) {
  const body = await publicCatalog(`/v1/catalog/${storefront}/station-genres?limit=25`).catch(() => null);
  return (body?.data ?? [])
    .filter((item) => item?.type === "station-genres" && /^\d+$/.test(item.id) && item.attributes?.name?.trim())
    .map((item) => ({ id: item.id, name: item.attributes.name.trim() }));
}

async function genreStationModes(storefront, genreId, limit = 25) {
  const body = await publicCatalog(`/v1/catalog/${storefront}/station-genres/${genreId}/stations?limit=${limit}`).catch(() => null);
  return (body?.data ?? [])
    .map((resource) => stationItem(resource, "Radio"))
    .filter(Boolean)
    .map(stationMode);
}

async function supplementalStationModes(storefront, needed) {
  if (needed <= 0) return [];
  const genres = await fetchStationGenres(storefront);
  if (!genres.length) return [];
  const preferred = genres.find((g) => /pop|流行|hits|热歌/i.test(g.name)) ?? genres[0];
  return (await genreStationModes(storefront, preferred.id, Math.max(needed + 2, 10))).slice(0, needed);
}

async function stationModes(client) {
  const [own, history] = await Promise.allSettled([
    ownStation(client),
    client.get("/v1/me/recent/radio-stations?limit=10"),
  ]);
  if (own.status === "rejected" && history.status === "rejected") throw own.reason;

  const items = new Map();
  if (own.value) items.set(own.value.id, own.value);
  for (const resource of history.value?.data ?? []) {
    const item = stationItem(resource, "Radio");
    if (item && !items.has(item.id)) items.set(item.id, item);
  }
  return [...items.values()].map(stationMode);
}

async function recentlyAddedHome(client, limit = 10) {
  const capped = Math.min(Math.max(1, Number(limit) || 10), 10);
  try {
    const body = await client.get(`/v1/me/library/recently-added?limit=${capped}`);
    const albums = [];
    const playlists = [];
    const tracks = [];
    const seen = new Set();
    for (const entry of body?.data ?? []) {
      if (!entry?.id || !entry.attributes || seen.has(entry.id)) continue;
      if (entry.type === "albums" || entry.type === "library-albums") {
        if (albums.length + playlists.length < limit) {
          seen.add(entry.id);
          albums.push(toItem(entry, client.storefront));
        }
      } else if (entry.type === "playlists" || entry.type === "library-playlists") {
        if (albums.length + playlists.length < limit) {
          seen.add(entry.id);
          playlists.push(toItem(entry, client.storefront));
        }
      } else if (entry.type === "songs" || entry.type === "library-songs") {
        seen.add(entry.id);
        tracks.push(...toTracks([entry], client.storefront));
      }
    }
    if (albums.length || playlists.length) {
      return {
        title: host.t("Recently Added"),
        style: "shelf",
        ...(albums.length ? { albums } : {}),
        ...(playlists.length ? { playlists } : {}),
      };
    }
    if (tracks.length) {
      return { title: host.t("Recently Added"), style: "songs", tracks: tracks.slice(0, limit) };
    }
    return null;
  } catch (err) {
    if (err?.code === "unavailable") return null;
    throw err;
  }
}

async function fetchHeavyRotation(client) {
  try {
    const body = await client.get("/v1/me/history/heavy-rotation?limit=10");
    return body?.data ?? [];
  } catch (err) {
    if (err?.code === "unavailable") return [];
    throw err;
  }
}

async function heavyRotationHome(client) {
  const entries = await fetchHeavyRotation(client);
  const albums = [];
  const playlists = [];
  const stations = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry?.id || !entry.attributes || seen.has(entry.id)) continue;
    if (entry.type === "albums" || entry.type === "library-albums") {
      if (albums.length + playlists.length < 10) {
        seen.add(entry.id);
        albums.push(toItem(entry, client.storefront));
      }
    } else if (entry.type === "playlists" || entry.type === "library-playlists") {
      if (albums.length + playlists.length < 10) {
        seen.add(entry.id);
        playlists.push(toItem(entry, client.storefront));
      }
    } else if (entry.type === "stations") {
      const station = stationItem(entry, "Radio");
      if (station) {
        seen.add(entry.id);
        stations.push(stationMode(station));
      }
    }
  }
  const shelf = albums.length || playlists.length
    ? {
        title: host.t("Heavy Rotation"),
        style: "shelf",
        ...(albums.length ? { albums } : {}),
        ...(playlists.length ? { playlists } : {}),
      }
    : null;
  return { shelf, stations };
}

export async function station({ id, seed = "" } = {}) {
  if (typeof id !== "string" || !stationId.test(id)) {
    throw error("unavailable", "This Apple Music item is unavailable.");
  }
  const client = personalClient();
  // Apple advances the station by ID. The host supplies its last song as a seed.
  const body = await client.post(`/v1/me/stations/next-tracks/${id}?limit=10`);
  const songs = toTracks(body?.data, client.storefront);
  const seen = new Set([seed]);
  const tracks = [];
  for (const track of songs) {
    if (!track.id || track.unavailable || seen.has(track.id)) continue;
    seen.add(track.id);
    tracks.push(track);
  }
  await localizeJapaneseTrackTitles(tracks, client.storefront);
  return { tracks, more: tracks.length > 0 };
}

export async function home() {
  noteActive();
  const storefront = catalogStorefront();
  const client = hasSession() ? personalClient() : null;
  const [charts, recommendations, history, radio, rotation, recentlyAdded] = await Promise.allSettled([
    chartSections(storefront, 12),
    client ? fetchRecommendations(client, { maxSections: 4, maxShelfItems: 10 }) : { sections: [], stations: [] },
    client ? recentTracks(client, 12) : [],
    client ? stationModes(client) : [],
    client ? heavyRotationHome(client) : { shelf: null, stations: [] },
    client ? recentlyAddedHome(client, 10) : null,
  ]);
  const sections = [];
  let modes = mergeModes(
    radio.value,
    recommendations.value?.stations,
    rotation.value?.stations,
  ).slice(0, 8);
  if (client && modes.length > 0 && modes.length < 8) {
    const extra = await supplementalStationModes(storefront, 8 - modes.length).catch(() => []);
    modes = mergeModes(modes, extra).slice(0, 8);
  }
  if (modes.length === 1 && history.value?.length) {
    modes.push({
      title: host.t("Recently Played"),
      note: "Apple Music",
      tracks: history.value.slice(0, 12),
    });
  }
  if (modes.length) sections.push({ style: "modes", modes });
  if (history.value?.length) {
    sections.push({ title: host.t("Recently Played"), style: "songs", tracks: history.value.slice(0, 12) });
  }
  if (recentlyAdded.value) sections.push(recentlyAdded.value);
  if (rotation.value?.shelf) sections.push(rotation.value.shelf);
  sections.push(...(recommendations.value?.sections ?? []), ...(charts.value ?? []));
  if (!sections.length && charts.status === "rejected") throw charts.reason;
  return localizeBrowseJapaneseTitles({ title: "Apple Music", sections }, storefront);
}

export async function browse({ page = "" } = {}) {
  const signedIn = hasSession();
  const legacyFavorite = /^favorites(?:[:/]([1-9]\d*))?$/.test(page);
  const legacyLibrary = /^library(?:\/.*)?$/.test(page);
  const radioView = /^radio(?:\/(\d+))?$/.exec(page);
  const charts = /^charts(?:\/(all|\d+)(?:\/(songs|albums|playlists))?)?$/.exec(page);
  const active = (legacyFavorite || legacyLibrary) ? "" : radioView ? "radio" : charts ? "charts" : page;
  if ((active === "radio" || active === "replay") && !signedIn) {
    throw error("signIn", "Sign in to browse your Apple Music library.");
  }
  const pages = [["", "Discover"], ["charts", "Charts"]];
  if (signedIn) pages.push(["radio", "Radio"], ["replay", "Replay"]);
  const tabs = pages.map(([id, title]) => ({ title: host.t(title), page: id, selected: id === active }));
  const tab = tabs.find((item) => item.selected);
  if (!tab) throw error("unsupported", "This Apple Music page is unavailable.");
  noteActive();

  if (active === "replay") {
    const client = personalClient();
    const replay = await fetchReplay(client);
    const prefix = replay?.year ? `${replay.year} ` : "";
    const sections = [];
    if (replay?.tracks.length) {
      sections.push({ title: `${prefix}${host.t("Most Played Songs")}`, style: "songs", tracks: replay.tracks });
    }
    if (replay?.albums.length) {
      sections.push({ title: `${prefix}${host.t("Most Played Albums")}`, style: "shelf", albums: replay.albums });
    }
    if (replay?.artists.length) {
      sections.push({ title: `${prefix}${host.t("Most Played Artists")}`, style: "shelf", artists: replay.artists.map(({ artist }) => artist) });
    }
    return localizeBrowseJapaneseTitles({ title: tab.title, subtitle: replay?.year || "", sections, tabs }, client.storefront);
  }

  const storefront = catalogStorefront();
  let sections;
  let filters;
  if (radioView) {
    const client = personalClient();
    const requestedGenre = radioView[1] || "";
    let genres = [];
    let activeGenre = "";
    let modes = [];
    if (requestedGenre) {
      const [genreList, genreStations] = await Promise.all([
        fetchStationGenres(storefront),
        genreStationModes(storefront, requestedGenre, 25),
      ]);
      genres = genreList;
      if (genres.some((g) => g.id === requestedGenre)) {
        activeGenre = requestedGenre;
        modes = genreStations;
      }
    }
    if (!activeGenre) {
      const [genreRes, base, rec, heavy] = await Promise.allSettled([
        genres.length ? genres : fetchStationGenres(storefront),
        stationModes(client),
        fetchRecommendations(client, { maxSections: 0 }),
        heavyRotationHome(client),
      ]);
      if (genreRes.status === "fulfilled") genres = genreRes.value;
      if (base.status === "rejected" && rec.status === "rejected" && heavy.status === "rejected") throw base.reason;
      modes = mergeModes(base.value, rec.value?.stations, heavy.value?.stations);
    }
    sections = modes.length ? [{ style: "modes", modes }] : [];
    if (genres.length) {
      filters = [[
        { title: host.t("Recommended for You"), page: "radio", selected: !activeGenre },
        ...genres.map((g) => ({ title: g.name, page: `radio/${g.id}`, selected: activeGenre === g.id })),
      ]];
    }
  } else if (charts) {
    const [, rawGenre, type] = charts;
    let genre = rawGenre && rawGenre !== "all" ? rawGenre : "";
    const available = storefrontGenres(storefront);
    if (genre && !available.has(genre)) {
      if (allKnownGenres.has(genre)) genre = "";
      else throw error("unsupported", "This Apple Music page is unavailable.");
    }
    const kinds = type ? chartKinds.filter((kind) => kind.type === type) : chartKinds;
    sections = await chartSections(storefront, type ? 100 : 24, kinds, genre);
    filters = [[
      { title: host.t("All Genres"), page: "charts", selected: !genre },
      ...[...available].map(([key, title]) => ({ title: host.t(title), page: `charts/${key}`, selected: genre === key })),
    ]];
  } else {
    const [editorial, popular] = await Promise.allSettled([
      publicCatalog(`/v1/catalog/${storefront}/apple-curators/${hitsCurator}/playlists?limit=24`),
      chartSections(storefront, 24, chartKinds.slice(1)),
    ]);
    const playlists = catalogItems(editorial.value?.data, "playlists", storefront);
    sections = playlists.length ? [{ title: host.t("Editorial Playlists"), style: "shelf", playlists }] : [];
    sections.push(...(popular.value ?? []));
    if (!sections.length && popular.status === "rejected") throw popular.reason;
  }
  return localizeBrowseJapaneseTitles({ title: tab.title, subtitle: charts ? storefront.toUpperCase() : "", sections, tabs, filters }, storefront);
}
