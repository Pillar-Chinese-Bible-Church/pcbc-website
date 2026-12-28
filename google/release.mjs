import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const id = /^[a-f0-9]{64}$/;
export const sha = /^[a-f0-9]{40}$/;
export const safePath = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/;
export const collections = { events: "slug", sermons: "date", lessons: "id" };
export const settings = ["about", "beliefs", "events", "giving", "homepage", "photos", "site", "values"];

// Array order is editorial. Map order can change after a round trip through Firestore.
export const canonical = value => JSON.stringify(value, (_, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k => [k, item[k]])) : item);

export function describe(root) {
  return Object.fromEntries(readdirSync(root, { recursive: true }).sort()
    .filter(name => statSync(join(root, name)).isFile()).map(name => {
      const bytes = readFileSync(join(root, name));
      return [name, { sha256: digest(bytes), size: bytes.length }];
    }));
}

export function changes(before, after) {
  return {
    added: Object.keys(after).filter(k => !Object.hasOwn(before, k)),
    changed: Object.keys(after).filter(k => Object.hasOwn(before, k) && canonical(before[k]) !== canonical(after[k])),
    removed: Object.keys(before).filter(k => !Object.hasOwn(after, k)),
  };
}

export function records(content) {
  const rows = content.version === 1 ? settings.map(key => ["settings/" + key, content.settings[key]]) : [];
  for (const [name, key] of Object.entries(collections)) {
    for (const [order, row] of content[name].items.entries()) {
      rows.push([name + "/" + row[key], { order, row }]);
    }
  }
  return Object.fromEntries(rows.map(([key, value]) => [key, digest(canonical(value))]));
}

export function marker({ version, releaseId, contentRevision, sourceSha, rendererDigest }) {
  return { version, releaseId, contentRevision, sourceSha, rendererDigest };
}

export function verifyManifest(manifest, expected) {
  const { releaseId, ...body } = manifest;
  assert.equal(body.version, 2);
  assert.match(releaseId, id);
  assert.equal(releaseId, expected);
  assert.equal(digest(canonical(body)), releaseId, "Release manifest mismatch");
  assert.match(body.sourceSha, sha);
  for (const hash of [body.contentRevision, body.rendererDigest]) assert.match(hash, id);
  for (const [path, entry] of Object.entries(body.files)) {
    assert.match(path, safePath);
    assert.match(entry.sha256, id);
    assert.ok(Number.isSafeInteger(entry.size) && entry.size > 0);
  }
  for (const path of ["index.html", "en/index.html", "zh-hant/index.html", "sitemap.xml",
    "assets/bulletins.json", "assets/sermon-weeks.json", "images/giving-zelle.webp"]) {
    assert.ok(body.files[path], "Missing required public file " + path);
  }
  return manifest;
}
