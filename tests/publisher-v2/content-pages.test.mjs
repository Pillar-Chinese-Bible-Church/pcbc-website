import assert from "node:assert/strict";
import test from "node:test";
import {
  ContentSizeError, currentRecords, packContent, pageLimit, pageTarget, unpackContent,
} from "../../google/content-pages.mjs";
import { canonical, digest } from "../../google/release.mjs";
import { indexRevision } from "../../google/direct-read.mjs";
import { fixture } from "../rendering-pilot/fixture.mjs";

function source(pages) {
  return path => {
    assert.match(path, /^websiteContentPages\/[a-f0-9]{64}$/);
    const fields = pages.get(path.split("/")[1]);
    return fields && { fields };
  };
}

function page(pages, hash) {
  return JSON.parse(pages.get(hash).payload.stringValue);
}

// Re-address a malformed page. Detecting these cases requires validating
// internal structure in addition to verifying the outer digest.
function insert(pages, value) {
  const payload = canonical(value);
  const hash = digest(payload);
  pages.set(hash, { payload: { stringValue: payload } });
  return hash;
}

test("native documents preserve dates, lesson IDs, optional fields, bulletin arrays and Firestore types", async () => {
  const { content } = fixture();
  const event = content.events.items[0];
  event.image_position = { x: 17, y: 22.5 };
  const service = content.sermons.items[1];
  service.bulletin.announcements = [];
  const records = currentRecords(content);
  const fields = records.get("events/" + event.slug);
  assert.deepEqual(fields.image_position.mapValue.fields, { x: { integerValue: "17" }, y: { doubleValue: 22.5 } });
  assert.deepEqual(fields.joining.mapValue.fields.zh, { stringValue: event.joining.zh });
  assert.deepEqual(fields.sample, { booleanValue: false });
  assert.deepEqual(fields._publication.mapValue.fields, {
    state: { stringValue: "active" }, digest: { stringValue: digest(canonical(event)) },
  });
  assert.deepEqual(records.get("sermons/" + service.date).bulletin.mapValue.fields.announcements, { arrayValue: {} });
  const sameDay = content.lessons.items.filter(row => row.date === "2026-12-05");
  assert.equal(sameDay.length, 2);
  for (const lesson of sameDay) {
    const record = records.get("sundaySchoolLessons/" + lesson.id);
    assert.equal(record.date.stringValue, lesson.date);
    assert.equal(record.slides_url?.stringValue, lesson.slides_url);
  }
  const { roots, pages } = packContent(content, {});
  const restored = await unpackContent(roots, content.sourceSha, source(pages));
  assert.deepEqual(restored, { content, media: {} });
});

test("twenty years of weekly services and lessons round-trip through multiple levels in editorial order", async t => {
  const { content } = fixture();
  const sermon = content.sermons.items[1], lesson = content.lessons.items[0], media = {};
  content.sermons.items = [];
  content.lessons.items = [];
  const title = { en: "A service", zh: "主日".repeat(2800) };
  for (let at = Date.UTC(2007, 0, 7); at < Date.UTC(2027, 0, 1); at += 7 * 86_400_000) {
    const date = new Date(at).toISOString().slice(0, 10);
    const sha256 = digest(date);
    media["bulletin-" + sha256 + ".jpg"] = sha256;
    const email_cover = { width: 1240, height: 530, sha256 };
    content.sermons.items.push({ ...sermon, date, title, bulletin: { ...sermon.bulletin, email_cover } });
    content.lessons.items.push({ ...lesson, date, id: "weekly-" + date });
  }
  content.lessons.items.reverse();
  const before = indexRevision(content, media);
  const { roots, pages, maxDocumentBytes } = packContent(content, media);
  assert(page(pages, roots.sermons).level >= 2);
  assert(maxDocumentBytes <= pageTarget);
  let bytes = 0, reads = 0, loading = 0, peak = 0;
  for (const [hash, { payload }] of pages) {
    assert.equal(digest(payload.stringValue), hash);
    bytes += Buffer.byteLength(payload.stringValue);
  }
  assert(bytes > 1024 * 1024);
  t.diagnostic(`${content.sermons.items.length} weeks, ${bytes} page bytes, largest document ${maxDocumentBytes} bytes`);
  const get = source(pages);
  const restored = await unpackContent(roots, content.sourceSha, async path => {
    reads++;
    peak = Math.max(peak, ++loading);
    if (reads % 2) await Promise.resolve();
    loading--;
    return get(path);
  });
  assert.equal(reads, pages.size);
  assert(peak <= 6);
  assert.equal(indexRevision(restored.content, restored.media), before);
  const selected = 512;
  content.sermons.items[selected].title = { ...title, en: "A meeting" };
  const edited = packContent(content, media);
  assert.notEqual(edited.roots.sermons, roots.sermons);
  for (const kind of ["events", "lessons", "media"]) assert.equal(edited.roots[kind], roots[kind]);
  const changed = [...edited.pages.keys()].filter(hash => !pages.has(hash));
  assert.equal(changed.length, 1 + page(pages, roots.sermons).level);
});

test("a large single row gets its own page, but oversized leaves and native documents fail independently", async () => {
  const { content } = fixture();
  const row = content.sermons.items[0];
  row.title = { zh: "讲".repeat(60_000), en: "Long" };
  const { roots, pages, maxDocumentBytes } = packContent(content, {});
  assert(maxDocumentBytes > pageTarget && maxDocumentBytes < pageLimit);
  assert.equal((await unpackContent(roots, content.sourceSha, source(pages))).content.sermons.items[0].title.zh, row.title.zh);
  row.title.zh = "讲".repeat(300_000);
  assert.throws(() => currentRecords(content), ContentSizeError);
  assert.throws(() => packContent(content, {}), ContentSizeError);
  row.title.zh = "\n".repeat(460_000);
  assert.doesNotThrow(() => currentRecords(content));
  assert.throws(() => packContent(content, {}), ContentSizeError);
});

test("empty collections retain distinct typed roots and reject missing, corrupt or substituted pages", async () => {
  const { content } = fixture();
  for (const kind of ["events", "sermons", "lessons"]) content[kind].items = [];
  const { roots, pages } = packContent(content, {});
  assert.equal(pages.size, 4);
  const read = (patch = {}) => unpackContent({ ...roots, ...patch }, content.sourceSha, source(pages));
  assert.deepEqual(await read(), { content, media: {} });
  await assert.rejects(read({ events: roots.lessons, lessons: roots.events }), /page shape/);
  await assert.rejects(read({ events: "a".repeat(64) }), /Missing content page/);
  await assert.rejects(unpackContent({ ...roots, events: "../website/active" }, content.sourceSha,
    () => assert.fail("Invalid reference was fetched")), /did not match/);
  pages.get(roots.events).payload.stringValue += " ";
  await assert.rejects(read(), /page digest/);
});

test("invalid child references, counts, duplicate keys and media paths cannot enter a verified release", async () => {
  const { content } = fixture();
  const { roots, pages } = packContent(content, {});
  const read = (kind, body) => unpackContent({ ...roots, [kind]: insert(pages, body) }, content.sourceSha, source(pages));
  const leaf = page(pages, roots.events);
  const child = { hash: roots.events, count: leaf.count };
  const branch = { ...leaf, level: 1, items: [child] };
  for (const bad of [
    { ...branch, count: 0 }, { ...branch, level: 2 },
    { ...branch, items: [{ ...child, hash: "../website/active" }] },
    { ...branch, items: [child, child], count: 2 },
    { ...branch, items: Array(129).fill(child), count: 129 },
    { ...leaf, items: [...leaf.items, ...leaf.items], count: 2 },
    { ...leaf, items: [{ ...leaf.items[0], published: false }] },
  ]) await assert.rejects(read("events", bad));
  const media = page(pages, roots.media);
  const image = ["event-welcome.jpg", digest("poster")];
  await assert.rejects(read("media", { ...media, items: [image, image], count: 2 }), /Duplicate/);
  assert.throws(() => packContent(content, { "../image.jpg": image[1] }));
  for (const patch of [
    { slug: "../website/active" }, { slug: "__reserved__" }, { _publication: {} },
    { image_position: { x: Infinity } }, { title: { en: "\ud800" } }, { nested: [[]] },
  ]) {
    content.events.items = [{ ...leaf.items[0], ...patch }];
    assert.throws(() => currentRecords(content));
    assert.throws(() => packContent(content, {}));
  }
});
