// Shared by the opt-in reader, publisher and full recovery. Public objects
// are reachable only through the validated active release and its index.
import assert from "node:assert/strict";
import { canonical, digest, id, sha, imageOverlap, overlapIndex, overlapLimit, variant } from "./release.mjs";
import { releaseReader } from "./storage.mjs";

export const original = /^images\/(?:bulletin-([a-f0-9]{64})\.jpg|event-[a-z0-9]+(?:-[a-z0-9]+)*-([a-f0-9]{16})\.(?:jpe?g|webp|png))$/;
export const indexLimit = 4 << 20;
const keys = ["sourceSha", "contentRevision", "rendererDigest", "websiteBuild", "staticReleaseId", "calendarAt", "assetDigest"];
const hash = value => digest(canonical(value));
export function dataIdentity(fields) {
  assert.equal(fields.directVersion.integerValue, "2");
  const values = Object.fromEntries(keys.map(k => [k, fields[k].stringValue]));
  for (const k of keys) if (k !== "calendarAt") assert.match(values[k], k === "sourceSha" ? sha : id);
  assert.equal(new Date(values.calendarAt).toISOString(), values.calendarAt);
  assert.equal(values.websiteBuild, values.rendererDigest);
  assert.equal(fields.releaseId.stringValue, hash({ directVersion: 2, ...values }));
  assert.notEqual(values.staticReleaseId, fields.releaseId.stringValue);
  return values;
}

export function dataFields(values) {
  const releaseId = hash({ directVersion: 2, ...values });
  const fields = { directVersion: { integerValue: "2" }, releaseId: { stringValue: releaseId } };
  for (const k of keys) fields[k] = { stringValue: values[k] };
  dataIdentity(fields);
  return fields;
}

export function verifiedIndex(index, base) {
  assert.deepEqual(Object.keys(index).sort(), ["expires", "files", "posters", "version"]);
  const { version, files, expires, posters } = index;
  assert.equal(version, 1);
  for (const map of [files, expires, posters]) assert(map && typeof map === "object" && !Array.isArray(map));
  assert(Buffer.byteLength(canonical(index)) <= indexLimit);
  for (const [name, entry] of Object.entries(files)) {
    assert.deepEqual(Object.keys(entry).sort(), ["sha256", "size"]);
    assert.match(entry.sha256, id);
    assert(Number.isSafeInteger(entry.size) && entry.size > 0);
    if (!variant.test(name)) {
      const match = original.exec(name);
      assert(match && entry.sha256.startsWith(match[1] ?? match[2]));
    }
    if (Object.hasOwn(base, name)) assert.deepEqual(base[name], entry);
  }
  for (const name of Object.keys(base)) if (original.test(name)) assert(Object.hasOwn(files, name));
  const active = new Set();
  for (const [name, paths] of Object.entries(posters)) {
    assert(name.startsWith("images/event-") && Object.hasOwn(files, name));
    assert(Array.isArray(paths) && paths.length && new Set(paths).size === paths.length);
    for (const path of paths) {
      assert(typeof path === "string" && variant.test(path) && Object.hasOwn(files, path));
      active.add(path);
    }
  }
  assert(Object.keys(expires).length <= overlapLimit.count);
  let size = 0;
  for (const [path, until] of Object.entries(expires)) {
    assert(variant.test(path) && Object.hasOwn(files, path) && !active.has(path));
    assert(Number.isSafeInteger(until) && until > 0);
    size += files[path].size;
  }
  assert(size <= overlapLimit.bytes);
  for (const name of Object.keys(files))
    if (variant.test(name)) assert(active.has(name) || Object.hasOwn(expires, name) || Object.hasOwn(base, name));
  return index;
}

export async function staticBase(source, pointer) {
  const fields = pointer.fields;
  const isData = fields.directVersion.integerValue === "2";
  const pin = isData ? dataIdentity(fields).staticReleaseId : fields.releaseId.stringValue;
  const base = await releaseReader(source)(pin);
  if (!isData) {
    assert.equal(fields.directVersion.integerValue, "1");
    for (const name of ["sourceSha", "contentRevision", "rendererDigest"])
      assert.equal(base.manifest[name], fields[name].stringValue);
  }
  return base;
}

function imagePaths(tags) {
  const paths = new Set();
  for (const tag of tags) {
    for (const key of ["src", "srcset"]) {
      const attr = tag.getAttribute(key);
      if (!attr) continue;
      for (const item of attr.split(",")) paths.add(item.trim().split(/\s+/)[0]);
    }
  }
  return paths;
}

// The shared home and about templates render the Git artwork in every locale.
// Check exact widths in the verified base, excluding dynamic event cards. A
// gallery can share the poster's bytes but only some of its responsive sizes.
export async function staticVariants(base) {
  const { parseHTML } = await import("linkedom");
  const pages = await Promise.all(["index.html", "about/index.html"].map(name => base.bytes(name)));
  const paths = new Set();
  for (const html of pages) {
    const { document } = parseHTML(html.toString());
    for (const card of document.querySelectorAll(".event-card")) card.remove();
    for (const path of imagePaths(document.querySelectorAll("img, source")))
      if (path.startsWith("/") && variant.test(path.slice(1))) paths.add(path.slice(1));
  }
  return paths;
}

// Read only the approved detail page. The same lookup supplies both the
// initial data-release inventory and the full-release reader.
export async function posterPaths(base, slug) {
  const { parseHTML } = await import("linkedom");
  const html = (await base.bytes("events/" + slug + "/index.html")).toString();
  const { document } = parseHTML(html);
  const tags = document.querySelectorAll(".event-description img, .event-description source");
  return [...imagePaths(tags)].map(path => {
    assert(path.startsWith("/") && variant.test(path.slice(1)));
    assert(Object.hasOwn(base.manifest.files, path.slice(1)));
    return path.slice(1);
  }).sort();
}

export async function priorIndex(source, pointer, view, base) {
  const { files, eventEnds } = base.manifest;
  if (pointer.fields.directVersion.integerValue === "2") {
    const { assetDigest } = dataIdentity(pointer.fields);
    const bytes = await source.asset(assetDigest);
    assert(bytes.length <= indexLimit && digest(bytes) === assetDigest);
    const index = JSON.parse(bytes);
    assert.equal(canonical(index), bytes.toString());
    return verifiedIndex(index, files);
  }
  const expires = await imageOverlap(files, base.bytes);
  const index = { version: 1, files: {}, expires, posters: {} };
  for (const [path, entry] of Object.entries(files))
    if (original.test(path) || variant.test(path)) index.files[path] = entry;
  // Bootstrap only. Read the verified detail pages to associate each active
  // poster with its resized files without re-encoding every existing image.
  for (const row of view.content.events.items) {
    if (!row.image || !Object.hasOwn(eventEnds, row.slug)) continue;
    const name = row.image.slice(1);
    if (!original.test(name)) continue;
    assert.equal(files[name].sha256, view.media[name.slice(7)]);
    index.posters[name] = await posterPaths(base, row.slug);
  }
  return verifiedIndex(index, files);
}

// Suppress all dated aliases and old resized files from the base. Only the
// current approved bulletin can select its email cover. Keep originals for
// immutable links that may have been sent by an earlier publication.
export function bindAssets(source, pointer, view, base, index, now, media) {
  const files = { ...base.manifest.files };
  for (const path of Object.keys(files))
    if (variant.test(path) || /^images\/bulletins\/\d/.test(path) || path === overlapIndex) delete files[path];
  Object.assign(files, index.files);
  const deadlines = Buffer.from(canonical(index.expires));
  if (Object.keys(index.expires).length) files[overlapIndex] = { size: deadlines.length, sha256: digest(deadlines) };
  const aliases = new Map();
  for (const [name, hash] of Object.entries(view.media))
    if (name.startsWith("bulletin-")) assert.equal(index.files["images/" + name]?.sha256, hash);
  for (const row of view.content.sermons.items) {
    if (!row.bulletin) continue;
    const name = "images/bulletins/" + row.date + "/cover.jpg";
    const cover = row.bulletin.email_cover;
    const target = cover ? "images/bulletin-" + cover.sha256 + ".jpg" : "images/bulletins/default.jpg";
    assert(files[target] && (!cover || files[target].sha256 === cover.sha256));
    aliases.set(name, target);
    files[name] = files[target];
  }
  for (const row of view.content.events.items) {
    if (!row.image || Date.parse(row.end) <= now) continue;
    const name = row.image.slice(1);
    assert(Object.hasOwn(index.posters, name));
    assert.equal(index.files[name].sha256, view.media[name.slice(7)]);
  }
  const pending = new Map();
  async function bytes(path) {
    assert(Object.hasOwn(files, path));
    if (path === overlapIndex) return deadlines;
    const name = aliases.get(path) ?? path;
    const entry = files[name];
    if (!Object.hasOwn(index.files, name)) return base.bytes(name);
    // The current inventory still authorizes this path. Only share immutable
    // media by its full hash, never the index, manifests, contact or HTML.
    const cached = media?.get(entry.sha256);
    if (cached && cached.length === entry.size) return cached;
    if (!pending.has(name)) pending.set(name, (async () => {
      const body = base.manifest.files[name] ? await base.bytes(name) : await source.asset(entry.sha256);
      assert(body.length === entry.size && digest(body) === entry.sha256);
      media?.save(entry.sha256, body);
      return body;
    })().finally(() => pending.delete(name)));
    return pending.get(name);
  }
  return { manifest: { ...view.summary, rendererDigest: pointer.fields.rendererDigest.stringValue, files }, bytes,
    posterPaths: name => index.posters["images/" + name] };
}
