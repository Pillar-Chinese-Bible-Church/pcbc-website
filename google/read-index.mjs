// Small, immutable routing projections. The root is written with the release.
// Titles, descriptions, service programs etc. come from native records on demand.
import assert from "node:assert/strict";
import { canonical, collections, digest, id, records, sha } from "./release.mjs";
import { validateShape } from "./workspace.mjs";
import { readRevision, revisionSummary } from "./direct-read.mjs";

const tables = { sermons: "sermons", lessons: "sundaySchoolLessons", events: "events" };
const keyFor = (kind, row) => row[collections[kind]];
const names = Object.keys(collections);

function projection(kind, row) {
  if (kind === "sermons") return { date: row.date,
    ...(row.bulletin && { bulletin: row.bulletin.email_cover ? { email_cover: row.bulletin.email_cover } : {} }) };
  if (kind === "lessons") return { id: row.id, date: row.date };
  return { slug: row.slug, start: row.start, end: row.end, ...(row.image && { image: row.image }) };
}

function searchFields(kind, row) {
  const { date, title, speaker, id, series, slides_url, youtube_id, bulletin } = row;
  return kind === "lessons" ? { id, date, title, speaker, series, slides_url, youtube_id }
    : { date, title, speaker, ...(bulletin && { bulletin: { scripture: bulletin.scripture } }) };
}

export function packReadIndex(content, media) {
  validateShape(content);
  assert.equal(content.version, 2);
  const entries = records(content);
  const pages = new Map();
  function save(value) {
    const payload = canonical(value);
    assert(Buffer.byteLength(payload) < 895000, "Read index entry too large");
    const hash = digest(payload);
    pages.set(hash, { payload: { stringValue: payload } });
    return hash;
  }
  function chunks(rows) {
    const keys = [];
    let part = [], size = 2;
    for (const row of rows) {
      const length = Buffer.byteLength(canonical(row)) + 1;
      if (part.length && size + length > 120 * 1024) {
        keys.push(save(part));
        part = [];
        size = 2;
      }
      part.push(row);
      size += length;
    }
    if (part.length) keys.push(save(part));
    return keys;
  }
  const routes = {}, search = {};
  for (const kind of names) {
    const rows = content[kind].items;
    routes[kind] = chunks(rows.map(row => [projection(kind, row), entries[kind + "/" + keyFor(kind, row)]]));
    if (kind !== "events") search[kind] = chunks(rows.map(row => searchFields(kind, row)));
  }
  const root = save({ version: 1, routes, search, media: chunks(Object.entries(media).sort(([a],[b]) => a < b ? -1 : 1)) });
  return { root, pages };
}

export async function stageReadIndex(store, content, media, lease) {
  const { pages, root } = packReadIndex(content, media);
  const { batch } = await import("./release-store.mjs");
  await batch([...pages], ([hash, fields]) => store.stageReadIndex(hash, fields, lease), lease);
  return root;
}

function decode(value) {
  const [type] = Object.keys(value);
  assert.equal(Object.keys(value).length, 1);
  switch (type) {
    case "nullValue": return null;
    case "booleanValue": case "stringValue": return value[type];
    case "integerValue": case "doubleValue": {
      const n = Number(value[type]);
      assert(Number.isFinite(n) && (type !== "integerValue" || Number.isSafeInteger(n)));
      return n;
    }
    case "arrayValue": return (value.arrayValue.values ?? []).map(decode);
    case "mapValue": return object(value.mapValue.fields ?? {});
    default: throw Error("Unexpected document type");
  }
}
const object = fields => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decode(v)]));

export async function indexedView(source, pointer) {
  const f = pointer.fields;
  assert.equal(f.storageFormat.integerValue, "3");
  const releaseId = f.releaseId.stringValue, sourceSha = f.sourceSha.stringValue;
  assert.match(releaseId, id);
  assert.match(sourceSha, sha);
  async function read(hash) {
    assert.match(hash, id);
    const doc = await source.doc("websiteReadIndexes/" + hash);
    const payload = doc.fields.payload.stringValue;
    assert.equal(digest(payload), hash, "Damaged read index");
    return JSON.parse(payload);
  }
  async function list(parts) {
    const rows = [];
    for (let i = 0; i < parts.length; i += 6)
      for (const fragment of await Promise.all(parts.slice(i,i+6).map(read)))
        for (const row of fragment) rows.push(row);
    return rows;
  }
  const [{fields}, revision, root] = await Promise.all([
    source.doc("websiteReleases/" + releaseId), readRevision(source, sourceSha), read(f.readRoot.stringValue),
  ]);
  assert.equal(root.version, 1);
  assert(!fields.retiredInventory && !fields.contentJson);
  assert.deepEqual(fields.recordVersion, f.recordVersion);
  if (fields.readRoot || f.recordVersion) assert.deepEqual(fields.readRoot, f.readRoot);
  if (f.recordVersion !== undefined) {
    assert.deepEqual(f.recordVersion, { integerValue: "1" });
    assert.deepEqual(f.storageFormat, { integerValue: "3" });
    assert.equal(fields.contentRoots, undefined);
    assert.equal(f.contentRoots, undefined);
    assert.equal(f.contentJson, undefined);
    assert.equal(revision.contentVersion, 2);
    // Cutover can reuse the final dual-written revision. Its original
    // release stays a snapshot and cannot be relabeled as record-only.
    if (revision.recordVersion === undefined) {
      assert.notEqual(revision.releaseId, releaseId);
      if (revision.storageFormat === 3) assert.match(revision.mediaRoot, id);
      else {
        assert.equal(revision.storageFormat, undefined);
        assert.ok(revision.media);
      }
    }
  } else assert.equal(revision.recordVersion, undefined);
  const data = f.directVersion.integerValue === "2";
  assert(data || f.directVersion.integerValue === "1");
  for (const name of ["sourceSha","contentRevision","rendererDigest","releaseId","storageFormat",
    ...(data ? ["readRoot","websiteBuild","directVersion","calendarAt","staticReleaseId","assetDigest"] : [])])
    assert.deepEqual(fields[name], f[name]);
  assert.equal(revision.contentRevision, f.contentRevision.stringValue);
  if (revision.contentVersion === undefined) return null; // Historical settings handoff.
  assert.equal(revision.contentVersion, 2);

  const content = { version: 2, sourceSha }, signatures = {}, expected = new Map();
  const media = Object.fromEntries(await list(root.media));
  for (const [key, hash] of Object.entries(media)) {
    assert.match(key, /^[a-z0-9_-]+\.(?:jpe?g|png|webp)$/i);
    assert.match(hash, id);
    signatures["media/" + key] = hash;
  }
  await Promise.all(names.map(async kind => {
    const items = (await list(root.routes[kind])).map(([route, hash], order) => {
      assert.match(hash, id);
      const key = keyFor(kind, route);
      assert.match(key, kind === "sermons" ? /^\d{4}-\d{2}-\d{2}$/ : /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      const name = kind + "/" + key;
      assert(!expected.has(name));
      signatures[name] = hash;
      expected.set(name, { order, hash, route });
      return { ...route, published: true };
    });
    content[kind] = { version: 1, items };
  }));
  validateShape(content);
  assert.equal(digest(canonical(signatures)), revision.contentRevision, "Wrong record inventory");

  // The outside reader verifies the same generation again after rendering.
  // No caller can select an arbitrary Firestore path or bypass the digest.
  async function row(kind, reference) {
    const key = keyFor(kind, reference);
    const { order, hash, route } = expected.get(kind + "/" + key);
    const { fields: { _publication, ...body } } = await source.record(tables[kind] + "/" + key);
    const stamp = decode(_publication), item = object(body);
    assert.equal(stamp.state, "active");
    assert.match(stamp.lastChangedSha, sha);
    assert.equal(stamp.digest, digest(canonical(item)));
    assert.equal(digest(canonical({ order, row: item })), hash, "Record differs from approved release");
    assert(item.published === true && !item.sample);
    assert.equal(canonical(projection(kind, item)), canonical(route));
    return item;
  }
  async function search(kind) {
    const rows = await list(root.search[kind]);
    assert.equal(rows.length, content[kind].items.length);
    return rows.map((item,i) => {
      assert.equal(keyFor(kind, item), keyFor(kind, content[kind].items[i]));
      return { ...item, published: true };
    });
  }
  return { content, media, summary: { ...revisionSummary(revision), releaseId }, storageFormat: 3, records: { row, search } };
}

// Full private views preserve editorial order without listing unrelated
// documents, tombstones, or unpublished rows. Cap the total fan-out across
// all three collections, even for large archives.
export async function fullIndexedView(store, pointer) {
  const { content, media, summary, storageFormat, records } = await indexedView({
    doc: path => store.doc(path),
    record: path => store.record ? store.record(path) : store.doc(path),
  }, pointer);
  for (const kind of names) {
    const refs = content[kind].items;
    const items = [];
    for (let i = 0; i < refs.length; i += 6)
      items.push(...await Promise.all(refs.slice(i, i + 6).map(ref => records.row(kind, ref))));
    content[kind].items = items;
  }
  return { content, media, summary, storageFormat };
}
