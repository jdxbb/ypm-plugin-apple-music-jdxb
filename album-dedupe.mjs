const albumTypes = new Set(["albums", "library-albums"]);

function isAlbumResource(resource) {
  return albumTypes.has(resource?.type) && typeof resource?.id === "string" && resource.id !== "";
}

function linkedCatalogAlbums(resource) {
  return (resource?.relationships?.catalog?.data ?? [])
    .filter((entry) => entry?.type === "albums" && /^\d+$/.test(String(entry.id ?? "")));
}

function attributeObjects(resource) {
  return [resource?.attributes, ...linkedCatalogAlbums(resource).map((entry) => entry.attributes)]
    .filter((attrs) => attrs && typeof attrs === "object");
}

function normalized(value) {
  return String(value ?? "").normalize("NFC").trim().toLowerCase();
}

function nonEmptyValues(resource, field) {
  return [...new Set(attributeObjects(resource)
    .map((attrs) => attrs[field])
    .filter((value) => value !== undefined && value !== null && String(value).trim() !== "")
    .map((value) => String(value).trim()))];
}

function normalizedUpcs(resource) {
  return [...new Set(nonEmptyValues(resource, "upc")
    .map((value) => value.replace(/[\s-]/g, "").toUpperCase())
    .filter(Boolean))];
}

function releaseDates(resource) {
  return [...new Set(nonEmptyValues(resource, "releaseDate").map(normalized).filter(Boolean))];
}

function trackCounts(resource) {
  return [...new Set(attributeObjects(resource)
    .map((attrs) => attrs.trackCount)
    .filter((value) => Number.isFinite(Number(value)) && Number(value) > 0)
    .map((value) => String(Number(value))))];
}

function albumKinds(resource) {
  const out = new Set();
  for (const attrs of attributeObjects(resource)) {
    if (typeof attrs.albumType === "string" && attrs.albumType.trim()) out.add(normalized(attrs.albumType));
    if (attrs.isSingle === true) out.add("single");
    if (attrs.isCompilation === true) out.add("compilation");
  }
  return [...out];
}

function hasConflict(left, right, values) {
  const combined = [...new Set([...values(left), ...values(right)])];
  return combined.length > 1;
}

export function albumCatalogId(resource) {
  const direct = resource?.type === "albums" ? String(resource.id ?? "") : "";
  if (/^\d+$/.test(direct)) return direct;
  return linkedCatalogAlbums(resource)[0]?.id ? String(linkedCatalogAlbums(resource)[0].id) : "";
}

/**
 * Returns true only when two Apple resources carry strong evidence of the
 * same release. Names are intentionally excluded because localized, deluxe,
 * remastered and regional releases can share a display title.
 */
export function sameAlbumRelease(left, right) {
  if (!isAlbumResource(left) || !isAlbumResource(right)) return false;
  if (left.type === right.type && left.id === right.id) return true;

  const leftCatalog = albumCatalogId(left);
  const rightCatalog = albumCatalogId(right);
  if (leftCatalog && rightCatalog && leftCatalog === rightCatalog) return true;

  const leftUpcs = normalizedUpcs(left);
  const rightUpcs = normalizedUpcs(right);
  if (leftUpcs.length !== 1 || rightUpcs.length !== 1 || leftUpcs[0] !== rightUpcs[0]) return false;

  if (hasConflict(left, right, releaseDates)) return false;
  if (hasConflict(left, right, trackCounts)) return false;
  if (hasConflict(left, right, albumKinds)) return false;
  return true;
}

function albumResourceScore(resource) {
  let score = resource?.type === "library-albums" ? 4 : 0;
  if (linkedCatalogAlbums(resource).length) score += 2;
  if (resource?.relationships?.tracks?.data?.length) score += 1;
  const attrs = resource?.attributes ?? {};
  for (const field of ["name", "artwork", "upc", "releaseDate", "trackCount"]) {
    if (attrs[field] !== undefined && attrs[field] !== null && attrs[field] !== "") score += 1;
  }
  return score;
}

export function preferAlbumResource(candidate, current) {
  return albumResourceScore(candidate) > albumResourceScore(current);
}

export function dedupeAlbumResources(entries, { prefer = preferAlbumResource } = {}) {
  const unique = [];
  for (const entry of entries ?? []) {
    if (!isAlbumResource(entry)) continue;
    const index = unique.findIndex((existing) => sameAlbumRelease(existing, entry));
    if (index < 0) {
      unique.push(entry);
    } else if (prefer?.(entry, unique[index])) {
      unique[index] = entry;
    }
  }
  return unique;
}

export function dedupeAlbumRecords(records, { prefer = preferAlbumResource } = {}) {
  const unique = [];
  for (const record of records ?? []) {
    const resource = record?.resource;
    if (!isAlbumResource(resource)) continue;
    const index = unique.findIndex((existing) => sameAlbumRelease(existing.resource, resource));
    if (index < 0) {
      unique.push(record);
      continue;
    }
    const current = unique[index];
    const selected = prefer?.(resource, current.resource) ? record : current;
    const plays = [current.plays, record.plays].filter((value) => Number.isInteger(value));
    unique[index] = plays.length
      ? { ...selected, plays: Math.max(...plays) }
      : selected;
  }
  return unique;
}
