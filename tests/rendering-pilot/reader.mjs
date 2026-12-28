import assert from "node:assert/strict";
import { readPublished } from "../../google/direct-content.mjs";
import { canonicalHandler } from "../../google/canonical-reader.mjs";
import { websiteFromRelease } from "../../google/reader.mjs";
import { canonical, id } from "../../google/release.mjs";
import { renderer } from "./pages.mjs";
import { windowFor } from "./window.mjs";

const failure = method => new Response(method === "HEAD" ? null : "Temporarily unavailable. Please try again.", {
  status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
});

function cache(maxPages, maxBytes) {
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
export function pilotReader({ store, clock, build, calendarAt, assets, input, onRender,
  maxPages = 64, maxBytes = 4 << 20 }) {
  assert.match(build, id);
  assert(Number.isSafeInteger(maxPages) && maxPages >= 0 && Number.isSafeInteger(maxBytes) && maxBytes >= 0);
  const engine = renderer(calendarAt, input);
  let latest;
  const active = () => store.doc("website/active");
  const identity = pointer => canonical([build, pointer.updateTime, pointer.fields]);

  async function load(pointer) {
    const { content, summary } = await readPublished(store, pointer);
    assert(Buffer.byteLength(canonical(content)) < 900000);
    const release = await assets?.(summary.releaseId);
    const files = {};
    if (release) {
      const manifest = release.manifest;
      for (const key of ["releaseId", "sourceSha", "contentRevision", "rendererDigest"])
        assert.equal(manifest[key], pointer.fields[key].stringValue);
      // No fallback to published HTML or stale indexes for a missing route.
      for (const [name, entry] of Object.entries(manifest.files))
        if (/^(?:assets|images|img)\/.+\.(?:js|css|webp|jpe?g|png|svg)$/.test(name)) files[name] = entry;
    }
    return { content, summary, files, release };
  }

  function open(snapshot, now) {
    const window = windowFor(snapshot.content, now);
    const views = engine.views(snapshot.content, now);
    const files = { ...snapshot.files };
    for (const path of views.paths) files[path.slice(1)] = true;
    const manifest = { ...snapshot.summary, eventEnds: window.ends, files };
    return { ...window, manifest, views, pages: cache(maxPages, maxBytes), pending: new Map() };
  }

  return async request => {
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
        const now = clock();
        if (!snapshot.window || now < snapshot.window.from || now >= snapshot.window.until)
          snapshot.window = open(snapshot, now);
        const window = snapshot.window;
        const { manifest, pages, pending } = window;
        const fresh = new Map();
        selected = { key, window, fresh };
        async function bytes(name) {
          if (manifest.files[name] !== true) return snapshot.release.bytes(name);
          const hit = pages.get(name);
          if (hit) return hit;
          if (!pending.has(name)) {
            const render = async () => {
              await onRender?.(name);
              return Buffer.from(await window.views.render("/" + name));
            };
            pending.set(name, render().finally(() => pending.delete(name)));
          }
          const body = await pending.get(name);
          fresh.set(name, body);
          return body;
        }
        const render = websiteFromRelease(async () => ({ manifest, bytes }), () => now, { RECAPTCHA_SITE_KEY: "offline" });
        return { manifest, render, build };
      });
      try {
        const response = await handle(request);
        if (response.status >= 500) return failure(request.method);
        if (!selected) return response;
        const { key, window, fresh } = selected;
        if (fresh.size && identity(await active()) !== key) continue;
        const now = clock();
        if (now < window.from || now >= window.until) continue;
        if (response.ok) for (const [name, body] of fresh) window.pages.save(name, body);
        const ttl = Math.min(30, Math.floor((window.until - now) / 1000));
        const policy = response.headers.get("Cache-Control") ?? "";
        if (!response.ok || (!ttl && !policy.includes("immutable"))) response.headers.set("Cache-Control", "no-store");
        else if (policy.includes("s-maxage="))
          response.headers.set("Cache-Control", "public, max-age=0, s-maxage=" + ttl + ", must-revalidate");
        response.headers.set("X-PCBC-Release", window.manifest.releaseId);
        response.headers.set("X-PCBC-Build", build);
        return response;
      } catch { return failure(request.method); }
    }
    return failure(request.method);
  };
}
