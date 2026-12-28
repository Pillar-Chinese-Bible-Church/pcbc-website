import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalHandler } from "./canonical-reader.mjs";
import { apex, verifyActiveForm } from "./canonical.mjs";
import { websiteFromRelease } from "./reader.mjs";
import { digest } from "./release.mjs";
import { releaseReader } from "./storage.mjs";
import { approved } from "../pilot/snapshot.mjs";
import { pilotReader } from "../pilot/reader.mjs";
import { sermonData, sermonArchiveWeeks } from "../lib/sermons.js";
import { sundayWindow } from "../lib/sermon-calendar.js";
import { eventCalendar } from "../lib/event-calendar.js";

// A v1 pointer has no calendarAt. Recover the exact UTC stamp from a
// manifest-verified ICS object. Never substitute the current clock.
async function calendarStamp(release, view, now) {
  const { eventEnds, files } = release.manifest;
  const events = new Map(view.content.events.items.map(row => [row.slug, row]));
  let stamp;
  for (const [slug, end] of Object.entries(eventEnds)) {
    const event = events.get(slug);
    assert(event && Date.parse(event.end) === end);
    const path = "events/" + slug + "/calendar.ics";
    assert(Object.hasOwn(files, path));
    const bytes = await release.bytes(path);
    const [, day, time] = bytes.toString().match(/^DTSTAMP:(\d{8})T(\d{6})Z\r?$/m);
    stamp ??= Date.parse(day.slice(0,4) + "-" + day.slice(4,6) + "-" + day.slice(6) + "T" +
      time.slice(0,2) + ":" + time.slice(2,4) + ":" + time.slice(4) + "Z");
    assert.equal(bytes.toString(), eventCalendar(event, apex, stamp));
  }
  for (const row of events.values())
    if (Date.parse(row.end) > now) assert(Object.hasOwn(eventEnds, row.slug));
  return stamp ?? now;
}

async function pinned(source, settings) {
  const pointer = await source.doc("website/active");
  const release = await releaseReader(source)(settings.pin);
  const { manifest } = release;
  for (const key of ["sourceSha", "contentRevision", "rendererDigest", "releaseId"])
    assert.equal(manifest[key], pointer.fields[key].stringValue);
  await verifyActiveForm(release, settings.contactKey);
  return { release, pointer };
}

// Same applied v1 canonical and weekly response code as the deployed reader.
// Separate auth, object caches and pointer reads from the candidate.
export async function staticReference(source, settings, clock) {
  const { release } = await pinned(source, settings);
  const render = websiteFromRelease(async () => release, clock, { RECAPTCHA_SITE_KEY: settings.contactKey });
  return canonicalHandler(async () => {
    await source.doc("website/active");
    return { manifest: release.manifest, render, build: settings.baseBuild };
  });
}

export async function shadowReader(source, settings, clock = Date.now, onRender) {
  const { build, contactKey } = settings;
  const { release, pointer } = await pinned(source, settings);
  const view = await approved(source, pointer, build);
  const calendarAt = await calendarStamp(release, view, clock());
  const { manifest } = release;
  const index = JSON.parse(await release.bytes("assets/sermon-weeks.json"));
  assert.match(index.weeks[0], /^\d{4}-\d{2}-\d{2}$/);
  const weekAt = Date.parse(index.weeks[0] + "T12:00:00Z");
  const sermons = sermonData(view.content.sermons, weekAt);
  assert(sermons.bulletinSunday <= sundayWindow(clock()).bulletinSunday);
  assert.deepEqual(index, { version: 1, weeks: sermonArchiveWeeks(sermons).map(row => row.week),
    dates: sermons.datedItems.map(row => row.date) });
  // A published poster may be read only from this release at the reviewed
  // filename and exact original hash. There is no publisher bucket fallback.
  const posters = new Map();
  for (const row of view.content.events.items) {
    if (!row.image || !Object.hasOwn(manifest.eventEnds, row.slug)) continue;
    const name = row.image.slice(1);
    const hash = view.media[name.slice("images/".length)];
    assert(name.startsWith("images/") && hash && manifest.files[name]?.sha256 === hash);
    posters.set("publisher-media/" + hash, name);
  }
  const store = { doc: source.doc, read: path => {
    assert(posters.has(path));
    return release.bytes(posters.get(path));
  } };
  for (const path of ["assets/giving.js", "images/favicon.svg", "images/logo-pillar.svg",
    "img/church-logo-white.png", "images/giving-zelle.webp", "assets/lesson-hills.webp"]) {
    const file = path.replace(/^img\//, "images/");
    assert.equal(digest(await release.bytes(path)), digest(readFileSync("src/" + file)));
  }
  const read = pilotReader({ store, clock, build, calendarAt, contactKey, onRender,
    pinnedV1: { weekAt, eventEnds: manifest.eventEnds }, assets: async () => release });
  const handle = async request => {
    const result = await read(request);
    if (new URL(request.url).pathname === "/assets/release.json" && result.ok) {
      try { await source.doc("website/active"); }
      catch { return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } }); }
    }
    return result;
  };
  return { handle, manifest, content: view.content };
}

// For a separately IAM-protected service only. Never forward host, tokens,
// credentials or cookies. The shadow marker carries its own build identity.
export function privateService(handle) {
  return async request => {
    const { pathname, search } = new URL(request.url);
    const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" };
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers });
    if (pathname.startsWith("//") || pathname.startsWith("/api/")) return new Response(null, { status: 404, headers });
    const response = await handle(new Request(apex + pathname + search, { method: request.method,
      headers: { "Accept-Language": request.headers.get("Accept-Language") ?? "" } }));
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    return response;
  };
}
