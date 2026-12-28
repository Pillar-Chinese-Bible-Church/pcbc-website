// Standalone Node 22+ probe. Anonymous HTTPS GETs only. No credentials, raw
// headers, visitor addresses, body content, or IP addresses in the report.
import { get, Agent } from "node:https";
import { createHash } from "node:crypto";
import { gunzipSync, brotliDecompressSync, inflateSync } from "node:zlib";
import { parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

export const live = "https://pillarcbc.org";
export const review = "https://pcbc-web-review-562809889891.web.app";
export const sourceSha = "c6585dc44d612adaa406996ca64bfa40ed92676a";
export const pin = "55e8f2d07c0f27f12d08d786d8bca55bb602ac5b12a1799ed3ddd04f2a36f451";
export const content = "6af9b23f3960ff5ca816691007f21d8ea73136ff363749949f417d0bc5ba653e";
export const renderer = "51877063c212bdec7a96645f206c3e57f5b6d9eb1b31990019ffc36f9c0a4a49";
const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
export const lesson = "/en/sunday-school/l-022098c1ed5580637e33/";
export const routes = {
  html: ["/", "/en/", "/zh-hant/", lesson, "/en/about/"],
  special: ["/bulletin/", "/sermons/", "/sermons/2026-12-27/bulletin/", "/sermons/search.json",
    "/en/sunday-school/search.json", "/img/church-logo-white.png", "/images/bulletins/2026-12-27/cover.jpg", "/api/contact"],
};

export const hash = buf => createHash("sha256").update(buf).digest("hex");
export const quantile = (samples, q) => samples.length ? [...samples].sort((a,b) => a-b)[Math.ceil(q * samples.length) - 1] : null;
const ms = n => Math.round(n * 10) / 10;
export function cache(headers) {
  if (/no-store/i.test(headers["cache-control"])) return "no-store";
  const status = String(headers["cf-cache-status"] ?? headers["x-cache"] ?? "").split(",").at(-1).trim().toUpperCase();
  if (["HIT", "MISS", "BYPASS", "DYNAMIC", "EXPIRED", "REVALIDATED", "STALE"].includes(status)) return status;
  return Number(headers.age) > 0 ? "age-positive" : "unknown";
}

export function probe(origin, path, encoding = "identity") {
  assert.ok(["gzip","identity"].includes(encoding));
  assert.ok([live, review].includes(origin));
  assert.ok(/^\/(?!\/)[a-zA-Z0-9_./-]*(?:\?[a-zA-Z0-9_=.&-]+)?$/.test(path) && !path.includes(".."));
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const req = get(origin + path, { agent, signal: AbortSignal.timeout(15000), headers: {
      "user-agent": "PCBC-Parity/1.0", accept: "text/html,*/*", "accept-language": "zh-CN", "accept-encoding": encoding,
    } }, res => {
      const ttfb = ms(performance.now() - start);
      const chunks = [];
      let bytes = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        if ((bytes += chunk.length) > 8 * 1024 * 1024) res.destroy(new Error("size"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        try {
          const headers = res.headers;
          const encoding = headers["content-encoding"] || "identity";
          const decode = { br: brotliDecompressSync, gzip: gunzipSync, deflate: inflateSync, identity: b => b }[encoding];
          const body = decode(Buffer.concat(chunks), { maxOutputLength: 16 << 20 });
          const dest = headers.location ? new URL(headers.location, origin) : null;
          resolve({ body, headers, meta: { ttfb, elapsed: ms(performance.now() - start), reused: req.reusedSocket,
            bytes, encoding, cache: cache(headers), status: res.statusCode,
            redirect: dest ? (dest.origin === origin ? "" : dest.origin) + dest.pathname + dest.search + dest.hash : null,
          } });
        } catch (e) { reject(e); }
      });
    });
    req.on("error", reject);
  });
}

export async function verify(paired = true, read = probe) {
  for (const origin of paired ? [live, review] : [live]) {
    const { body, meta, headers } = await read(origin, "/assets/release.json");
    assert.equal(meta.status, 200, "Release marker unavailable");
    assert.match(headers["cache-control"] || "", /no-store/i, "Release marker must not be cached");
    const data = JSON.parse(body);
    const ok = origin === live ? data.version === 1 && data.branch === "live" && data.revision === sourceSha :
      data.version === 2 && data.sourceSha === sourceSha && data.releaseId === pin &&
      data.contentRevision === content && data.rendererDigest === renderer;
    if (!ok) throw new Error("Release changed. Stop and re-baseline.");
  }
}

export function stats(rows) {
  const timings = rows.map(r => r.ttfb);
  const histogram = field => Object.fromEntries([...new Set(rows.map(r => r[field]))].map(k => [k, rows.filter(r => r[field] === k).length]));
  return { n: rows.length, p50: quantile(timings, .5), p95: quantile(timings, .95),
    max: quantile(timings, 1), bytesP50: quantile(rows.map(r => r.bytes), .5),
    cache: histogram("cache"), encodings: histogram("encoding"), status: histogram("status"), reused: rows.filter(r => r.reused).length };
}

export function summarize(samples, paired) {
  const rows = [];
  for (const path of new Set(samples.map(s => s.path))) {
    const all = samples.filter(s => s.path === path);
    const good = all.filter(s => s.valid);
    const left = stats(good.map(s => s.live));
    const right = paired ? stats(good.map(s => s.review)) : null;
    const mismatch = all.filter(s => s.reason === "different-compression");
    const deliveryOnly = mismatch.length ? {
      live:stats(mismatch.map(s => s.live)), review:stats(mismatch.map(s => s.review)),
    } : undefined;
    const delta95 = paired && good.length ? ms(right.p95 - left.p95) : null;
    const cohorts = {};
    if (paired) {
      for (const tag of new Set(good.map(s => s.live.cache + "/" + s.review.cache))) {
        const subset = good.filter(s => s.live.cache + "/" + s.review.cache === tag);
        const a = stats(subset.map(s => s.live));
        const b = stats(subset.map(s => s.review));
        cohorts[tag] = { n: subset.length, liveP50: a.p50, liveP95: a.p95, reviewP50: b.p50, reviewP95: b.p95,
          delta95: ms(b.p95 - a.p95) };
      }
    }
    rows.push({ path, attempts: all.length, excluded: all.length - good.length, deliveryOnly, normalizedOnly: good.filter(s => s.identical === false).length, live: left, review: right, delta95, cohorts,
      issues: [...new Set(all.map(s => s.reason).filter(Boolean))] });
  }
  return rows;
}

// Cloudflare injects a beacon and replaces public mailto links in transit.
// Keep byte changes visible and require separate browser checks of mail links.
export function comparable(body, type) {
  if (!type?.includes("text/html")) return hash(body);
  return hash(body.toString().replace(/<script[^>]+(?:cloudflare-static\/email-decode\.min\.js|static\.cloudflareinsights\.com\/beacon\.min\.js)[^>]*><\/script>/g,"")
    .replace(/<a [^>]*href="(?:mailto:|\/cdn-cgi\/l\/email-protection)[^>]*>.*?<\/a>/g,"[email]")
    .replace(/(<span class="(?:pastor-email|giving-email)"[^>]*>)[^<>\s]+@[^<>\s]+(<\/span>)/g,"$1[email]$2")
    .replace(/\s+/g," ").trim());
}

export async function pair(path, paired, reverse, delay, encoding) {
  const result = { path, valid: true, reverse };
  let first;
  for (const origin of !paired ? [live] : reverse ? [review, live] : [live, review]) {
    try {
      const { body, meta, headers } = await probe(origin, path, encoding);
      result[origin === live ? "live" : "review"] = meta;
      const normalized = comparable(body, headers["content-type"]);
      if (first) result.identical = first.hash === hash(body);
      if (path === "/api/contact") {
        const code = JSON.parse(body).code;
        if (origin === review && (meta.status !== 503 || code !== "unavailable")) throw new Error("Unexpected review form");
        if (origin === live && (meta.status !== 200 || code !== "ready")) result.reason = "form-readiness";
        if (paired) result.reason = "form-deliberately-disabled";
      } else if (meta.status !== (path === "/bulletin/" ? 302 : 200)) result.reason = "unexpected-status";
      else if (origin === review && headers["x-pcbc-release"] && headers["x-pcbc-release"] !== pin) throw new Error("Wrong release");
      else if (first && (first.normalized !== normalized || first.redirect !== meta.redirect)) result.reason = "different-content";
      else if (first && first.encoding !== meta.encoding) result.reason = "different-compression";
      first = { hash: hash(body), normalized, ...meta };
    } catch (error) {
      if (["Unexpected review form", "Wrong release"].includes(error.message)) throw error;
      result.reason = "request-failure";
    }
    await wait(delay);
  }
  result.valid = !result.reason;
  return result;
}

export async function run(options) {
  const paired = !options.baseline;
  const n = Number(options.rounds ?? (paired ? 15 : 2));
  const delay = Number(options.delay ?? 800);
  const encoding = options.encoding || "identity";
  assert.ok(["gzip","identity"].includes(encoding));
  const group = options.group ?? "html";
  assert.ok(["html","special","all"].includes(group));
  assert.ok(Number.isInteger(n) && n >= 1 && n <= 30 && delay >= 600 && delay <= 10000);
  const paths = options.about ? ["/en/about/"] : group === "all" ? [...routes.html, ...routes.special] : routes[group];
  for (const field of ["region", "window"]) assert.match(options[field], /^[A-Za-z0-9-]{1,40}$/);
  const started = new Date().toISOString();
  await verify(paired);
  const samples = [];
  for (let i = 0; i <= n; i++) {
    for (const [j, path] of paths.entries()) {
      const sample = await pair(path, paired, Boolean((i + j) % 2), delay, encoding);
      if (i > 0) samples.push(sample); // exclude priming
    }
  }
  await verify(paired);
  const report = { started, finished: new Date().toISOString(), region: options.region, window: options.window,
    sourceSha, release: paired ? pin : null, rounds: n, encoding, primed: true, rows: summarize(samples, paired) };
  if (options.evidence) writeFileSync(options.evidence, JSON.stringify({ report, samples }, null, 2), { flag: "wx" });
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { baseline: { type: "boolean" }, about: { type: "boolean" }, ...Object.fromEntries(
    ["encoding","group","rounds","delay","region","window","evidence"].map(k => [k, { type: "string" }])) } });
  try { console.log(JSON.stringify(await run(values))); } finally { agent.destroy(); }
}
