import { approved } from "./snapshot.mjs";
import assert from "node:assert/strict";
import { image } from "../google/direct-content.mjs";
import { canonicalHandler } from "../google/canonical-reader.mjs";
import { websiteFromRelease } from "../google/reader.mjs";
import { readFileSync } from "node:fs";
import { canonical, digest, id, overlapIndex } from "../google/release.mjs";
import { photoTransform } from "./static-photos.mjs";
import { renderer } from "./pages.mjs";
import { applyWindow, windowFor } from "./window.mjs";

const failure = method => new Response(method === "HEAD" ? null : "Temporarily unavailable. Please try again.", {
  status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
});

export function byteCache(maxPages, maxBytes) {
  const pages = new Map();
  let size = 0;
  return {
    get(name) {
      const hit = pages.get(name);
      if (hit) { pages.delete(name); pages.set(name, hit); }
      return hit;
    },
    save(name, bytes) {
      if (bytes.length > maxBytes || pages.has(name) || !maxPages) return;
      while (pages.size >= maxPages || size + bytes.length > maxBytes) {
        const oldest = pages.keys().next().value;
        size -= pages.get(oldest).length;
        pages.delete(oldest);
      }
      pages.set(name, bytes);
      size += bytes.length;
    },
  };
}

// One current snapshot and one Pacific window. Replacing either drops the
// entire page cache in all languages. There is no draft input on this path.
export function pilotReader({ store, clock, build, calendarAt, contactKey, assets, input, onRender,
  pinnedV1, pinnedData, timings, transforms, maxPages = 64, maxBytes = 4 << 20 }) {
  assert.match(build, id);
  assert(Number.isSafeInteger(maxPages) && maxPages >= 0 && Number.isSafeInteger(maxBytes) && maxBytes >= 0);
  const transform = !input ? photoTransform(build) : undefined;
  const engine = renderer(calendarAt, contactKey, input, transform);
  let latest;
  const active = () => store.doc("website/active");
  const identity = pointer => canonical([build, pointer.updateTime, pointer.fields]);

  async function load(pointer) {
    const pinned = pinnedV1 ?? pinnedData;
    if (pinned) assert.equal(identity(pointer), identity(pinned.pointer));
    const view = pinned?.view ?? await approved(store, pointer, build);
    const { content, summary } = view;
    const release = await assets?.(summary.releaseId, pointer, view);
    const files = {};
    const stamp = pointer.fields.calendarAt?.stringValue;
    const templates = stamp && Date.parse(stamp) !== calendarAt ? renderer(Date.parse(stamp), contactKey, input, transform) : engine;
    if (release) {
      const manifest = release.manifest;
      for (const key of ["releaseId", "sourceSha", "contentRevision", "rendererDigest"])
        assert.equal(manifest[key], pointer.fields[key].stringValue);
      const required = ["assets/site.css", "assets/contact.js", "assets/site.js", "assets/sermons.js", "assets/sermon-search.js"];
      if (pinned) required.push("assets/lang.js");
      await Promise.all(required.map(async name => {
        const expected = name.endsWith(".css") ? Buffer.from(templates.css) : name === "assets/lang.js"
          ? Buffer.from(templates.lang) : readFileSync(new URL("../src/" + name, import.meta.url));
        const entry = manifest.files[name];
        assert.equal(entry.sha256, digest(expected));
        if (pinned) assert.equal(entry.size, expected.length);
        if (!pinnedV1 || name === "assets/site.css" || name === "assets/contact.js")
          assert.equal(digest(await release.bytes(name)), entry.sha256);
      }));
      // No fallback to published HTML or stale indexes for a missing route.
      for (const [name, entry] of Object.entries(manifest.files))
        if (name === overlapIndex || /^(?:assets|images|img)\/.+\.(?:js|css|webp|jpe?g|png|svg)$/.test(name)) files[name] = entry;
    }
    return { content, summary, files, release, templates, poster: name => image(store, view, name) };
  }

  function open(snapshot, now) {
    const window = windowFor(snapshot.content, now);
    const views = snapshot.templates.views(snapshot.content, now, snapshot.poster, pinnedV1, snapshot.release?.posterPaths,
      transforms, (pinnedV1 ?? pinnedData)?.view.records);
    if (pinnedV1) {
      // Require both inventories to agree before claiming a successful
      // marker. A missing expected route must not compare as two 404s.
      const declared = snapshot.release.manifest.files;
      for (const path of views.paths) assert(Object.hasOwn(declared, path.slice(1)));
      const generated = new Set(views.paths);
      for (const name of Object.keys(declared))
        if (/\.(?:html|json|ics|xml)$/.test(name)) assert(generated.has("/" + name));
    }
    const files = { ...snapshot.files };
    for (const path of views.paths) files[path.slice(1)] = true;
    for (const path of views.listings) files[path.slice(1)] = true;
    // A retained event still has a canonical URL. The reader redirects
    // extensionless aliases, then returns the localized 404 after expiry.
    if (!pinnedV1) for (const row of snapshot.content.events.items)
      for (const prefix of ["", "en/", "zh-hant/"]) files[prefix + "events/" + row.slug + "/index.html"] = true;
    const manifest = { ...snapshot.summary, eventEnds: pinnedV1?.eventEnds ?? window.ends, files };
    return { ...window, manifest, views, pages: byteCache(maxPages, maxBytes), pending: new Map() };
  }

  return async (request, { onWindow } = {}) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      let selected;
      const handle = canonicalHandler(async () => {
        const pointer = await active();
        const key = identity(pointer);
        if (latest?.key !== key) latest = { key, promise: load(pointer) };
        const current = latest;
        let snapshot;
        try { snapshot = await current.promise; }
        catch (error) { if (latest === current) latest = undefined; throw error; }
        if (!snapshot.release && new URL(request.url).pathname === "/assets/release.json") throw Error("Assets unavailable");
        const now = clock();
        if (!snapshot.window || now < snapshot.window.from || now >= snapshot.window.until)
          snapshot.window = open(snapshot, now);
        const window = snapshot.window;
        const { manifest, pages, pending } = window;
        const url = new URL(request.url);
        const full = url.searchParams.get("view") === "full";
        const fresh = new Map();
        selected = { key, window, fresh };
        async function bytes(name) {
          if (manifest.files[name] !== true) return snapshot.release.bytes(name);
          // Weekly aliases resolve to the same internal filename. Keep
          // in-flight requests and completed HTML separate for each mode.
          const cacheKey = full && name.endsWith(".html") ? "full:" + name : name;
          const hit = pages.get(cacheKey);
          if (hit) return hit;
          if (!pending.has(cacheKey)) {
            const render = async () => {
              await onRender?.(name);
              const start = performance.now();
              const body = Buffer.from(await window.views.render("/" + name, full));
              if (pinnedV1?.view.records && name.endsWith(".ics"))
                assert.equal(digest(body), snapshot.release.manifest.files[name]?.sha256);
              if (timings) timings.renderMs += performance.now() - start;
              return body;
            };
            // Keep the shared result available while the first response
            // rechecks its pointer. Overlapping cloud reads can finish
            // between rendering and the cache insertion.
            pending.set(cacheKey, render().catch(error => { pending.delete(cacheKey); throw error; }));
          }
          const body = await pending.get(cacheKey);
          fresh.set(cacheKey, body);
          return body;
        }
        const render = websiteFromRelease(async () => ({ manifest, bytes }), () => now, { RECAPTCHA_SITE_KEY: contactKey });
        return { manifest, render, build };
      });
      try {
        const response = await handle(request);
        if (response.status >= 500) return failure(request.method);
        if (!selected) return response;
        const { key, window, fresh } = selected;
        if (fresh.size) {
          const start = performance.now();
          const next = await active();
          if (timings) timings.recheckMs += performance.now() - start;
          if (identity(next) !== key) continue;
        }
        if (!applyWindow(response, window, clock())) continue;
        onWindow?.(() => applyWindow(response, window, clock()));
        if (response.ok) for (const [cacheKey, body] of fresh) window.pages.save(cacheKey, body);
        response.headers.set("X-PCBC-Release", window.manifest.releaseId);
        response.headers.set("X-PCBC-Build", build);
        return response;
      } catch { return failure(request.method); }
      finally {
        if (selected) for (const name of selected.fresh.keys()) selected.window.pending.delete(name);
      }
    }
    return failure(request.method);
  };
}
