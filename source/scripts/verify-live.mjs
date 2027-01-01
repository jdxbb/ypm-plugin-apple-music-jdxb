import assert from "node:assert/strict";
import { publicCatalog } from "../apple-api.mjs";

const storage = new Map();
globalThis.host = {
  t: (message) => message,
  setting: () => "",
  storage: {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value),
  },
};

for (const [country, term] of [["us", "One More Time"], ["cn", "周杰伦"]]) {
  const query = new URLSearchParams({ term, types: "songs", limit: "3" });
  const result = await publicCatalog(`/v1/catalog/${country}/search?${query}`);
  assert.ok(result?.results?.songs?.data?.length > 0, `Apple Music ${country} catalog returned no songs`);
}
console.log("PASS: current plugin can read its web player token and search the US and CN catalogs");
