import test from "node:test";
import assert from "node:assert/strict";
import { at, end, fixture, memory, changes } from "./fixture.mjs";
import { pilotReader } from "../../pilot/reader.mjs";
import { privatePilot } from "../../pilot/preview.mjs";
import { windowFor } from "../../pilot/window.mjs";
import { candidate } from "../../google/direct-content.mjs";

const build = "e".repeat(64), pin = "c".repeat(64);
const detail = "/en/sunday-school/lift-my-eyes/";
const request = (path, method) => new Request("https://pillarcbc.org" + path, { method });
function setup(options = {}) {
  let time = at;
  const data = fixture(), store = memory(data);
  const config = { store, clock: () => time, build, calendarAt: at, contactKey: "offline", ...options };
  const reader = pilotReader(config);
  return { store, data, config, get: (path, method) => reader(request(path, method)), tick: now => time = now };
}
const policy = response => response.headers.get("Cache-Control");

test("one verified snapshot, shared render, scoped cache and eviction", async () => {
  let count = 0;
  const { get, store } = setup({ maxPages: 1, onRender: () => count++ });
  const pages = await Promise.all(Array.from({ length: 8 }, () => get(detail)));
  assert.ok(pages.every(page => page.ok && page.headers.get("X-PCBC-Release") === pin));
  assert.equal(count, 1);
  assert.equal(store.reads.filter(path => path.startsWith("websiteReleases/")).length, 1);
  store.reads.length = 0;
  const response = await get(detail + "?draft=1");
  assert.deepEqual(store.reads, ["website/active"]);
  assert.match(await response.text(), /data-video-id="preview0001"/);
  assert.match(policy(response), /s-maxage=30,/);
  assert.equal((await get(detail, "HEAD")).body, null);
  assert.equal(count, 1);
  await get(detail.slice(3));
  await get(detail);
  assert.equal(count, 3);
  const tiny = setup({ maxBytes: 10, onRender: () => count++ });
  await tiny.get(detail);
  await tiny.get(detail);
  assert.equal(count, 5);
});

test("outages, invalid snapshots, missing and private routes fail closed and recover", async () => {
  const { get, store } = setup();
  const active = store.docs.get("website/active");
  const entry = store.docs.get("websiteReleases/" + pin).fields;
  const json = entry.contentJson.stringValue;
  entry.contentJson.stringValue = json.replace("preview0001", "changed0001");
  assert.equal((await get(detail)).status, 503);
  entry.contentJson.stringValue = json;
  assert.equal((await get(detail)).status, 200);
  store.docs.delete("website/active");
  const offline = await get(detail);
  assert.equal(offline.status, 503);
  assert.equal(policy(offline), "no-store");
  assert.equal(offline.headers.get("Retry-After"), "5");
  store.docs.set("website/active", active);
  for (const path of ["/api/website-preview/abc/", "/_preview/", "/sunday-school/draft-only/", "/images/private.jpg"]) {
    const missing = await get(path);
    assert.equal(missing.status, 404);
    assert.equal(policy(missing), "no-store");
  }
  assert.equal((await get(detail, "POST")).status, 405);
});

test("activation during a render retries against one new revision, including removals", async () => {
  let next, renders = 0;
  const { get, store, data } = setup({ onRender() {
    if (++renders === 1) store.docs.set("website/active", next.docs.get("website/active"));
  } });
  const input = (await changes(data, pin)).lesson;
  next = memory(candidate(data, input, at, build), "d".repeat(64));
  for (const [key, value] of next.docs) if (key !== "website/active") store.docs.set(key, value);
  const response = await get(detail);
  assert.equal(response.headers.get("X-PCBC-Release"), "d".repeat(64));
  assert.match(await response.text(), /data-video-id="example1234"/);
  assert.equal(renders, 2);
  const removed = memory(candidate(data, { ...input, row: null }, at, build), "f".repeat(64));
  for (const [key, value] of removed.docs) store.docs.set(key, value);
  assert.equal((await get(detail)).status, 404);
  assert.doesNotMatch(await (await get("/sitemap.xml")).text(), /lift-my-eyes/);
});

test("expiry during render, warm TTL and last-event navigation", async () => {
  const boundary = Date.parse(end);
  const { get, tick } = setup({ onRender(name) {
    if (name === "events/welcome/index.html") tick(boundary);
  } });
  assert.match(await (await get(detail)).text(), /data-events-nav/);
  tick(boundary - 3900);
  assert.match(policy(await get(detail)), /s-maxage=3,/);
  tick(boundary - 999);
  assert.equal(policy(await get(detail)), "no-store");
  assert.equal((await get("/events/welcome/")).status, 404);
  for (const prefix of ["", "/en", "/zh-hant"]) {
    const alias = prefix + "/events/welcome";
    const redirect = await get(alias);
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("Location"), alias + "/");
    assert.equal((await get(alias + "/")).status, 404);
  }
  assert.equal((await get("/events/welcome/calendar.ics")).status, 404);
  assert.doesNotMatch(await (await get("/sitemap.xml")).text(), /events\/welcome/);
  for (const path of [detail, "/", "/about/"]) assert.doesNotMatch(await (await get(path)).text(), /data-events-nav/);
});

test("Pacific rollover handles DST, bulletin redirects, archive search and sitemap", async () => {
  for (const [from, to] of [["2026-03-08T08:00Z", "2026-03-09T07:00Z"], ["2026-11-01T07:00Z", "2026-11-02T08:00Z"]])
    assert.equal(windowFor(fixture().content, Date.parse(from)).until, Date.parse(to));
  const { get, tick } = setup();
  const monday = Date.parse("2026-12-28T08:00Z");
  tick(monday - 1000);
  assert.match(policy(await get(detail)), /s-maxage=1,/);
  assert.equal((await get("/en/bulletin/")).headers.get("Location"), "/en/sermons/2026-12-27/bulletin/");
  assert.doesNotMatch(await (await get("/sitemap.xml")).text(), /2027-01-03/);
  tick(monday);
  assert.equal((await get("/en/bulletin/")).headers.get("Location"), "/en/sermons/2027-01-03/bulletin/");
  assert.equal((await (await get("/sermons/search.json")).json())[0].date, "2026-12-27");
  assert.match(await (await get("/sitemap.xml")).text(), /2027-01-03/);
  assert.equal((await get("/sermons/?date=2026-12-27")).headers.get("Location"), "/sermons/#past-sermons");
});

test("private proof covers draft, base, build, window and exact output without public mutation", async () => {
  const { get, config, data, tick } = setup();
  const api = privatePilot(config);
  const { lesson, bulletin } = await changes(data, pin);
  const proof = await api.preview(bulletin);
  const path = "/en/sermons/2026-12-27/bulletin/";
  assert.match(proof.pages[path], /Private meeting/);
  assert.doesNotMatch(await (await get(path)).text(), /Private meeting/);
  assert.equal((await get("/images/" + Object.keys(bulletin.media)[0])).status, 404);
  await api.verify(bulletin, proof);
  await assert.rejects(api.verify(lesson, proof));
  await assert.rejects(api.verify(bulletin, { ...proof, pages: {} }));
  await assert.rejects(privatePilot({ ...config, build: "0".repeat(64) }).verify(bulletin, proof));
  await assert.rejects(api.preview({ ...bulletin, baseReleaseId: "0".repeat(64) }));
  const wrong = structuredClone(bulletin);
  wrong.row.bulletin.announcements[0].image.width++;
  await assert.rejects(api.preview(wrong));
  tick(Date.parse(end));
  await assert.rejects(api.verify(bulletin, proof));
  const refreshed = await api.preview(bulletin);
  tick(Date.parse("2026-12-28T08:00Z"));
  await assert.rejects(api.verify(bulletin, refreshed));
});

test("lesson removal previews only the three affected lists and leaves public detail intact", async () => {
  const { config, data, get } = setup();
  const service = privatePilot(config);
  const { lesson } = await changes(data, pin);
  const input = { ...lesson, row: null };
  const proof = await service.preview(input);
  assert.deepEqual(Object.keys(proof.pages).sort(), ["/en/sunday-school/", "/sunday-school/", "/zh-hant/sunday-school/"]);
  for (const page of Object.values(proof.pages)) assert.doesNotMatch(page, /lift-my-eyes/);
  await service.verify(input, proof);
  assert.equal((await get(detail)).status, 200);
});
