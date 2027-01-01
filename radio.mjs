import { appleApiLanguage, onSessionReset, publicCatalog } from "./account.mjs";
import { currentDeveloperToken } from "./apple-api.mjs";

// Candidate IDs from Apple Radio's editorial rooms and catalog search. Membership
// here is never evidence of availability. Resolve all IDs in the selected store.
// The same decade stations belong in Pop and Hits by Decade.
const decades = "1266190007 1055198656 1055198674 1055200360 1055200655 1055201459";
const topics = [
  ["chinese", "C-Pop", "Regions", "991169024 991168637 1590315558 1117250133"],
  ["pop", "Pop", "Regions", "686227433 985480047 1055202261 " + decades + " 1026409769"],
  ["japanese", "Japanese Music", "Regions", "991655669 1238025640"],
  ["korean", "Korean Music", "Regions", "992731732 1579092934 1231273095"],
  ["world", "World Music", "Regions", "991157822 991167064 1055207269 1055207985"],
  ["classical", "Classical", "Genres", "985486574 1087953681 1284711913 1286682301 1286682308 1111274226 1325520669 1269506141 1578900978 1578900584 1578900835 1578900801 1578901293 1578901363 1578900635"],
  ["rock", "Rock", "Genres", "985500499 985500670 985500514 1055203784 1055203991 1129219098 985484536 1055204001 1055202932 1579124584"],
  ["metal", "Metal Music", "Genres", "985499642 985499813 1055206667"],
  ["jazz", "Jazz", "Genres", "985496511 1060251598 985496180"],
  ["electronic", "Electronic", "Genres", "985488606 1055204566 985484943 1057801002"],
  ["dance", "Dance", "Genres", "985487895 1055204014 991194049 985487913"],
  ["hiphop", "Hip-Hop/R&B", "Genres", "985488923 985494544 985499994 1060917842 1055202918 1055202911 1055202921"],
  ["alternative", "Alternative & Indie", "Genres", "985484166 1055204843 985496064"],
  ["songwriter", "Singer/Songwriter", "Genres", "985501172 1129219116"],
  ["decades", "Hits by Decade", "Themes", decades],
  ["family", "Kids & Family", "Themes", "688864159 710037944 985498391 985498226"],
  ["holiday", "Holiday Music", "Themes", "747154894 748980886 762747891 748981885 751720009 748974889 749844895 727297264 748957886 731146999"],
].map(([key, title, group, ids]) => ({ key, title, group, ids: ids.split(" ").map(id => "ra." + id) }));
const topicByKey = new Map(topics.map(t => [t.key, t]));
const topicOrder = topics.flatMap(t => t.key === "chinese" ? [t.key, "cantonese"] : [t.key]);
const candidates = [...new Set(topics.flatMap(t => t.ids))];
const categoryId = /^\d+$/;
const validId = /^[a-z0-9][a-z0-9._-]*$/i;

export function isRadioCategory(key) {
  return categoryId.test(key) || topicByKey.has(key);
}

// Apple assigns different genre IDs and localized names in different stores.
// For unrecognized translations, look for characteristic stations in the shelf.
const anchors = [
  ["pop", "686227433"], ["classical", "985486574"], ["rock", "985500499"],
  ["dance", "985487895"], ["jazz", "985496180"], ["jazz", "985496511"], ["electronic", "985488606"],
  ["alternative", "985484166"], ["hiphop", "985488923"], ["metal", "985499642"],
  ["songwriter", "985501172"], ["world", "992102268"], ["holiday", "747154894"],
  ["family", "688864159"], ["decades", "1055201459"],
  ["chinese", "991169024"], ["cantonese", "991168637"], ["japanese", "991655669"], ["korean", "992731732"],
];
const genreNames = [
  ["pop", /^(?:国际流行|國際流行|流行[乐樂]?|pop|ポップ|팝)$/i],
  ["classical", /^(?:古典(?:音?[乐樂])?|classical|クラシック|klassik|클래식)$/i],
  ["rock", /^(?:摇滚|搖滾|rock|ロック|록)$/i],
  ["jazz", /^(?:爵士[乐樂]?|ジャズ|재즈)$/i],
  ["electronic", /^(?:电子音乐|電子音樂|エレクトロニック|일렉트로닉)$/i],
  ["alternative", /^(?:另类与独立|另類音樂|alternative)$/i],
  ["songwriter", /^(?:唱作歌手|シンガーソングライター)$/i],
  ["dance", /^(?:舞曲|ダンス|댄스)$/i],
  ["hiphop", /^(?:嘻哈\/R&B|R&B|ヒップホップ／R&B)$/i],
  ["metal", /^(?:金属乐|金屬樂|metal|メタル|메탈)$/i],
  ["chinese", /^(?:华语流行|華語流行樂|國語流行樂|mandopop|c-pop)$/i],
  ["cantonese", /^(?:廣東歌|粵語流行樂|cantopop)$/i],
  ["japanese", /^(?:日本流行樂|日本音乐|邦楽|j-pop)$/i],
  ["korean", /^(?:韓國流行樂|韩国音乐|k-pop)$/i],
  ["world", /^(?:世界音[乐樂]|世界の音楽|from around the world|world music)$/i],
  ["holiday", /^(?:holiday|christmas|节庆|節慶)$/i],
  ["family", /^(?:kids & family|亲子|親子)$/i],
  ["decades", /^(?:hits by decade|年代热门作品|年代金曲)$/i],
];
function nativeTopic(genre, resources) {
  const name = genre.attributes.name.trim();
  const named = genreNames.find(([, pattern]) => pattern.test(name));
  if (named) return named[0];
  const ids = new Set(resources.map(s => s?.id));
  return anchors.find(([, id]) => ids.has("ra." + id))?.[0]
    ?? topics.find(t => t.title.toLowerCase() === name.toLowerCase())?.key;
}

function editorialStation(item) {
  const a = item?.attributes;
  return item?.type === "stations" && typeof item.id === "string" && validId.test(item.id)
    && typeof a?.name === "string" && a.name.trim() && !a.isLive
    && (!a.kind || a.kind === "editorial") && (!a.mediaKind || a.mediaKind === "audio")
    && (!a.playParams?.kind || a.playParams.kind === "radioStation");
}

// Follow Apple's cursor verbatim (offset need not equal the returned length).
// A missing or broken tail must not discard the previous pages.
async function collect(path, initial, signal) {
  const rows = Array.isArray(initial.data) ? [...initial.data] : [];
  const seen = new Set();
  let next = initial.next;
  while (typeof next === "string" && next && seen.size < 6 && !signal?.aborted) {
    const relative = next.replace(/^https:\/\/amp-api\.music\.apple\.com\//, "/");
    if (relative.split("?")[0] !== path || seen.has(relative)) break;
    seen.add(relative);
    const part = await publicCatalog(relative, signal ? { signal } : {}).catch(() => null);
    if (!Array.isArray(part?.data)) break;
    rows.push(...part.data);
    next = part.next;
  }
  return { rows, complete: !next };
}

async function fetchDirectory(storefront, language) {
  const base = "/v1/catalog/" + storefront;
  const path = base + "/station-genres";
  const locale = "&l=" + encodeURIComponent(language);
  // Cold web bootstrap has a separate timeout, shared with other catalog calls.
  await currentDeveloperToken();
  let signal = AbortSignal.timeout(4500);
  const genreRequest = publicCatalog(path + "?limit=25&include=stations" + locale, { signal })
    .catch(async () => {
      // The fallback gets a fresh timer. Reusing the first signal would make a
      // timeout look like an immediate failure again.
      signal = AbortSignal.timeout(4500);
      return publicCatalog(path + "?limit=25" + locale, { signal }).catch(() => null);
    });
  const [genres, extra] = await Promise.all([
    genreRequest,
    publicCatalog(base + "/stations?ids=" + candidates.join(",") + locale, { signal: AbortSignal.timeout(3500) })
      .catch(() => null),
  ]);
  const native = [];
  const seen = new Set();
  const list = await collect(path, genres ?? {}, signal);
  for (const genre of list.rows) {
    if (genre?.type !== "station-genres" || typeof genre.id !== "string" || !categoryId.test(genre.id)
        || seen.has(genre.id) || typeof genre.attributes?.name !== "string" || !genre.attributes.name.trim()) continue;
    seen.add(genre.id);
    const relation = genre.relationships?.stations;
    const data = Array.isArray(relation?.data) ? relation.data : [];
    const topic = nativeTopic(genre, data);
    const group = topic === "cantonese" ? "Regions" : topicByKey.get(topic)?.group ?? "Genres";
    const needsDetail = !Array.isArray(relation?.data) || data.some(s => s?.type === "stations" && !s.attributes);
    native.push({
      id: genre.id, name: genre.attributes.name.trim(), topic, group,
      rows: data.filter(editorialStation), next: relation?.next, needsDetail,
    });
  }
  const available = new Map();
  for (const item of Array.isArray(extra?.data) ? extra.data : []) {
    if (editorialStation(item) && item.attributes.isLive === false && item.attributes.kind === "editorial"
        && item.attributes.playParams?.kind === "radioStation") available.set(item.id, item);
  }
  for (const genre of native) for (const row of genre.rows) available.set(row.id, row);
  const hasCantonese = native.some(g => g.topic === "cantonese" && g.rows.length);
  for (const topic of topics) {
    const supplement = topic.ids.filter(id => !(hasCantonese && id === "ra.991168637"))
      .map(id => available.get(id)).filter(Boolean);
    if (!supplement.length) continue;
    const original = native.find(g => g.topic === topic.key);
    if (original) original.extra = supplement;
    else native.push({ id: topic.key, name: host.t(topic.title), topic: topic.key, group: topic.group, rows: supplement });
  }
  return {
    categories: native.filter(g => g.rows.length || g.extra?.length || g.needsDetail || g.next),
    complete: list.complete && Array.isArray(genres?.data) && Array.isArray(extra?.data),
  };
}

// Only public catalog metadata lives here. Never cache recommendations or account data.
let directory;
onSessionReset(() => { directory = undefined; });
export function radioDirectory(storefront) {
  const language = appleApiLanguage();
  const key = storefront + "/" + language;
  if (directory?.key === key && directory.expires > Date.now()) return directory.job;
  const entry = { key, expires: Date.now() + 10 * 60_000 };
  entry.job = fetchDirectory(storefront, language).then(({ categories, complete }) => {
    if (!complete || !categories.length) entry.expires = 0;
    return categories;
  }).catch(() => {
    entry.expires = 0;
    return [];
  });
  directory = entry;
  return entry.job;
}

export async function categoryStations(storefront, category) {
  const path = "/v1/catalog/" + storefront + "/station-genres/" + category.id + "/stations";
  let rows = category.rows;
  if (category.needsDetail || category.next) {
    const signal = AbortSignal.timeout(3500);
    const first = category.needsDetail
      ? await publicCatalog(path + "?limit=25&l=" + encodeURIComponent(appleApiLanguage()), { signal }).catch(() => null)
      : { next: category.next };
    if (first) rows = [...rows, ...(await collect(path, first, signal)).rows.filter(editorialStation)];
  }
  const unique = new Map();
  for (const item of [...rows, ...(category.extra ?? [])]) {
    if (!unique.has(item.id)) unique.set(item.id, item);
  }
  return [...unique.values()];
}

export function radioFilters(storefront, categories, active) {
  if (!categories.length) return undefined;
  const choice = g => ({ title: g.name, page: "radio/" + g.id, selected: active === g.id });
  const pref = ["cn", "tw", "hk", "sg", "mo"].includes(storefront)
    ? ["chinese", "cantonese", "pop", "japanese", "korean", "classical", "rock"]
    : [storefront === "jp" ? "japanese" : storefront === "kr" ? "korean" : "", "pop", "rock", "hiphop", "classical", "electronic", "jazz"];
  const primary = pref.map(topic => categories.find(g => g.topic === topic)).filter(Boolean);
  const rank = g => g.topic ? topicOrder.indexOf(g.topic) : topicOrder.length;
  const groups = ["Regions", "Genres", "Themes"].map(group => ({
    title: host.t(group),
    options: categories.filter(g => g.group === group).sort((a, b) => rank(a) - rank(b)).map(choice),
  })).filter(g => g.options.length);
  return [[
    { title: host.t("Recommended for You"), page: "radio", selected: !active },
    ...[...new Set([...primary, ...categories])].slice(0, 6).map(choice),
    { title: host.t("More Categories"), page: "", selected: false, groups },
  ]];
}
