// No remote page requests. Only two independent, pinned readers consume
// Google APIs. Report counters and timings, never HTML, paths or exceptions.
import assert from "node:assert/strict";
import { apex } from "./canonical.mjs";
import { shadowSource } from "./shadow-google.mjs";
import { shadowReader, staticReference } from "./shadow-reader.mjs";
import { windowFor } from "../pilot/window.mjs";

const denied = new Set(["/api/website-preview/invalid/", "/_preview/denied/", "/absent-shadow-route/"]);
const marker = "/assets/release.json";
const list = "/sunday-school/";
const round = n => Math.round(n * 100) / 100;
const elapsed = start => round(performance.now() - start);
const peak = () => round(process.resourceUsage().maxRSS / 1024);
function pathsFor(manifest, content) {
  const paths = new Set(["/", marker, "/robots.txt", "/captions/", ...denied, "/index.html", "/sunday-school", "/404", "/404.html"]);
  for (const path of Object.keys(manifest.files)) {
    if (path.startsWith("assets/sermon-weeks/")) continue;
    paths.add("/" + path.replace(/index\.html$/, ""));
  }
  for (const prefix of ["", "/en", "/zh-hant"]) {
    for (const suffix of [list, "/sermons/", "/contact/", "/bulletin/", "/bulletin", "/sermons/search.json"])
      paths.add(prefix + suffix);
    for (const slug of Object.keys(manifest.eventEnds)) paths.add(prefix + "/events/" + slug);
    for (const row of content.lessons.items) paths.add(prefix + list + row.id + "/");
    for (const row of content.sermons.items) paths.add(prefix + "/sermons/?date=" + row.date);
  }
  assert(paths.size < 12000);
  return [...paths];
}

function checkHeaders(a, b, settings, adjusted) {
  const headers = new Set([...a.headers.keys(), ...b.headers.keys()]);
  for (const name of headers) {
    const left = a.headers.get(name), right = b.headers.get(name);
    if (name === "x-pcbc-build") {
      if (adjusted && left !== right) adjusted.shadowBuild++;
      if (left) assert.equal(left, settings.baseBuild);
      assert.equal(right, settings.build);
    } else if (name === "x-pcbc-release") {
      if (adjusted && left !== right) adjusted.releaseHeader++;
      if (left) assert.equal(left, settings.pin);
      assert.equal(right, settings.pin);
    } else if (name === "cache-control" && left !== right) {
      if (adjusted) adjusted.shorterCache++;
      const ttl = value => Number(value?.match(/^public, max-age=0, s-maxage=(\d+), must-revalidate$/)?.[1]);
      assert(ttl(left) > 0 && (right === "no-store" || (ttl(right) > 0 && ttl(right) <= Math.min(30, ttl(left)))));
    } else assert.equal(left, right);
  }
}

async function measured(handler, path, method) {
  const start = performance.now();
  const response = await handler(new Request(apex + path, { method }));
  const body = Buffer.from(await response.arrayBuffer());
  return { response, body, ms: elapsed(start) };
}

export async function compare(settings, request = fetch, clock = Date.now, processCold) {
  const started = performance.now();
  const reference = shadowSource(settings, request), candidate = shadowSource(settings, request);
  const stats = { ok: false, code: "reference", paths: 0, images: 0, redirects: 0, missing: 0,
    adjustedHeaders: { shadowBuild: 0, releaseHeader: 0, shorterCache: 0 },
    bytes: 0, headers: 0, freshRenders: 0, samples: {}, reads: { reference: reference.reads, candidate: candidate.reads } };
  try {
    const before = clock();
    let start = performance.now();
    const original = await staticReference(reference, settings, clock);
    stats.samples.staticSetupMs = elapsed(start);
    stats.code = "candidate";
    start = performance.now();
    const { handle, manifest, content, overlap } = await shadowReader(candidate, settings, clock, () => stats.freshRenders++);
    stats.samples.shadowSetupMs = elapsed(start);
    const until = Math.min(windowFor(content, before).until, ...Object.values(overlap).filter(t => t > before));
    const expiredImage = path => overlap[path.slice(1)] <= before;
    const paths = pathsFor(manifest, content);
    stats.total = paths.length;
    stats.imageTotal = paths.filter(path => !expiredImage(path) && /\.(?:jpe?g|webp|png|svg)$/.test(path)).length;
    async function check(path, method = "GET", count = false) {
      const [a, b] = await Promise.all([measured(original, path, method), measured(handle, path, method)]);
      const status = a.response.status;
      assert([200, 301, 302, 308, 404].includes(status));
      assert.equal(status, b.response.status);
      const event = path.match(/^\/(?:en\/|zh-hant\/)?events\/([a-z0-9-]+)\//)?.[1];
      const expired = event && manifest.eventEnds[event] <= before;
      assert.equal(status === 404, Boolean(denied.has(path) || expired || expiredImage(path)));
      if (status === 200 && method === "GET") {
        assert(b.body.length > 0);
        // An old variant may expire only when no current page references it.
        if (b.response.headers.get("content-type")?.startsWith("text/html")) {
          for (const [, attr] of b.body.toString().matchAll(/(?:src|srcset)="([^"]+)"/g)) {
            for (const [, name] of attr.matchAll(/\/(img\/[A-Za-z0-9_-]{10}-\d+\.(?:webp|jpeg))/g))
              assert(Object.hasOwn(manifest.files, name) && !Object.hasOwn(overlap, name));
          }
        }
      }
      checkHeaders(a.response, b.response, settings, count && stats.adjustedHeaders);
      assert(a.body.equals(b.body));
      if (method === "HEAD") assert.equal(b.body.length, 0);
      if (path === marker) {
        assert.equal(status, 200);
        assert.equal(b.response.headers.get("cache-control"), "no-store");
        assert.equal(b.response.headers.get("x-pcbc-build"), settings.build);
        assert.equal(b.response.headers.get("x-pcbc-release"), settings.pin);
        assert.equal(a.response.headers.get("x-pcbc-build"), settings.baseBuild);
        assert.deepEqual(JSON.parse(b.body), { version: 1, branch: "live", revision: manifest.sourceSha });
      }
      if (path === list || path === "/" || path === "/contact/") assert.equal(status, 200);
      if (count) {
        if (!expiredImage(path) && /\.(?:jpe?g|webp|png|svg)$/.test(path)) {
          assert(status === 200 && b.response.headers.get("content-type")?.startsWith("image/"));
          stats.images++;
        }
        stats.paths++;
        stats.headers++;
        stats.bytes += b.body.length;
        if (status >= 300 && status < 400) stats.redirects++;
        if (status === 404) stats.missing++;
      }
      return { staticMs: a.ms, shadowMs: b.ms };
    }
    stats.code = "cold";
    stats.samples.cold = await check(list);
    assert(stats.freshRenders > 0);
    if (processCold) {
      assert.equal(reference.identity(), candidate.identity());
      stats.samples.processCold = await processCold(reference.identity());
    }
    const renders = stats.freshRenders;
    stats.code = "warm";
    const warm = [];
    for (let i = 0; i < 20; i++) warm.push(await check(list));
    assert.equal(stats.freshRenders, renders);
    const median = field => {
      const values = warm.map(item => item[field]).sort((a,b) => a-b);
      return round((values[9] + values[10]) / 2);
    };
    stats.samples.warm = { count: warm.length, staticMs: median("staticMs"), shadowMs: median("shadowMs") };
    stats.code = "concurrency";
    start = performance.now();
    const concurrent = await Promise.all(Array.from({ length: 8 }, () => check("/en" + list)));
    assert.equal(stats.freshRenders, renders + 1);
    stats.samples.concurrent = { count: concurrent.length, wallMs: elapsed(start), renders: 1 };
    stats.code = "marker";
    await check(marker);
    await check(list, "HEAD");
    stats.code = "routes";
    for (let i = 0; i < paths.length; i += 4) {
      const outcomes = await Promise.allSettled(paths.slice(i, i+4).map(path => check(path, "GET", true)));
      if (outcomes.some(result => result.status !== "fulfilled")) throw Error();
    }
    assert(stats.images === stats.imageTotal && stats.images > 0 && stats.paths === stats.total && stats.redirects > 0);
    stats.code = "final";
    await check(marker);
    await Promise.all([reference.doc("website/active"), candidate.doc("website/active")]);
    assert(clock() >= before && clock() < until);
    stats.proof = { markerChecks: 3, activeUnchanged: true };
    stats.code = "matched";
    stats.ok = true;
  } catch {
    // The current stage is the only failure information allowed out.
  }
  return { ...stats, wallMs: elapsed(started), peakRssMiB: peak() };
}
