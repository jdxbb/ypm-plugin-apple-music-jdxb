import { rememberTrackMeta } from "./lyrics-meta.mjs";

export const isCatalogSong = (id) => typeof id === "string" && /^\d+$/.test(id);
export const isLibrarySong = (id) => typeof id === "string" && /^i\.[\w-]+$/.test(id);
export const isSongResource = (item) => item?.type === "songs" || item?.type === "library-songs";

const albumKinds = new Set(["album", "single", "ep", "compilation"]);

export function artworkUrl(artwork, size = 600) {
  if (typeof artwork?.url !== "string") return "";
  const dimension = (value) => String(Number.isFinite(value) && value > 0 ? Math.min(size, value) : size);
  return artwork.url
    .replaceAll("{w}", dimension(artwork.width))
    .replaceAll("{h}", dimension(artwork.height))
    .replaceAll("{c}", "cc")
    .replaceAll("{f}", "jpg");
}

export function artworkImages(artwork) {
  if (typeof artwork?.url !== "string" || !artwork.url.includes("{w}") || !artwork.url.includes("{h}")) return undefined;
  return {
    small: artworkUrl(artwork, 256),
    medium: artworkUrl(artwork, 512),
    large: artworkUrl(artwork, 1200),
  };
}

export function contentRating(value) {
  return value === "clean" || value === "explicit" ? value : undefined;
}

function artistLinks(resource, storefront, fallback, fallbackName) {
  const artists = resource.relationships?.artists?.data ?? [];
  const links = artists.flatMap((artist) => {
    if (artist.type !== "artists" && artist.type !== "library-artists") return [];
    const id = artist.type === "artists" ? `${storefront}:${artist.id}` : artist.id;
    const name = artist.attributes?.name ?? (artists.length === 1 ? fallbackName : "");
    const imageUrl = artworkUrl(artist.attributes?.artwork);
    return name && artist.id ? [{ id, name, ...(imageUrl ? { imageUrl } : {}) }] : [];
  });
  return links.length || !fallbackName ? links
    : [{ id: `${storefront}:${fallback}:${fallbackName}`, name: fallbackName }];
}

export function toItem(resource, storefront, size) {
  const a = resource.attributes ?? {};
  const linkedCatalog = resource.relationships?.catalog?.data?.[0];
  const artwork = a.artwork ?? linkedCatalog?.attributes?.artwork;
  const item = { id: resource.id, name: a.name ?? "" };
  const imageUrl = artworkUrl(artwork, size);
  const images = artworkImages(artwork);
  if (imageUrl) item.imageUrl = imageUrl;
  if (images) item.images = images;

  if (resource.type === "library-albums" || resource.type === "albums") {
    const catalog = resource.type === "albums";
    if (catalog) item.id = `${storefront}:${item.id}`;
    item.artists = artistLinks(resource, storefront, catalog ? `album-artist:${resource.id}` : "artist-name", a.artistName);
    item.trackCount = a.trackCount ?? 0;
    const kind = typeof a.albumType === "string" ? a.albumType.toLowerCase() : "";
    if (albumKinds.has(kind)) item.kind = kind;
    else if (a.isCompilation) item.kind = "compilation";
    else if (a.isSingle) item.kind = "single";
    if (typeof a.releaseDate === "string") item.released = a.releaseDate;
    if (typeof a.dateAdded === "string") item.added = a.dateAdded;
    if (typeof a.copyright === "string") item.copyright = a.copyright;
    const rating = contentRating(a.contentRating ?? linkedCatalog?.attributes?.contentRating);
    if (rating) item.contentRating = rating;
    if (!catalog) item.saved = true;
  } else if (resource.type === "playlists" || resource.type === "library-playlists") {
    item.description = a.description?.standard ?? a.description?.short ?? "";
    const shortNote = a.editorialNotes?.short?.trim() || a.description?.short?.trim() || "";
    if (shortNote && shortNote !== item.description) item.subtitle = shortNote;
    if (Array.isArray(a.genreNames)) {
      const tags = a.genreNames.filter((name) => typeof name === "string" && name.trim()).map((name) => ({ name: name.trim() }));
      if (tags.length) item.tags = tags;
    }
    item.owner = a.curatorName ?? "";
    if (resource.type === "playlists") item.id = `${storefront}:${item.id}`;
    else {
      item.fixed = a.canDelete === false && !a.hasCatalog;
      item.mine = a.canEdit === true || item.fixed;
      item.saved = !item.mine;
    }
    item.trackCount = a.trackCount ?? 0;
  } else if (resource.type === "artists" || resource.type === "library-artists") {
    if (resource.type === "artists") item.id = `${storefront}:${item.id}`;
    const favorite = typeof a.inFavorites === "boolean" ? a.inFavorites
      : typeof linkedCatalog?.attributes?.inFavorites === "boolean" ? linkedCatalog.attributes.inFavorites
      : a.isFavorite;
    if (typeof favorite === "boolean") item.following = favorite;
  }
  return item;
}

export function toTracks(songs, storefront, size) {
  return (songs ?? []).filter(isSongResource).map((song) => toTrack(song, storefront, size));
}

export function toTrack(song, storefront, size) {
  const a = song.attributes ?? {};
  const play = a.playParams;
  const linkedCatalog = song.relationships?.catalog?.data?.find((item) => item.type === "songs");
  const catalogId = [play?.catalogId, linkedCatalog?.id, play?.reportingId, song.type === "songs" ? song.id : ""]
    .map((id) => String(id ?? "")).find(isCatalogSong);
  const uploadId = [play?.id, song.id].find(isLibrarySong);
  const uploaded = !catalogId && song.type === "library-songs" && play?.kind === "song" && uploadId;
  const album = song.relationships?.albums?.data?.[0];
  const catalogAttributes = linkedCatalog?.attributes;
  const linkAlbum = (a.url ?? catalogAttributes?.url)?.match(/^https:\/\/music\.apple\.com\/([a-z]{2})\/album\/(?:[^/]+\/)?(\d+)/i);
  const albumId = album?.type === "library-albums" ? album.id
    : album?.type === "albums" ? `${storefront}:${album.id}`
    : linkAlbum ? `${linkAlbum[1].toLowerCase()}:${linkAlbum[2]}` : "";
  const artwork = album?.attributes?.artwork ?? a.artwork ?? catalogAttributes?.artwork;
  const imageUrl = artworkUrl(artwork, size);
  const images = artworkImages(artwork);
  const trackRating = contentRating(a.contentRating ?? catalogAttributes?.contentRating);
  const albumRating = contentRating(album?.attributes?.contentRating);
  const released = typeof album?.attributes?.releaseDate === "string" ? album.attributes.releaseDate
    : typeof a.releaseDate === "string" ? a.releaseDate
    : typeof catalogAttributes?.releaseDate === "string" ? catalogAttributes.releaseDate : "";
  const track = {
    id: catalogId || uploaded || song.id,
    name: a.name ?? "",
    artists: artistLinks(song, storefront, catalogId ? `song-artist:${catalogId}` : "artist-name", a.artistName),
    album: {
      id: albumId,
      name: album?.attributes?.name ?? a.albumName ?? catalogAttributes?.albumName ?? "",
      ...(imageUrl ? { imageUrl } : {}),
      ...(images ? { images } : {}),
      ...(released ? { released } : {}),
      ...(albumRating ? { contentRating: albumRating } : {}),
    },
    ...(trackRating ? { contentRating: trackRating } : {}),
    duration: a.durationInMillis ?? 0,
    url: typeof a.url === "string" && a.url.startsWith("https://music.apple.com/")
      ? a.url
      : catalogId ? `https://music.apple.com/${storefront}/song/${catalogId}` : "",
    unavailable: !uploaded && (!catalogId || (!play && song.type === "songs")),
    ...(typeof a.dateAdded === "string" ? { added: a.dateAdded } : {}),
  };
  const isrc = typeof a.isrc === "string" ? a.isrc : typeof catalogAttributes?.isrc === "string" ? catalogAttributes.isrc : "";
  const audioLocale = typeof a.audioLocale === "string"
    ? a.audioLocale
    : typeof catalogAttributes?.audioLocale === "string"
      ? catalogAttributes.audioLocale
      : "";
  const hasLyrics = typeof a.hasLyrics === "boolean"
    ? a.hasLyrics
    : typeof catalogAttributes?.hasLyrics === "boolean"
      ? catalogAttributes.hasLyrics
      : undefined;
  if (track.id && track.name) {
    rememberTrackMeta(track.id, {
      title: track.name,
      artists: track.artists.map((entry) => entry.name),
      album: track.album.name,
      duration: track.duration,
      isrc,
      audioLocale,
      ...(typeof hasLyrics === "boolean" ? { hasLyrics } : {}),
    });
  }
  return track;
}
