// Small, immutable routing projections. The root is written with the release.
// Titles, descriptions, service programs etc. come from native records on demand.
import assert from "node:assert/strict";
import { canonical, collections, digest, id, records, sha } from "./release.mjs";
import { validateShape } from "./workspace.mjs";
import { readRevision } from "./direct-read.mjs";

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
