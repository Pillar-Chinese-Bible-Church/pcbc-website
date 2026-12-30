import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicalHandler } from "./canonical-reader.mjs";
import { apex, verifyActiveForm } from "./canonical.mjs";
import { websiteFromRelease } from "./reader.mjs";
import { digest, imageOverlap } from "./release.mjs";
import { releaseReader } from "./storage.mjs";
import { activeFromSource } from "./canonical-active.mjs";
import { activeSelections, followSource } from "./shadow-google.mjs";
import { applyWindow, windowFor } from "../pilot/window.mjs";
import { sundayWindow } from "../lib/sermon-calendar.js";
import { eventCalendar } from "../lib/event-calendar.js";

// A v1 pointer has no calendarAt. Recover the exact UTC stamp from a
// manifest-verified ICS object. Never substitute the current clock.
async function calendarStamp(release, view, now) {
  const { eventEnds, files } = release.manifest;
  const events = new Map(view.content.events.items.map(row => [row.slug, row]));
  let stamp;
  await Promise.all(Object.entries(eventEnds).map(async ([slug, end]) => {
    const event = events.get(slug);
    assert(event && Date.parse(event.end) === end);
    const path = "events/" + slug + "/calendar.ics";
    assert(Object.hasOwn(files, path));
    const bytes = await release.bytes(path);
    const [, day, time] = bytes.toString().match(/^DTSTAMP:(\d{8})T(\d{6})Z\r?$/m);
    stamp ??= Date.parse(day.slice(0,4) + "-" + day.slice(4,6) + "-" + day.slice(6) + "T" +
      time.slice(0,2) + ":" + time.slice(2,4) + ":" + time.slice(4) + "Z");
    // The manifest already checked the bytes. In collection mode we compare
    // the rendered calendar when the specific record is requested.
    if (!view.records) assert.equal(bytes.toString(), eventCalendar(event, apex, stamp));
  }));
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

async function timed(stages, key, action) {
  const start = performance.now();
  try { return await action(); }
  finally { if (stages) stages[key] = performance.now() - start; }
}

async function snapshot(source, pointer, build) {
  if (source.record && pointer.fields.readRoot && (pointer.fields.recordVersion || pointer.fields.websiteBuild.stringValue === build)) {
    const { indexedView } = await import("./read-index.mjs");
    const view = await indexedView(source, pointer);
    if (view) return view;
  }
  assert(!pointer.fields.recordVersion, "Record index required");
  const names = ["websiteReleases/" + pointer.fields.releaseId.stringValue,
    "websiteRevisions/" + pointer.fields.sourceSha.stringValue];
  const [docs, { approved }] = await Promise.all([
    Promise.all(names.map(name => source.doc(name))), import("../pilot/snapshot.mjs"),
  ]);
  if (pointer.fields.directVersion.integerValue === "2") {
    for (const key of ["websiteBuild", "directVersion"]) assert.deepEqual(docs[0].fields[key], pointer.fields[key]);
  }
  return approved({ doc: name => names.includes(name) ? docs[names.indexOf(name)] : source.doc(name) }, pointer, build);
}

async function prepareData(source, pointer, settings, clock, onRender, reuse) {
  const { build, contactKey } = settings;
  const { staticBase, priorIndex, bindAssets, dataIdentity } = await import("./approved-assets.mjs");
  const identity = dataIdentity(pointer.fields);
  assert.equal(identity.websiteBuild, build);
  const [view, base, { pilotReader, byteCache }] = await Promise.all([
    snapshot(source, pointer, build), staticBase(source, pointer), import("../pilot/reader.mjs"),
  ]);
  const [index] = await Promise.all([priorIndex(source, pointer, view, base), verifyActiveForm(base, contactKey)]);
  reuse.media ??= byteCache(128, 16 << 20);
  reuse.transforms ??= byteCache(32, 2 << 20);
  const release = bindAssets(source, pointer, view, base, index, clock(), reuse.media);
  const store = { doc: async () => pointer, read: async path => {
    const item = Object.entries(view.media).find(([name, hash]) =>
      name.startsWith("event-") && path === "publisher-media/" + hash);
    assert(item);
    return release.bytes("images/" + item[0]);
  } };
  const handle = pilotReader({ store, clock, build, contactKey, calendarAt: Date.parse(identity.calendarAt),
    onRender, transforms: reuse.transforms, pinnedData: { pointer, view }, assets: async () => release });
  return { handle, indexed: Boolean(view.records) };
}

async function prepare(source, pointer, settings, clock, onRender, timings, current) {
  const { build, contactKey } = settings;
  const pin = pointer.fields.releaseId.stringValue;
  const load = timed(timings, "manifestMs", async () => {
    const release = await releaseReader(source)(pin);
    for (const key of ["sourceSha", "contentRevision", "rendererDigest", "releaseId"])
      assert.equal(release.manifest[key], pointer.fields[key].stringValue);
    return release;
  });
  const loadView = timed(timings, "snapshotMs", () => snapshot(source, pointer, build));
  // The immutable code package provides an independent expected size and
  // digest for Git assets. Validate their manifest entries before readiness,
  // then still read verified GCS bytes on each first serve and in comparison.
  // Contact, CSS, the archive and calendar remain mandatory cold reads.
  const essentials = load.then(release => timed(timings, "assetsMs", async () => {
    const { files } = release.manifest;
    for (const path of ["assets/giving.js", "images/favicon.svg", "images/logo-pillar.svg",
      "img/church-logo-white.png", "images/giving-zelle.webp", "assets/lesson-hills.webp"]) {
      const bytes = readFileSync("src/" + path.replace(/^img\//, "images/"));
      assert.equal(files[path]?.size, bytes.length);
      assert.equal(files[path].sha256, digest(bytes));
    }
    return Promise.all([
      loadView.then(view => calendarStamp(release, view, clock())),
      release.bytes("assets/sermon-weeks.json").then(bytes => JSON.parse(bytes)),
      imageOverlap(files, release.bytes),
      verifyActiveForm(release, contactKey),
      release.bytes("assets/site.css"),
    ]);
  }));
  const [release, view, [calendarAt, index, overlap], { pilotReader }, { sermonData, sermonArchiveWeeks }] =
    await Promise.all([load, loadView, essentials, import("../pilot/reader.mjs"), import("../lib/sermons.js")]);
  const { manifest } = release;
  assert.match(index.weeks[0], /^\d{4}-\d{2}-\d{2}$/);
  const weekAt = Date.parse(index.weeks[0] + "T12:00:00Z");
  const sermons = view.records
    ? (await import("../lib/sermons.js")).sermonRoutes(view.content.sermons, weekAt)
    : sermonData(view.content.sermons, weekAt);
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
  for (const [name, hash] of Object.entries(view.media))
    if (name.startsWith("bulletin-")) assert.equal(manifest.files["images/" + name]?.sha256, hash);
  const store = { doc: current, read: path => {
    assert(posters.has(path));
    return release.bytes(posters.get(path));
  } };
  release.posterPaths = async name => {
    // Retained events can share this URL but have no page in the full release.
    const row = view.content.events.items.find(item => item.image === "/images/" + name &&
      Object.hasOwn(manifest.eventEnds, item.slug));
    assert(row);
    const { posterPaths } = await import("./approved-assets.mjs");
    return posterPaths(release, row.slug);
  };
  const handle = pilotReader({ store, clock, build, calendarAt, contactKey, onRender, timings,
    pinnedV1: { pointer, view, weekAt, eventEnds: manifest.eventEnds }, assets: async () => release });
  return { handle, manifest, overlap, content: view.content, indexed: Boolean(view.records) };
}

const marker = "/assets/release.json";
const unavailable = () => new Response(null, { status: 503,
  headers: { "Cache-Control": "no-store", "Retry-After": "5" } });

export async function shadowReader(source, settings, clock = Date.now, onRender, timings) {
  const pointer = await timed(timings, "pointerMs", () => source.doc("website/active"));
  const prepared = await prepare(source, pointer, settings, clock, onRender, timings, source.doc);
  return { ...prepared, async handle(request) {
    const result = await prepared.handle(request);
    if (new URL(request.url).pathname === marker && result.ok) {
      try { await source.doc("website/active"); } catch { return unavailable(); }
    }
    return result;
  } };
}

// Every response is bracketed by fresh Firestore reads. Never mutate an
// in-flight generation. One new load is shared and becomes eligible only
// after validation, a successful marker and an unchanged active pointer.
export async function followingReader(settings, request = fetch, clock = Date.now, onRender, sample) {
  const select = followSource(settings, request);
  const observed = async () => {
    const start = performance.now();
    const current = await select();
    if (sample) {
      if (!sample.identity) {
        sample.identity = current.identity;
        sample.reads = current.source.reads;
        sample.stages.pointerMs = performance.now() - start;
      } else {
        assert.equal(current.identity, sample.identity);
        sample.stages.recheckMs += performance.now() - start;
      }
    }
    return current;
  };
  return privateService(await follow(observed, settings, clock, onRender, false, sample?.stages));
}

// Only the separately selected canonical-rendered entry uses this policy.
// A mixed-build revision may serve its own verified static bytes only.
export async function productionReader(settings, request = fetch, clock = Date.now, onRender) {
  return follow(activeSelections(settings, request), settings, clock, onRender, true);
}

async function follow(select, settings, clock, onRender, publicPolicy, timings) {
  class Superseded extends Error {}
  // The existing multi-region homepage checks visit the reader every five
  // minutes. Use the committed server timestamp, even after a cold start.
  let nextWarning = 0;
  function observeFreeze(pointer) {
    if (!publicPolicy || !pointer.fields.publicationFrozen?.booleanValue) return;
    const now = clock();
    if (now >= nextWarning && now - Date.parse(pointer.updateTime) >= 15 * 60_000) {
      nextWarning = now + 5 * 60_000;
      console.warn(JSON.stringify({ pcbcPublishing: "frozen" }));
    }
  }

  const reuse = {};
  let latest;
  async function load(selected) {
    const { pointer, source, identity } = selected;
    let page;
    if (publicPolicy && pointer.fields.directVersion.integerValue === "2") {
      page = await prepareData(source, pointer, settings, clock, onRender, reuse);
    } else if (publicPolicy && pointer.fields.websiteBuild.stringValue !== settings.build) {
      const view = await snapshot(source, pointer, settings.build);
      const handle = activeFromSource({ get: source.get, activeFields: async () => pointer.fields },
        { RECAPTCHA_SITE_KEY: settings.contactKey, PREVIOUS_CONTACT_SHA: settings.PREVIOUS_CONTACT_SHA }, clock);
      // While builds overlap, the static handler also serves time-sensitive
      // aliases. Validate its window after the same final pointer lookup.
      let window;
      page = { async handle(req, { onWindow } = {}) {
        const now = clock();
        if (!window || now < window.from || now >= window.until) window = windowFor(view.content, now);
        const selectedWindow = window;
        const response = await handle(req);
        onWindow?.(() => applyWindow(response, selectedWindow, clock()));
        return response;
      } };
    } else {
      page = await prepare(source, pointer, settings, clock, onRender, timings, () => pointer);
    }
    const check = await page.handle(new Request(apex + marker));
    assert(check.ok && check.headers.get("X-PCBC-Release") === selected.pin);
    assert.equal(check.headers.get("X-PCBC-Build"), publicPolicy ? pointer.fields.websiteBuild.stringValue : settings.build);
    if ((await select()).identity !== identity) throw new Superseded();
    return page;
  }
  function ready(selected) {
    if (latest?.identity !== selected.identity) {
      const slot = { identity: selected.identity };
      latest = slot;
      slot.promise = load(selected).catch(error => {
        if (latest === slot) latest = undefined;
        throw error;
      });
    }
    return latest.promise;
  }
  async function resolve(req) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const selected = await select();
      try {
        const page = await ready(selected);
        if (!req) return;
        let recheckWindow;
        const result = await page.handle(req, { onWindow: check => { recheckWindow = check; } });
        if ((await select()).identity === selected.identity) {
          // A native lookup can race an atomic publication. Retry when
          // the generation changed, otherwise report the original failure.
          if (result.status >= 500) return unavailable();
          // The final pointer read can cross event expiry or a Pacific week
          // boundary even when the active Firestore version is unchanged.
          if (recheckWindow && !recheckWindow()) continue;
          observeFreeze(selected.pointer);
          if (publicPolicy && result.ok && new URL(req.url).pathname === marker) {
            result.headers.set("X-PCBC-Direct-Version", selected.pointer.fields.directVersion.integerValue);
            result.headers.set("X-PCBC-Storage-Capability", "3");
            if (selected.pointer.fields.recordVersion) result.headers.set("X-PCBC-Record-Version", "1");
            if (page.indexed) result.headers.set("X-PCBC-Read-Mode", "collections");
            if (selected.pointer.fields.storageFormat?.integerValue === "3")
              result.headers.set("X-PCBC-Storage-Format", "3");
            if (selected.pointer.fields.directVersion.integerValue === "2" || selected.pointer.fields.dataPublisher?.booleanValue === true)
              result.headers.set("X-PCBC-Writer-Version", "2");
            if (selected.pointer.fields.publicationFrozen?.booleanValue === true)
              result.headers.set("X-PCBC-Publication-Frozen", "1");
          }
          return result;
        }
      } catch (error) {
        if (!(error instanceof Superseded)) throw error;
      }
    }
    throw new Superseded();
  }
  await resolve();
  return req => resolve(req).catch(unavailable);
}

// Cloud Run must enforce authenticated invocation before this adapter.
// No browser-supplied origin, identity header or token is used as authority.
export function privateService(handle) {
  return async request => {
    const { pathname, search } = new URL(request.url);
    const headers = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" };
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405, headers });
    if (pathname.startsWith("//") || pathname.startsWith("/api/")) return new Response(null, { status: 404, headers });
    try {
      const response = await handle(new Request(apex + pathname + search, { method: request.method,
        headers: { "Accept-Language": request.headers.get("Accept-Language") ?? "",
          Accept: request.headers.get("Accept") ?? "", "User-Agent": request.headers.get("User-Agent") ?? "" } }));
      const output = new Headers(response.headers);
      output.set("X-PCBC-Shadow-Cache-Control", output.get("Cache-Control") ?? "no-store");
      for (const key of ["Build", "Release"]) {
        const name = "X-PCBC-" + key;
        if (response.ok && output.has(name)) output.set("X-PCBC-Shadow-" + key, output.get(name));
        output.delete(name);
      }
      for (const [key, value] of Object.entries(headers)) output.set(key, value);
      if (pathname === marker && response.ok && request.method === "GET") {
        const { version, revision } = await response.json();
        return Response.json({ version, revision, branch: "shadow" }, { headers: output });
      }
      return new Response(response.body, { status: response.status, headers: output });
    } catch {
      return new Response(null, { status: 503, headers: { ...headers, "Retry-After": "5" } });
    }
  };
}
