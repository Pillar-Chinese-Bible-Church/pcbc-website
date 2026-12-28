// The website uses resized images. Approved subscriber announcements need the
// exact public poster bytes at the URL already recorded on the approved event.
import assert from "node:assert/strict";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { digest, id } from "./release.mjs";

const pattern = /^images\/event-([a-z0-9]+(?:-[a-z0-9]+)*)-([a-f0-9]{16})\.(jpe?g|png|webp)$/;

async function include(posters, path, bytes, approved) {
  const [, , prefix, ext] = pattern.exec(path);
  const actual = digest(bytes);
  assert.ok(actual === approved && actual.startsWith(prefix), "Event poster digest mismatch");
  if (posters.has(path)) {
    assert.ok(posters.get(path).equals(bytes), "Event poster path collision");
    return;
  }
  assert.ok(bytes.length > 0 && bytes.length <= 5 * 1024 * 1024, "Invalid event poster size");
  const image = sharp(bytes, { failOn:"warning" });
  const info = await image.metadata();
  assert.equal(info.format, ext === "jpg" ? "jpeg" : ext, "Event poster format mismatch");
  assert.ok(!info.exif && !info.xmp && !info.iptc, "Sanitize event poster metadata before approval");
  await image.stats();
  posters.set(path, bytes);
}

export async function publicPosters(data, now, retained, check) {
  const posters = new Map();
  for (const row of data.content.events.items) {
    if (!row.image || row.published !== true || row.sample || !(Date.parse(row.end) > now)) continue;
    const path = row.image.slice(1);
    const match = pattern.exec(path);
    if (!match || !row.image.startsWith("/")) continue; // Legacy artwork stays resize-only.
    assert.equal(match[1], row.slug, "Event poster slug mismatch");
    const filename = path.slice("images/".length);
    await include(posters, path, data.media[filename], data.entries["media/" + filename]);
  }
  // A comparison target or preview is never implicitly a published release.
  // Supply only pins taken from the operator's verified publication history.
  for (const spec of retained) {
    const pin = spec.slice(0,64), dir = spec.slice(65);
    assert.ok(id.test(pin) && spec[64] === "=" && dir, "Use --retain-posters RELEASE_ID=directory");
    const manifest = check(dir, pin);
    for (const [path, entry] of Object.entries(manifest.files)) {
      if (!pattern.test(path)) continue;
      const file = join(dir, "files", path);
      assert.ok(lstatSync(file).isFile());
      await include(posters, path, readFileSync(file), entry.sha256);
    }
  }
  return posters;
}
