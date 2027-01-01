import { error } from "./apple-api.mjs";

export async function* pages(get, first, select = (page) => page) {
  const deadline = Date.now() + 20_000;
  const seen = new Set();
  let path = first;
  while (path) {
    const remaining = deadline - Date.now();
    if (typeof path !== "string" || seen.has(path) || seen.size >= 100 || remaining <= 0) {
      throw error("failed", "Apple Music could not load every page. Try again.");
    }
    seen.add(path);
    const signal = AbortSignal.timeout(Math.min(15_000, remaining));
    const page = select(await get(path, { signal })) ?? {};
    yield page;
    path = page.next;
  }
}

export async function allPages(get, first, initial) {
  const items = [...(initial?.data ?? [])];
  for await (const page of pages(get, initial ? initial.next : first)) {
    items.push(...(page.data ?? []));
  }
  return items;
}

// Apple offsets count raw items. YesPlayMusic offsets count rows actually returned.
export function visiblePages() {
  const cursors = new Map();
  const maxAge = 60_000;
  const keep = (key, value) => {
    cursors.delete(key);
    cursors.set(key, { ...value, expires: Date.now() + maxAge });
    if (cursors.size > 128) cursors.delete(cursors.keys().next().value);
  };
  return {
    clear() { cursors.clear(); },
    async read({ offset, get, first, map, select, dedupe }) {
      const key = (at) => `${first}:offset:${at}`;
      const cached = offset && cursors.get(key(offset));
      const saved = cached?.expires > Date.now() ? cached : null;
      let skip = saved ? 0 : offset;
      let previous = saved?.previous ?? 0;
      let dedupeState = dedupe
        ? (saved?.dedupeState ? dedupe.restore(saved.dedupeState) : dedupe.init())
        : null;
      // When there is no cursor, count visible items from the start so a
      // requested offset still works after reload or out-of-order navigation.
      for await (const page of pages(get, saved?.next || first, select)) {
        const raw = dedupe ? dedupe.apply(dedupeState, page.data ?? []) : page.data ?? [];
        let items = map(raw);
        if (skip >= items.length && items.length) {
          previous = offset - skip;
          skip -= items.length;
          continue;
        }
        if (items.length) {
          items = items.slice(skip);
          if (page.next) keep(key(offset + items.length), {
            next: page.next,
            previous: offset,
            ...(dedupe ? { dedupeState: dedupe.snapshot(dedupeState) } : {}),
          });
          return { items, more: Boolean(page.next), previous };
        }
      }
      return { items: [], more: false, previous };
    },
  };
}

export function pageOffset(offset) {
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}
