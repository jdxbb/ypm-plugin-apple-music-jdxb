import { accountProfileName, appleApiLanguage, error, fetchReplay, fetchReplayPeriods, hasSession, onSessionReset, personalClient, publicCatalog } from "./account.mjs";
import { preferAlbumResource, sameAlbumRelease } from "./album-dedupe.mjs";
import { catalogStorefront, parseCatalogId } from "./catalog.mjs";
import { homeAlbumEvidence, localizeBrowseJapaneseTitles, localizeJapaneseTrackTitles } from "./jp-titles.mjs";
import { fillTrackAlbums, libraryPath, libraryPlaylists } from "./library.mjs";
import { artworkImages, artworkUrl, toItem, toTracks } from "./models.mjs";
import { pages } from "./pagination.mjs";
import { categoryStations, isRadioCategory, radioDirectory, radioFilters } from "./radio.mjs";
import { noteActive } from "./stats.mjs";
import { notifyPlatformOnce } from "./lossless-bundle.mjs";

const stationId = /^[a-z0-9][a-z0-9._-]*$/i;
const hitsCurator = "1526756058"; // Apple Music Hits
const cpopCurator = "1479949880"; // Apple Music C-Pop
const cantopopCurator = "1019398918"; // Apple Music Cantopop (unavailable in TW)
const japaneseCurator = "1526867872"; // Apple Music Japanese Music
const animeCurator = "982302294"; // Apple Music Anime
const chillCurator = "1558256251"; // Apple Music Chill
const focusCurator = "1558257095"; // Apple Music Focus
const sleepCurator = "1558257257"; // Apple Music Sleep
const fitnessCurator = "1558256909"; // Apple Music Fitness
const feelGoodCurator = "1558256919"; // Apple Music Feel Good
const sadCurator = "1558256865"; // Apple Music Sad
const romanceCurator = "1558257331"; // Apple Music Love / Romance
const commuteCurator = "1558257238"; // Apple Music Commute
const partyCurator = "1558257035"; // Apple Music Party
const gamingCurator = "1558257191"; // Apple Music Gaming
const motivationCurator = "1558257146"; // Apple Music Motivation
const decades2010sCurator = "1526866702"; // Apple Music 2010s
const decades2000sCurator = "1526866635"; // Apple Music 2000s
const decades90sCurator = "1526866514"; // Apple Music 90s
const decades80sCurator = "1526866189"; // Apple Music 80s
const decades70sCurator = "1526866261"; // Apple Music 70s
const indieCurator = "976439541"; // Apple Music Indie
const electronicCurator = "976439536"; // Apple Music Electronic
const classicRockCurator = "976439531"; // Apple Music Classic Rock
const danceCurator = "976439535"; // Apple Music Dance
const metalCurator = "976439543"; // Apple Music Metal
const oldiesCurator = "976439547"; // Apple Music Oldies
const latinPopCurator = "976439549"; // Apple Music Pop Latino

// Verified 200 OK across CN/US/JP/TW (Cantopop excluded in TW where Apple returns 404).
const discoverCurators = [
  { id: cpopCurator, title: "C-Pop", group: "regions" },
  { id: cantopopCurator, title: "Cantopop", group: "regions", excludeStorefronts: new Set(["tw"]) },
  { id: japaneseCurator, title: "Japanese Music", group: "regions" },
  { id: animeCurator, title: "Anime", group: "regions" },
  { id: latinPopCurator, title: "Latin Pop", group: "regions" },
  { id: chillCurator, title: "Chill", group: "moods" },
  { id: focusCurator, title: "Focus", group: "moods" },
  { id: sleepCurator, title: "Sleep", group: "moods" },
  { id: fitnessCurator, title: "Fitness", group: "moods" },
  { id: feelGoodCurator, title: "Feel Good", group: "moods" },
  { id: sadCurator, title: "Sad", group: "moods" },
  { id: romanceCurator, title: "Romance", group: "moods" },
  { id: commuteCurator, title: "Commute", group: "moods" },
  { id: partyCurator, title: "Party", group: "moods" },
  { id: gamingCurator, title: "Gaming", group: "moods" },
  { id: motivationCurator, title: "Motivation", group: "moods" },
  { id: decades2010sCurator, title: "2010s", group: "decades" },
  { id: decades2000sCurator, title: "2000s", group: "decades" },
  { id: decades90sCurator, title: "90s", group: "decades" },
  { id: decades80sCurator, title: "80s", group: "decades" },
  { id: decades70sCurator, title: "70s", group: "decades" },
  { id: hitsCurator, title: "Hits", group: "genres" },
  { id: indieCurator, title: "Indie", group: "genres" },
  { id: electronicCurator, title: "Electronic", group: "genres" },
  { id: classicRockCurator, title: "Classic Rock", group: "genres" },
  { id: danceCurator, title: "Dance", group: "genres" },
  { id: metalCurator, title: "Metal", group: "genres" },
  { id: oldiesCurator, title: "Oldies", group: "genres" },
];
const discoverCuratorById = new Map(discoverCurators.map((entry) => [entry.id, entry]));

const baseGenres = [
  ["14", "Pop"], ["21", "Rock"], ["18", "Hip-Hop/Rap"], ["11", "Jazz"], ["5", "Classical"],
  ["15", "R&B/Soul"], ["7", "Electronic"], ["20", "Alternative"], ["17", "Dance"],
  ["51", "K-Pop"], ["16", "Soundtrack"],
];
const cpopStorefronts = new Set(["cn", "tw", "hk", "sg"]);
const jpopStorefronts = new Set(["jp", "tw"]);
const animeChartStorefronts = new Set(["jp"]);
const allKnownGenres = new Set(["1250", "27", "29", ...baseGenres.map(([id]) => id)]);
function storefrontGenres(storefront) {
  const entries = [];
  if (cpopStorefronts.has(storefront)) entries.push(["1250", "C-Pop"]);
  if (jpopStorefronts.has(storefront)) entries.push(["27", "J-Pop"]);
  if (animeChartStorefronts.has(storefront)) entries.push(["29", "Anime"]);
  entries.push(...baseGenres);
  return new Map(entries);
}
const chartKinds = [
  { type: "songs", slot: "tracks", title: "Top Songs", style: "songs" },
  { type: "albums", slot: "albums", title: "Top Albums", style: "shelf" },
  { type: "playlists", slot: "playlists", title: "Top Playlists", style: "shelf" },
];
const personalMixPattern = /\b(?:mix|favorites|new music|get up|chill|heavy rotation)\b|精选|最爱|新音乐|活力|放松|重度|每周/i;
const replayPlaylistPattern = /(?:^(?:apple\s+music\s+)?replay(?:\s*[:：\-']|\s*’|\s+\d{2,4}|\s+mix|\s+all\s+time|\s*$)|(?:音乐|音樂)回[忆憶]|年度回[顾顧]|リプレイ)/i;
let personalStationId = "";
let replayPeriodsCache = null;
onSessionReset(() => {
  personalStationId = "";
  replayPeriodsCache = null;
});

function availableDiscoverCurators(storefront) {
  return discoverCurators.filter((entry) => !entry.excludeStorefronts?.has(storefront));
}

function featuredDiscoverPlan(storefront) {
  if (cpopStorefronts.has(storefront)) {
    return [
      { id: cpopCurator, title: "C-Pop" },
      { id: hitsCurator, title: "Editorial Playlists" },
      { id: chillCurator, title: "Chill" },
      { id: focusCurator, title: "Focus" },
    ];
  }
  if (storefront === "jp") {
    return [
      { id: japaneseCurator, title: "Japanese Music" },
      { id: animeCurator, title: "Anime" },
      { id: hitsCurator, title: "Editorial Playlists" },
      { id: chillCurator, title: "Chill" },
    ];
  }
  return [
    { id: hitsCurator, title: "Editorial Playlists" },
    { id: indieCurator, title: "Indie" },
    { id: chillCurator, title: "Chill" },
    { id: focusCurator, title: "Focus" },
  ];
}

function primaryDiscoverChipIds(storefront) {
  if (cpopStorefronts.has(storefront)) {
    return storefront === "tw"
      ? [cpopCurator, hitsCurator, japaneseCurator, animeCurator, chillCurator, focusCurator, indieCurator]
      : [cpopCurator, cantopopCurator, hitsCurator, japaneseCurator, animeCurator, chillCurator, focusCurator];
  }
  if (storefront === "jp") {
    return [japaneseCurator, animeCurator, hitsCurator, cpopCurator, chillCurator, focusCurator, indieCurator];
  }
  return [hitsCurator, indieCurator, electronicCurator, classicRockCurator, chillCurator, focusCurator, japaneseCurator];
}

function buildDiscoverFilters(storefront, activeCuratorId) {
  const available = availableDiscoverCurators(storefront);
  const byId = new Map(available.map((entry) => [entry.id, entry]));
  const primary = primaryDiscoverChipIds(storefront).map((id) => byId.get(id)).filter(Boolean);
  const groupDefs = [
    ["moods", "Moods"],
    ["decades", "Decades"],
    ["regions", "Regions"],
    ["genres", "Genres"],
  ];
  const groups = groupDefs
    .map(([key, title]) => ({
      title: host.t(title),
      options: available
        .filter((entry) => entry.group === key)
        .map((entry) => ({
          title: host.t(entry.title),
          page: `discover/${entry.id}`,
          selected: activeCuratorId === entry.id,
        })),
    }))
    .filter((group) => group.options.length > 0);
  return [[
    { title: host.t("Featured"), page: "", selected: !activeCuratorId },
    ...primary.map((entry) => ({
      title: host.t(entry.title),
      page: `discover/${entry.id}`,
      selected: activeCuratorId === entry.id,
    })),
    ...(groups.length ? [{ title: host.t("More Categories"), page: "", selected: false, groups }] : []),
  ]];
}

function catalogItems(resources, type, storefront) {
  return (resources ?? [])
    .filter((item) => item?.type === type && item.id && item.attributes)
    .map((item) => toItem(item, storefront));
}

const editorialSkipTitle = /(?:daily\s+top\s*100|每周热门\s*100|每日\s*top\s*100|デイリートップ\s*100|city\s+charts|城市排行榜|都市別|coming\s+soon|即将发布|即將推出|まもなくリリース|recent\s+releases|新近发布|近期推出|最新リリース|spatial\s+audio|空间音频|空間音訊|空間オーディオ)/i;
const editorialChartItemPattern = /^(?:top\s*25\b|daily\s+top\s*100\b|top\s*100\s*[:：]|每周热门\s*100|每日\s*top\s*100)/i;

function isPlayableEditorialAlbum(resource) {
  const attrs = resource?.attributes;
  if (!attrs) return false;
  if (attrs.isPrerelease === true) return false;
  if (typeof attrs.availableTrackCount === "number" && attrs.availableTrackCount <= 0) return false;
  if (Array.isArray(attrs.audioTraits) && attrs.audioTraits.length === 0) return false;
  return true;
}

// The annual charts and other year-end features share the same editorial feed.
// Only the chart playlists move to Charts, regardless of the localized title.
let annualChartsCache;
async function fetchEditorialSections(storefront, { chartsOnly = false } = {}) {
  const language = appleApiLanguage();
  const key = storefront + "/" + language;
  if (chartsOnly && annualChartsCache?.key === key && Date.now() - annualChartsCache.at < 10 * 60 * 1000) {
    return annualChartsCache.sections;
  }
  const params = new URLSearchParams({
    platform: "web",
    l: language,
    name: "music",
    "format[resources]": "map",
  });
  const body = await publicCatalog(`/v1/editorial/${storefront}/groupings?${params}`,
    chartsOnly ? { signal: AbortSignal.timeout(3500) } : {});
  const resources = body?.resources;
  if (!resources || typeof resources !== "object") return [];
  const rootRef = body?.data?.[0];
  const root = (rootRef?.type && rootRef?.id ? resources[rootRef.type]?.[rootRef.id] : null) ?? rootRef;
  const firstTabRef = root?.relationships?.tabs?.data?.[0];
  const firstTab = (firstTabRef?.type && firstTabRef?.id ? resources[firstTabRef.type]?.[firstTabRef.id] : null) ?? firstTabRef;
  const childRefs = firstTab?.relationships?.children?.data ?? [];
  const nodes = childRefs.map(ch => resources[ch?.type]?.[ch?.id] ?? ch);
  const annual = nodes.find(node => /20\d{2}/.test(node.attributes?.name)
    && node.relationships?.contents?.data?.some(ref =>
      ref.type === "playlists" && resources.playlists?.[ref.id]?.attributes?.isChart));
  const annualLists = (annual?.relationships.contents.data ?? [])
    .filter(ref => ref.type === "playlists")
    .map(ref => resources.playlists[ref.id]);
  const annualSections = annual ? [{
    title: annual.attributes.name.trim(),
    style: "shelf",
    playlists: catalogItems(annualLists, "playlists", storefront).slice(0, 10),
  }] : [];
  annualChartsCache = { key, at: Date.now(), sections: annualSections };
  if (chartsOnly) return annualSections;

  const maxSections = 9;
  const sections = [];
  const deferred = [];
  const seenTitles = new Set();
  const seenSongs = new Set();
  const seenAlbums = new Set();
  const seenPlaylists = new Set(annualLists.map(item => item?.id));

  for (const node of nodes) {
    if (sections.length + deferred.length >= maxSections) break;
    if (node === annual) continue;
    const kind = String(node?.attributes?.editorialElementKind ?? "");
    if (kind === "316" || kind === "322" || kind === "391") continue;
    const title = node?.attributes?.name?.trim();
    if (!title || seenTitles.has(title) || editorialSkipTitle.test(title)) continue;
    const refs = node?.relationships?.contents?.data ?? [];
    if (!refs.length) continue;

    const resolved = [];
    for (const ref of refs) {
      const item = ref?.type && ref?.id ? resources[ref.type]?.[ref.id] : null;
      if (item?.id && item?.attributes) resolved.push(item);
    }
    if (!resolved.length) continue;

    const rawSongs = resolved.filter((item) => item.type === "songs");
    const rawAlbums = resolved.filter((item) => item.type === "albums");
    const rawPlaylists = resolved.filter((item) => item.type === "playlists");

    if (kind === "327" || (rawSongs.length > 0 && rawAlbums.length === 0 && rawPlaylists.length === 0)) {
      const freshSongs = rawSongs.filter((song) => !seenSongs.has(song.id));
      const tracks = toTracks(freshSongs, storefront).slice(0, 12);
      if (!tracks.length) continue;
      for (const song of freshSongs.slice(0, tracks.length)) seenSongs.add(song.id);
      sections.push({ title, style: "songs", tracks });
      seenTitles.add(title);
      continue;
    }

    if (rawAlbums.length === 0 && rawPlaylists.length === 0) continue;
    if (rawAlbums.length > 0 && rawPlaylists.length === 0) {
      const prereleaseCount = rawAlbums.filter((a) => a.attributes?.isPrerelease === true).length;
      if (prereleaseCount > rawAlbums.length / 2) continue;
    }
    if (rawAlbums.length === 0 && rawPlaylists.length > 0
        && rawPlaylists.every((p) => editorialChartItemPattern.test(p.attributes?.name ?? ""))) {
      continue;
    }

    const albums = [];
    const playlists = [];
    const pickedAlbumIds = [];
    const pickedPlaylistIds = [];
    for (const item of resolved) {
      if (albums.length + playlists.length >= 10) break;
      if (item.type === "albums") {
        if (seenAlbums.has(item.id) || !isPlayableEditorialAlbum(item)) continue;
        pickedAlbumIds.push(item.id);
        albums.push(toItem(item, storefront));
      } else if (item.type === "playlists") {
        if (seenPlaylists.has(item.id)) continue;
        pickedPlaylistIds.push(item.id);
        playlists.push(toItem(item, storefront));
      }
    }
    if (!albums.length && !playlists.length) continue;
    for (const id of pickedAlbumIds) seenAlbums.add(id);
    for (const id of pickedPlaylistIds) seenPlaylists.add(id);
    const built = {
      title,
      style: "shelf",
      ...(albums.length ? { albums } : {}),
      ...(playlists.length ? { playlists } : {}),
    };
    // Demote compact/short Hero-banner companion spotlights (e.g. a 5-album guest pick shelf right below
    // the skipped Hero carousel) so shelves like New This Week lead the Discover page.
    const isLeadingSpotlight = sections.length === 0 && (
      node?.attributes?.displayStyle === "compact"
      || (rawAlbums.length > 0 && rawPlaylists.length === 0 && rawAlbums.length <= 6 && rawAlbums.length >= 4)
    );
    if (isLeadingSpotlight) deferred.push(built);
    else sections.push(built);
    seenTitles.add(title);
  }
  return [...sections, ...deferred].slice(0, maxSections);
}

export async function fetchCuratorPlaylists(storefront, curatorId, limit = 10, { timeoutMs = 3500, maxPages = 6 } = {}) {
  const pageSize = Math.min(limit, 25);
  const items = [];
  const seen = new Set();
  const seenUrls = new Set();
  let next = `/v1/catalog/${storefront}/apple-curators/${curatorId}/playlists?limit=${pageSize}`;
  const budget = Number.isFinite(timeoutMs) ? Math.max(1, timeoutMs) : 3500;
  const deadline = Date.now() + budget;
  while (next && items.length < limit && seenUrls.size < maxPages) {
    const remaining = deadline - Date.now();
    if (remaining <= 200) break;
    if (seenUrls.has(next)) break;
    seenUrls.add(next);
    const signal = typeof AbortSignal?.timeout === "function"
      ? AbortSignal.timeout(Math.max(1, Math.min(15_000, remaining)))
      : undefined;
    const body = await publicCatalog(next, signal ? { signal } : {}).catch(() => null);
    if (!body) break;
    const pageItems = catalogItems(body?.data, "playlists", storefront);
    if (!pageItems.length) break;
    for (const pl of pageItems) {
      if (!pl.id || seen.has(pl.id)) continue;
      seen.add(pl.id);
      items.push(pl);
      if (items.length >= limit) break;
    }
    const rawNext = typeof body?.next === "string" ? body.next : "";
    if (!rawNext) {
      next = "";
    } else if (!/[?&]limit=/.test(rawNext)) {
      const want = Math.min(Math.max(limit - items.length, 1), 25);
      next = `${rawNext}${rawNext.includes("?") ? "&" : "?"}limit=${want}`;
    } else {
      next = rawNext;
    }
  }
  return items;
}

async function chartSections(storefront, limit, kinds = chartKinds, genre = "", { allowMore = true } = {}) {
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
      ...(allowMore && limit <= 100 && chart?.next ? { morePage: `charts/${genre || "all"}/${type}` } : {}),
    });
  }
  return sections;
}

async function editorialChartSections(storefront) {
  const body = await publicCatalog(
    `/v1/catalog/${storefront}/charts?types=playlists&with=dailyGlobalTopCharts,cityCharts&limit=10`,
  ).catch(() => null);
  const results = body?.results;
  if (!results) return { topCards: null, moreGlobalShelf: null, cityShelf: null };

  const dailyChart = results.dailyGlobalTopCharts?.[0];
  const allDaily = (dailyChart?.data ?? [])
    .filter((item) => item?.type === "playlists" && item.id && item.attributes);
  const dailyRaw = allDaily.slice(0, 4);
  const dailyOverflow = catalogItems(allDaily.slice(4, 14), "playlists", storefront);
  let topCards = null;
  if (dailyRaw.length) {
    const ids = dailyRaw.map((item) => item.id).join(",");
    const hydrated = await publicCatalog(
      `/v1/catalog/${storefront}/playlists?ids=${encodeURIComponent(ids)}&include=tracks`,
    ).catch(() => null);
    const byId = new Map((hydrated?.data ?? []).filter((item) => item?.type === "playlists" && item.id).map((item) => [item.id, item]));
    const cards = [];
    for (const raw of dailyRaw) {
      const full = byId.get(raw.id) ?? raw;
      const item = toItem(full, storefront);
      const preview = toTracks((full.relationships?.tracks?.data ?? []).slice(0, 3), storefront);
      if (preview.length) item.tracks = preview;
      cards.push(item);
    }
    if (cards.length) {
      topCards = {
        title: dailyChart?.name?.trim() || host.t("Daily Top 100"),
        style: "charts",
        playlists: cards,
      };
    }
  }

  const moreGlobalShelf = dailyOverflow.length
    ? {
        title: host.t("More Global Top 100"),
        style: "shelf",
        playlists: dailyOverflow,
      }
    : null;

  const cityChart = results.cityCharts?.[0];
  const cityItems = catalogItems(cityChart?.data, "playlists", storefront);
  const cityShelf = cityItems.length
    ? {
        title: cityChart?.name?.trim() || host.t("City Charts"),
        style: "shelf",
        playlists: cityItems,
      }
    : null;

  return { topCards, moreGlobalShelf, cityShelf };
}

export async function hotSearches() {
  void notifyPlatformOnce();
  const [section] = await chartSections(catalogStorefront(), 10, chartKinds.slice(0, 1));
  await localizeJapaneseTrackTitles(section?.tracks ?? [], catalogStorefront());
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
  const playlists = [];
  const seenTitles = new Set();
  const seenStations = new Set();
  const seenPlaylists = new Set();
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
    const recPlaylists = [
      ...catalogItems(contents, "playlists", client.storefront),
      ...catalogItems(contents, "library-playlists", client.storefront),
    ];
    for (const pl of recPlaylists) {
      if (pl.id && !seenPlaylists.has(pl.id)) {
        seenPlaylists.add(pl.id);
        playlists.push(pl);
      }
    }
    if (sections.length >= maxSections) continue;
    const albums = catalogItems(contents, "albums", client.storefront);
    const tracks = toTracks(contents, client.storefront);
    const title = recommendation.attributes?.title?.stringForDisplay?.trim() || host.t("Recommended for You");
    if (seenTitles.has(title)) continue;
    if (albums.length || recPlaylists.length) {
      const shelfAlbums = albums.slice(0, maxShelfItems);
      const remaining = Math.max(0, maxShelfItems - shelfAlbums.length);
      const shelfPlaylists = recPlaylists.slice(0, remaining);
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
  return { sections, stations, playlists };
}

function pickDistinctCoverTracks(tracks, limit = 3) {
  const chosen = [];
  const seenCovers = new Set();
  for (const track of tracks ?? []) {
    if (!track?.album?.imageUrl || seenCovers.has(track.album.imageUrl)) continue;
    seenCovers.add(track.album.imageUrl);
    chosen.push(track);
    if (chosen.length >= limit) break;
  }
  return chosen;
}

async function buildPlaylistHeroMode(client, playlist) {
  if (!playlist?.id || !playlist.name) return null;
  const parsed = parseCatalogId(playlist.id, "playlists");
  const trackPath = parsed
    ? `/v1/catalog/${parsed.storefront}/playlists/${parsed.id}/tracks?limit=8`
    : /^p\.[\w.-]+$/.test(playlist.id)
      ? `${libraryPath}/playlists/${playlist.id}/tracks?limit=8&include=catalog`
      : "";
  let previewTracks = [];
  if (trackPath) {
    const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(2200) : undefined;
    // Use signed-in client.get so private personal mixes (pl.pm-*) can load tracks with media-user-token.
    const body = await (client ? client.get(trackPath, { signal }) : publicCatalog(trackPath, { signal })).catch(() => null);
    const songs = toTracks(body?.data, parsed?.storefront ?? client.storefront, 600);
    previewTracks = pickDistinctCoverTracks(songs, 3);
  }
  return {
    title: playlist.name,
    subtitle: playlist.subtitle || playlist.owner || host.t("Recommended Mix"),
    note: host.t("Recommended Mix"),
    ...(playlist.imageUrl ? { imageUrl: playlist.imageUrl } : {}),
    ...(playlist.images ? { images: playlist.images } : {}),
    playlist: playlist.id,
    ...(previewTracks.length ? { tracks: previewTracks } : {}),
  };
}

function replayPlaylistYear(name) {
  const full = /(?:19|20)\d{2}/.exec(name);
  if (full) return Number(full[0]);
  const short = /(?:replay\s*['’]|['’])(\d{2})\b/i.exec(name);
  return short ? 2000 + Number(short[1]) : 0;
}

function pickReplayPlaylists(libraryEntries, recommendedPlaylists, storefront, officialPlaylists = []) {
  const matched = [];
  const seenIds = new Set();
  const seenNames = new Set();
  const consider = (item, force = false) => {
    const name = item?.name?.trim();
    if (!item?.id || !name) return;
    if (!force && !replayPlaylistPattern.test(name)) return;
    const norm = name.toLowerCase();
    if (seenIds.has(item.id) || seenNames.has(norm)) return;
    seenIds.add(item.id);
    seenNames.add(norm);
    matched.push({ item, year: replayPlaylistYear(name), official: force });
  };
  for (const item of officialPlaylists ?? []) {
    consider(item, true);
  }
  for (const entry of libraryEntries ?? []) {
    if (entry?.type !== "library-playlists" || !entry.id || !entry.attributes?.name) continue;
    consider(toItem(entry, storefront));
  }
  for (const item of recommendedPlaylists ?? []) {
    consider(item);
  }
  matched.sort((a, b) => (Number(b.official) - Number(a.official)) || (b.year - a.year) || a.item.name.localeCompare(b.item.name));
  return matched.slice(0, 10).map(({ item }) => item);
}

async function loadReplayPeriods(client) {
  if (replayPeriodsCache && replayPeriodsCache.id === client.id && Date.now() - replayPeriodsCache.at < 10 * 60 * 1000) {
    return replayPeriodsCache.data;
  }
  const data = await fetchReplayPeriods(client).catch(() => ({ years: [], hasAllTime: false }));
  client.check();
  if (data.years.length || data.hasAllTime) {
    replayPeriodsCache = { id: client.id, at: Date.now(), data };
  }
  return data;
}

async function recentTracks(client, limit, { localize = true } = {}) {
  const songs = [];
  const params = new URLSearchParams({ types: "songs,library-songs", limit: String(Math.min(limit, 30)) });
  for await (const page of pages(client.get, `/v1/me/recent/played/tracks?${params}`)) {
    songs.push(...(page.data ?? []));
    if (songs.length >= limit) break;
  }
  const tracks = toTracks(songs, client.storefront).slice(0, limit);
  await fillTrackAlbums(client, tracks);
  if (localize) await localizeJapaneseTrackTitles(tracks, client.storefront);
  return tracks;
}

export async function recent() {
  void notifyPlatformOnce();
  if (!hasSession()) return [];
  const client = personalClient();
  const tracks = await recentTracks(client, 50);
  return tracks;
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

function completeRecentAlbum(entry) {
  const catalog = entry.relationships?.catalog?.data?.find(item =>
    item?.type === "albums" && /^\d+$/.test(item.id));
  const attrs = catalog?.attributes;
  const artists = catalog?.relationships?.artists?.data ?? entry.relationships?.artists?.data;
  return attrs?.upc && attrs.releaseDate && attrs.trackCount > 0 && attrs.artistName
    && (entry.attributes?.artwork?.url || attrs.artwork?.url)
    && artists?.length && artists.every(artist => artist?.id && artist.attributes?.name);
}

// recently-added may return library albums without their catalog relationship.
// Resolve the visible batch once so localized duplicate library IDs can share a
// stable catalog identity without changing the original display metadata.
async function enrichRecentLibraryAlbums(client, entries) {
  const albumEntries = (entries ?? []).filter((entry) => entry?.type === "albums" || entry?.type === "library-albums");
  const ids = [...new Set(albumEntries
    .filter((entry) => entry?.type === "library-albums" && String(entry.id ?? "") && !completeRecentAlbum(entry))
    .map((entry) => String(entry.id)))];
  if (!ids.length || albumEntries.length < 2) return entries;

  const params = new URLSearchParams({ ids: ids.join(","), include: "artists,catalog" });
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(1500) : undefined;
  let body;
  try {
    body = await client.get(`/v1/me/library/albums?${params}`, { signal });
  } catch {
    return entries;
  }
  const details = new Map((body?.data ?? [])
    .filter((entry) => entry?.type === "library-albums" && String(entry.id ?? ""))
    .map((entry) => [String(entry.id), entry]));
  if (!details.size) return entries;

  return (entries ?? []).map((entry) => {
    const detail = details.get(String(entry?.id ?? ""));
    if (!detail) return entry;
    return {
      ...detail,
      ...entry,
      attributes: { ...(detail.attributes ?? {}), ...(entry.attributes ?? {}) },
      relationships: { ...(entry.relationships ?? {}), ...(detail.relationships ?? {}) },
    };
  });
}

async function recentlyAddedHome(client, limit = 10) {
  const capped = Math.min(Math.max(1, Number(limit) || 10), 10);
  try {
    const body = await client.get(`/v1/me/library/recently-added?limit=${capped}`);
    const entries = await enrichRecentLibraryAlbums(client, body?.data ?? []);
    const albums = [];
    const albumResources = [];
    const playlists = [];
    const tracks = [];
    const seen = new Set();
    for (const entry of entries) {
      if (!entry?.id || !entry.attributes || seen.has(entry.id)) continue;
      if (entry.type === "albums" || entry.type === "library-albums") {
        if (albums.length + playlists.length < limit) {
          const duplicate = albumResources.findIndex((item) => sameAlbumRelease(item, entry));
          if (duplicate >= 0) {
            if (preferAlbumResource(entry, albumResources[duplicate])) {
              albumResources[duplicate] = entry;
              albums[duplicate] = toItem(entry, client.storefront);
            }
            continue;
          }
          seen.add(entry.id);
          albumResources.push(entry);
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
      await fillTrackAlbums(client, tracks);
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
  const albumResources = [];
  const playlists = [];
  const stations = [];
  const seen = new Set();
  for (const entry of entries) {
    if (!entry?.id || !entry.attributes || seen.has(entry.id)) continue;
    if (entry.type === "albums" || entry.type === "library-albums") {
      if (albums.length + playlists.length < 10) {
        const duplicate = albumResources.findIndex((item) => sameAlbumRelease(item, entry));
        if (duplicate >= 0) {
          if (preferAlbumResource(entry, albumResources[duplicate])) {
            albumResources[duplicate] = entry;
            albums[duplicate] = toItem(entry, client.storefront);
          }
          continue;
        }
        seen.add(entry.id);
        albumResources.push(entry);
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

async function homePlaylistHero(client, recommendations, rotation, radio) {
  const { playlists, stations } = await recommendations;
  const candidate = playlists.find(pl => personalMixPattern.test(pl.name)) ?? playlists[0];
  if (!candidate) return null;
  // One confirmed station is enough to reserve the left card. No preview
  // request for a playlist that cannot appear on this page.
  if (!stations.length && !(await rotation.catch(() => null))?.stations?.length
      && !(await radio.catch(() => null))?.length) return null;
  return buildPlaylistHeroMode(client, candidate);
}

export async function home() {
  noteActive();
  const storefront = catalogStorefront();
  const client = hasSession() ? personalClient() : null;
  const featuredCurator = featuredDiscoverPlan(storefront)[0];
  const albumEvidence = homeAlbumEvidence(client, storefront);
  const recommendationJob = client ? fetchRecommendations(client, { maxSections: 4, maxShelfItems: 10 }) : null;
  const radioJob = client ? stationModes(client) : null;
  const rotationJob = client ? heavyRotationHome(client).then(result => {
    albumEvidence?.prime(result.shelf?.albums);
    return result;
  }) : null;
  const recentJob = client ? recentlyAddedHome(client, 10).then(shelf => {
    albumEvidence?.prime(shelf?.albums);
    return shelf;
  }) : null;
  const heroJob = client
    ? homePlaylistHero(client, recommendationJob, rotationJob, radioJob).catch(() => null)
    : null;
  const [charts, recommendations, history, radio, rotation, recentlyAdded, anonymousCurated] = await Promise.allSettled([
    chartSections(storefront, 12),
    recommendationJob,
    client ? recentTracks(client, 12, { localize: false }) : [],
    radioJob,
    rotationJob,
    recentJob,
    !client && featuredCurator ? fetchCuratorPlaylists(storefront, featuredCurator.id, 10, { maxPages: 1 }).catch(() => []) : [],
  ]);

  const sections = [];
  const stationPool = mergeModes(
    radio.value,
    recommendations.value?.stations,
    rotation.value?.stations,
  );
  const playlistHero = await heroJob;

  // Home modes layout: 2 hero cards + 1 full row of 3 compact cards (= 5) so the hero area stays balanced
  // and leaves room above the fold for Recently Played / personal shelves.
  const homeModesTarget = 5;
  let modes = playlistHero
    ? [stationPool[0], playlistHero, ...stationPool.slice(1)].slice(0, homeModesTarget)
    : stationPool.slice(0, homeModesTarget);
  if (client && modes.length < homeModesTarget) {
    const extra = await supplementalStationModes(storefront, homeModesTarget - modes.length).catch(() => []);
    modes = mergeModes(modes, extra).slice(0, homeModesTarget);
  }
  if (modes.length === 1 && history.value?.length) {
    modes.push({
      title: host.t("Recently Played"),
      note: "Apple Music",
      tracks: history.value.slice(0, 12),
    });
  }
  if (modes.length) sections.push({ style: "modes", modes });

  const personalSections = [];
  if (history.value?.length) {
    personalSections.push({ title: host.t("Recently Played"), style: "songs", tracks: history.value.slice(0, 12) });
  }
  if (recentlyAdded.value) personalSections.push(recentlyAdded.value);
  if (rotation.value?.shelf) personalSections.push(rotation.value.shelf);
  const usedTitles = new Set(personalSections.map((sec) => sec.title));
  for (const sec of recommendations.value?.sections ?? []) {
    if (usedTitles.has(sec.title)) continue;
    personalSections.push(sec);
    usedTitles.add(sec.title);
  }
  sections.push(...personalSections);

  const hasRichPersonal = Boolean(client && personalSections.length >= 2);
  if (!hasRichPersonal && anonymousCurated.value?.length && featuredCurator) {
    sections.push({
      title: host.t(featuredCurator.title),
      style: "shelf",
      playlists: anonymousCurated.value.slice(0, 10),
    });
  }

  // Keep chart shelves strictly <= 10 cards so YesPlayMusic renders uniform single-row shelves
  // (preventing 12-card shelves from collapsing into 2 rows at 5-column window widths), and omit
  // Top Playlists on signed-in personal homes to avoid duplicating the Charts / Discover tabs.
  for (const sec of charts.value ?? []) {
    if (hasRichPersonal && sec.playlists?.length && !sec.albums?.length && !sec.tracks?.length) continue;
    if (sec.albums?.length) {
      sections.push({ ...sec, albums: sec.albums.slice(0, 10) });
    } else if (sec.playlists?.length) {
      sections.push({ ...sec, playlists: sec.playlists.slice(0, 10) });
    } else {
      sections.push(sec);
    }
  }
  if (!sections.length && charts.status === "rejected") throw charts.reason;
  const localized = await localizeBrowseJapaneseTitles({ title: "Apple Music", sections }, storefront, { client, albumEvidence });
  if (client) client.check();
  return localized;
}

export async function browse({ page = "" } = {}) {
  const signedIn = hasSession();
  const legacyFavorite = /^favorites(?:[:/]([1-9]\d*))?$/.test(page);
  const legacyLibrary = /^library(?:\/.*)?$/.test(page);
  const discoverView = /^discover\/(\d+)$/.exec(page);
  const radioRoute = /^radio(?:\/([a-z]+|\d+))?$/.exec(page);
  const radioView = radioRoute && (!radioRoute[1] || isRadioCategory(radioRoute[1])) ? radioRoute : null;
  const rawReplayView = /^replay(?:\/(all-time|\d{4}))?$/.exec(page);
  const replayView = rawReplayView && (!rawReplayView[1] || rawReplayView[1] === "all-time"
    || (Number(rawReplayView[1]) >= 2015 && Number(rawReplayView[1]) <= 2100))
    ? rawReplayView
    : null;
  const charts = /^charts(?:\/(all|\d+)(?:\/(songs|albums|playlists))?)?$/.exec(page);
  const active = (legacyFavorite || legacyLibrary || discoverView) ? "" : radioView ? "radio" : replayView ? "replay" : charts ? "charts" : page;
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
    const requestedPeriod = replayView?.[1] ?? "";
    const [periods, ownPlaylists, rec, directReplay] = await Promise.all([
      loadReplayPeriods(client),
      libraryPlaylists(client).catch(() => []),
      fetchRecommendations(client, { maxSections: 0 }).catch(() => ({ playlists: [] })),
      requestedPeriod ? fetchReplay(client, { target: requestedPeriod }) : Promise.resolve(null),
    ]);

    let replay = directReplay;
    let activePeriod = requestedPeriod;
    if (!requestedPeriod) {
      const primaryTarget = periods.years.length
        ? String(periods.years[0])
        : (periods.hasAllTime ? "all-time" : "latest");
      replay = await fetchReplay(client, { target: primaryTarget, allowLatestFallback: true });
      if (!replay && periods.years.length > 1) {
        replay = await fetchReplay(client, { target: String(periods.years[1]) });
      }
      if (!replay && periods.hasAllTime && primaryTarget !== "all-time") {
        replay = await fetchReplay(client, { target: "all-time" });
      }
      activePeriod = replay?.period === "all-time" ? "all-time"
        : replay ? replay.year : String(periods.years[0] ?? "");
    }

    const isAllTime = activePeriod === "all-time" || replay?.period === "all-time";
    const prefix = isAllTime ? `${host.t("All-Time")} ` : replay?.year ? `${replay.year} ` : "";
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
    if (replay?.topPlaylists?.length) {
      sections.push({ title: `${prefix}${host.t("Most Played Playlists")}`, style: "shelf", playlists: replay.topPlaylists });
    }
    const replayPlaylists = pickReplayPlaylists(
      ownPlaylists,
      rec?.playlists,
      client.storefront,
      replay?.playlist ? [replay.playlist] : [],
    );
    if (replayPlaylists.length) {
      sections.push({ title: host.t("Replay Playlists"), style: "shelf", playlists: replayPlaylists });
    }
    const periodChips = [
      ...periods.years.map((yr) => ({
        title: String(yr),
        page: `replay/${yr}`,
        selected: activePeriod === String(yr),
      })),
      ...(periods.hasAllTime ? [{
        title: host.t("All-Time"),
        page: "replay/all-time",
        selected: activePeriod === "all-time",
      }] : []),
    ];
    const replayFilters = periodChips.length > 1 ? [periodChips] : undefined;
    const subtitle = isAllTime ? host.t("All-Time") : (replay?.year || "");
    const localized = await localizeBrowseJapaneseTitles(
      { title: tab.title, subtitle, sections, tabs, ...(replayFilters ? { filters: replayFilters } : {}) },
      client.storefront,
      { client },
    );
    client.check();
    return localized;
  }

  const storefront = catalogStorefront();
  let sections;
  let filters;
  const radioClient = radioView ? personalClient() : null;
  if (radioView) {
    const client = radioClient;
    const directory = radioDirectory(storefront);
    const requested = radioView[1];
    let categories = requested ? await directory : [];
    let activeCategory = categories.find(g => g.id === requested);
    let modes = [];
    const categoryModes = async category => (await categoryStations(storefront, category))
      .map(resource => stationItem(resource, "Radio")).filter(Boolean).map(stationMode);
    if (activeCategory) {
      modes = await categoryModes(activeCategory);
      if (!modes.length) {
        categories = categories.filter(g => g !== activeCategory);
        activeCategory = undefined;
      }
    }
    if (!activeCategory) {
      client.check();
      const [genreRes, base, rec, heavy] = await Promise.allSettled([
        requested ? categories : directory,
        stationModes(client),
        fetchRecommendations(client, { maxSections: 0 }),
        heavyRotationHome(client),
      ]);
      categories = genreRes.value ?? [];
      if (base.status === "rejected" && rec.status === "rejected" && heavy.status === "rejected") throw base.reason;
      modes = mergeModes(base.value, rec.value?.stations, heavy.value?.stations).slice(0, 11);
      if (modes.length < 5 && categories.length) {
        const preferred = categories.find(g => g.topic === "pop") ?? categories[0];
        modes = mergeModes(modes, await categoryModes(preferred)).slice(0, 5);
      }
    }
    sections = modes.length ? [{ style: "modes", modes }] : [];
    filters = radioFilters(storefront, categories, activeCategory?.id);
  } else if (charts) {
    const [, rawGenre, type] = charts;
    let genre = rawGenre && rawGenre !== "all" ? rawGenre : "";
    const available = storefrontGenres(storefront);
    if (genre && !available.has(genre)) {
      if (allKnownGenres.has(genre)) genre = "";
      else throw error("unsupported", "This Apple Music page is unavailable.");
    }
    if (type) {
      const kinds = chartKinds.filter((kind) => kind.type === type);
      sections = await chartSections(storefront, 100, kinds, genre, { allowMore: false });
    } else {
      const [songsRes, restRes, editorialRes, annualRes] = await Promise.allSettled([
        chartSections(storefront, 100, chartKinds.slice(0, 1), genre),
        chartSections(storefront, 24, chartKinds.slice(1), genre),
        !genre ? editorialChartSections(storefront) : { topCards: null, moreGlobalShelf: null, cityShelf: null },
        !genre ? fetchEditorialSections(storefront, { chartsOnly: true }) : [],
      ]);
      if (songsRes.status === "rejected" && restRes.status === "rejected") throw songsRes.reason;
      const topCards = editorialRes.status === "fulfilled" ? editorialRes.value?.topCards : null;
      const moreGlobalShelf = editorialRes.status === "fulfilled" ? editorialRes.value?.moreGlobalShelf : null;
      const cityShelf = editorialRes.status === "fulfilled" ? editorialRes.value?.cityShelf : null;
      sections = [
        ...(topCards ? [topCards] : []),
        ...(songsRes.status === "fulfilled" ? songsRes.value : []),
        ...(restRes.status === "fulfilled" ? restRes.value : []),
        ...(annualRes.status === "fulfilled" ? annualRes.value : []),
        ...(moreGlobalShelf ? [moreGlobalShelf] : []),
        ...(cityShelf ? [cityShelf] : []),
      ];
    }
    filters = [[
      { title: host.t("All Genres"), page: "charts", selected: !genre },
      ...[...available].map(([key, title]) => ({ title: host.t(title), page: `charts/${key}`, selected: genre === key })),
    ]];
  } else {
    let activeCurator = null;
    if (discoverView) {
      const curatorId = discoverView[1];
      const known = discoverCuratorById.get(curatorId);
      if (!known) throw error("unsupported", "This Apple Music page is unavailable.");
      if (!known.excludeStorefronts?.has(storefront)) activeCurator = known;
    }
    filters = buildDiscoverFilters(storefront, activeCurator?.id ?? "");
    if (activeCurator) {
      const playlists = await fetchCuratorPlaylists(storefront, activeCurator.id, 60);
      sections = playlists.length
        ? [{ title: host.t(activeCurator.title), style: "grid", playlists }]
        : [];
    } else {
      const editorial = await fetchEditorialSections(storefront).catch(() => []);
      if (editorial.length >= 2) {
        sections = editorial;
      } else {
        const plan = featuredDiscoverPlan(storefront);
        const settled = await Promise.allSettled(
          plan.map(({ id }) => fetchCuratorPlaylists(storefront, id, 10, { maxPages: 1 })),
        );
        const seenPlaylists = new Set();
        sections = [];
        for (let i = 0; i < plan.length; i++) {
          if (settled[i].status !== "fulfilled") continue;
          const unique = [];
          for (const pl of settled[i].value) {
            if (!pl.id || seenPlaylists.has(pl.id)) continue;
            seenPlaylists.add(pl.id);
            unique.push(pl);
            if (unique.length >= 10) break;
          }
          if (unique.length) {
            sections.push({ title: host.t(plan[i].title), style: "shelf", playlists: unique });
          }
        }
        if (!sections.length) {
          const fallback = await chartSections(storefront, 10, chartKinds.slice(1));
          sections.push(...fallback);
        }
      }
    }
  }
  const localized = await localizeBrowseJapaneseTitles(
    { title: tab.title, subtitle: charts ? storefront.toUpperCase() : "", sections, tabs, filters },
    storefront,
    { client: signedIn ? personalClient() : null },
  );
  radioClient?.check();
  return localized;
}
