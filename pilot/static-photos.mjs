// Build the same responsive markup as a normal render using only Git inputs.
// No approved records, uploads or deployment-specific keys enter this cache.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { imageOptions } from "../eleventy.config.js";
import { locales } from "../lib/locales.js";
import { canonical, digest } from "../google/release.mjs";
import { imageTransform } from "./image-transform.mjs";
import { renderer } from "./pages.mjs";

const file = new URL("../website-photos.json", import.meta.url);

export async function compilePhotos() {
  const capture = new Map();
  const collect = imageTransform("src", imageOptions(), { capture });
  const empty = { version: 1, items: [] };
  const views = renderer(0, "build", "src", collect).views({
    version: 2, sourceSha: "0".repeat(40), events: empty, sermons: empty, lessons: empty,
  }, 0);
  for (const { prefix } of locales) {
    await views.render(prefix + "/index.html");
    await views.render(prefix + "/about/index.html");
  }
  assert(capture.size);
  return capture;
}

// Read the immutable image-local artifact at most once and only on a page
// with Git photos. A source checkout without the artifact uses Eleventy.
let cached;
function load(build) {
  const { checksum, entries } = JSON.parse(readFileSync(file));
  assert.equal(checksum, digest(JSON.stringify([build, entries])));
  return new Map(entries);
}

export function photoTransform(build) {
  if (!existsSync(file)) return;
  return imageTransform("src", imageOptions(), { lookup(key) {
    cached ??= { build, photos: load(build) };
    assert.equal(cached.build, build);
    return cached.photos.get(key);
  } });
}

if (import.meta.main) {
  const inventory = JSON.parse(readFileSync("google/shadow-source.json"));
  const build = digest(canonical(inventory));
  const entries = [...await compilePhotos()];
  const checksum = digest(JSON.stringify([build, entries]));
  writeFileSync(file, JSON.stringify({ checksum, entries }), { flag: "wx" });
}
