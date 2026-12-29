// Storage format 3. Native documents expose current records to operators.
// A release pins four immutable page trees, never a query over mutable rows.
import assert from "node:assert/strict";
import { canonical, collections, digest, id, sha } from "./release.mjs";
import { validateShape } from "./workspace.mjs";

const paths = { events: "events", lessons: "sundaySchoolLessons", sermons: "sermons" };
const kinds = [...Object.keys(collections), "media"];
const pageCollection = "websiteContentPages";
const fanout = 128;
export const pageTarget = 128 * 1024;
export const pageLimit = 900_000;

export class ContentSizeError extends Error {
  constructor() {
    super("An individual published record exceeds the document budget");
  }
}

// Firestore measures UTF-8 strings plus one byte, document names plus 16,
// and 32 bytes of document/map overhead. Indexes are budgeted separately.
const stringBytes = value => Buffer.byteLength(value) + 1;
const documentBytes = path => path.split("/").reduce((n, key) => n + stringBytes(key), 16 + 32);
const pageOverhead = documentBytes(pageCollection + "/" + "0".repeat(64)) + stringBytes("payload") + 1;
function checkSize(bytes) {
  if (bytes >= pageLimit) throw new ContentSizeError();
  return bytes;
}

function nativeValue(value, size, depth = 0) {
  if (value === null || typeof value === "boolean") {
    size.bytes++;
    return value === null ? { nullValue: null } : { booleanValue: value };
  }
  if (typeof value === "string") {
    assert(value.isWellFormed());
    size.bytes += stringBytes(value);
    return { stringValue: value };
  }
  if (typeof value === "number") {
    assert(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
    size.bytes += 8;
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  assert(depth < 20);
  if (Array.isArray(value)) {
    const values = value.map(item => {
      assert(!Array.isArray(item));
      return nativeValue(item, size, depth + 1);
    });
    return { arrayValue: values.length ? { values } : {} };
  }
  assert(value && Object.getPrototypeOf(value) === Object.prototype);
  size.bytes += 32;
  const fields = nativeFields(value, size, depth + 1);
  return { mapValue: Object.keys(fields).length ? { fields } : {} };
}

function nativeFields(row, size, depth = 0) {
  return Object.fromEntries(Object.entries(row).map(([name, value]) => {
    assert(/^[a-zA-Z][a-zA-Z0-9_]*$/.test(name) && !["constructor", "prototype"].includes(name));
    size.bytes += stringBytes(name);
    return [name, nativeValue(value, size, depth)];
  }));
}

function keyOf(kind, row) {
  const key = row[collections[kind]];
  assert(typeof key === "string" && (kind === "sermons"
    ? /^\d{4}-\d{2}-\d{2}$/.test(key)
    : key.length <= 80 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)));
  return key;
}

function currentRecord(kind, row, serialized) {
  const path = paths[kind] + "/" + keyOf(kind, row);
  // The writer stamps lastChangedSha only on rows that actually changed.
  const size = { bytes: documentBytes(path) + stringBytes("_publication") +
    stringBytes("lastChangedSha") + stringBytes("0".repeat(40)) };
  const fields = nativeFields(row, size);
  fields._publication = nativeValue({ state: "active", digest: digest(serialized) }, size);
  return { path, fields, bytes: checkSize(size.bytes) };
}

export function currentRecords(content) {
  assert.equal(content.version, 2);
  validateShape(content);
  const records = new Map();
  for (const kind of Object.keys(collections)) {
    for (const row of content[kind].items) {
      const { path, fields } = currentRecord(kind, row, canonical(row));
      records.set(path, fields);
    }
  }
  return records;
}

function mediaKey(entry) {
  assert(Array.isArray(entry) && entry.length === 2);
  assert.match(entry[0], /^[A-Za-z0-9_-]+\.(?:jpe?g|webp|png)$/);
  assert.match(entry[1], id);
  return entry[0];
}

function page(kind, level, items, count) {
  return { version: 3, kind, level, items, count };
}

// Boundaries based on stable keys let a size-changing edit or removal
// resynchronize at the next anchor. The hard byte boundary still applies.
function tree(kind, rows, save, measure) {
  let nodes = [], items = [], bytes = pageOverhead + 96;
  function flush() {
    nodes.push(save(page(kind, 0, items, items.length)));
    items = [];
    bytes = pageOverhead + 96; // more than the largest leaf envelope
  }
  for (const row of rows) {
    const key = kind === "media" ? mediaKey(row) : keyOf(kind, row);
    const serialized = canonical(row);
    if (kind !== "media") measure(currentRecord(kind, row, serialized).bytes);
    const n = Buffer.byteLength(serialized) + 1;
    if (items.length && bytes + n > pageTarget) flush();
    items.push(row);
    bytes += n;
    if (parseInt(digest(key).slice(0, 2), 16) % 64 === 0) flush();
  }
  if (items.length || !nodes.length) flush();
  for (let level = 1; nodes.length > 1; level++) {
    const parents = [];
    for (let i = 0; i < nodes.length; i += fanout) {
      const group = nodes.slice(i, i + fanout);
      parents.push(save(page(kind, level, group, group.reduce((n, child) => n + child.count, 0))));
    }
    nodes = parents;
  }
  return nodes[0].hash;
}

export function packContent(content, media) {
  assert.equal(content.version, 2);
  validateShape(content);
  const roots = {}, pages = new Map();
  let maxDocumentBytes = 0;
  function measure(n) { maxDocumentBytes = Math.max(maxDocumentBytes, n); }
  function save(value) {
    const payload = canonical(value);
    measure(checkSize(pageOverhead + Buffer.byteLength(payload)));
    const hash = digest(payload);
    pages.set(hash, { payload: { stringValue: payload } });
    return { hash, count: value.count };
  }
  for (const kind of kinds) {
    const rows = kind === "media" ? Object.keys(media).sort().map(key => [key, media[key]]) : content[kind].items;
    roots[kind] = tree(kind, rows, save, measure);
  }
  return { roots, pages, maxDocumentBytes };
}

function readPage(fields, { kind, hash, count, level }) {
  assert.deepEqual(Object.keys(fields), ["payload"]);
  const payload = fields.payload.stringValue;
  const bytes = checkSize(pageOverhead + Buffer.byteLength(payload));
  assert.equal(digest(payload), hash, "Unexpected page digest");
  const value = JSON.parse(payload);
  const { items } = value;
  assert(Number.isSafeInteger(value.level) && value.level >= 0 && value.level <= 8);
  assert(Number.isSafeInteger(value.count) && value.count >= 0 && Array.isArray(items));
  if (level !== undefined) assert.equal(value.level, level);
  if (count !== undefined) assert.equal(value.count, count);
  assert(canonical(page(kind, value.level, items, value.count)) === payload, "Unexpected page shape");
  if (value.level === 0) {
    assert.equal(items.length, value.count);
    assert(items.length <= 1 || bytes <= pageTarget);
  } else {
    assert(items.length > 0 && items.length <= fanout && bytes <= pageTarget);
    let total = 0;
    for (const child of items) {
      assert.deepEqual(Object.keys(child).sort(), ["count", "hash"]);
      assert.match(child.hash, id);
      assert(Number.isSafeInteger(child.count) && child.count > 0);
      total += child.count;
    }
    assert.equal(total, value.count);
  }
  return value;
}

export async function unpackContent(roots, sourceSha, doc) {
  assert.match(sourceSha, sha);
  assert.deepEqual(Object.keys(roots).sort(), [...kinds].sort());
  const rows = Object.fromEntries(kinds.map(kind => [kind, []]));
  const seen = new Set();
  // Breadth first, preserving sibling order independent of response timing.
  // Check all references before allowing them into a Firestore path.
  let queue = kinds.map(kind => ({ kind, hash: roots[kind] }));
  while (queue.length) {
    const next = [];
    for (let i = 0; i < queue.length; i += 6) {
      const batch = queue.slice(i, i + 6);
      for (const { hash } of batch) {
        assert.match(hash, id);
        assert(!seen.has(hash), "Duplicate page reference");
        seen.add(hash);
      }
      const docs = await Promise.all(batch.map(ref => doc(pageCollection + "/" + ref.hash)));
      for (const [j, result] of docs.entries()) {
        assert(result?.fields, "Missing content page");
        const { kind } = batch[j];
        const { items, level } = readPage(result.fields, batch[j]);
        if (level === 0) rows[kind].push(...items);
        else for (const child of items) next.push({ ...child, kind, level: level - 1 });
      }
    }
    queue = next;
  }
  const content = { version: 2, sourceSha };
  for (const kind of Object.keys(collections)) {
    for (const row of rows[kind]) keyOf(kind, row);
    content[kind] = { version: 1, items: rows[kind] };
  }
  validateShape(content);
  let previous = "";
  for (const entry of rows.media) {
    const key = mediaKey(entry);
    assert(previous < key, "Duplicate or unordered media");
    previous = key;
  }
  return { content, media: Object.fromEntries(rows.media) };
}
