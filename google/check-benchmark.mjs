import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { benchmark } from "./benchmark.mjs";
import { candidate } from "./capture.mjs";
import { digest, marker } from "./release.mjs";
import { sundayWindow } from "../lib/sermon-calendar.js";

const dir = process.argv[2];
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json")));
const env = { RELEASE_DIR: dir, RELEASE_ID: process.argv[3] };
const handle = benchmark(env);
const request = (path, method = "GET") => new Request("https://pcbc-web-review-562809889891.web.app" + path, { method });
const get = path => handle(request(path));
assert.throws(() => benchmark({ ...env, RELEASE_ID: "0".repeat(64) }));
assert.throws(() => benchmark({ ...env, WEBSITE_DATABASE: "pcbc-website" }));
assert.throws(() => benchmark({ ...env, CONTACT_MODE: "capture" }));
const evidence = await get("/assets/release.json");
assert.equal(evidence.headers.get("cache-control"), "no-store");
assert.deepEqual(await evidence.json(), marker(manifest));
for (const path of ["/content.json", "/inventory.json", "/manifest.json", "/src/images/building.jpg",
  "/content/sermons.yml", "/_routes.json", "/.git/HEAD", "/media/giving-zelle.webp", "/api/contact", "/_preview/"]) {
  assert.equal((await get(path)).status, 404, path);
}
for (const method of ["GET", "POST"]) {
  assert.equal((await candidate({})(request("/api/contact", method))).status, 503);
}
assert.equal((await handle(request("/api/contact", "POST"))).status, 405);
const weeks = JSON.parse(readFileSync(join(dir, "files/assets/sermon-weeks.json"))).weeks;
const week = weeks.findLast(date => date <= sundayWindow().bulletinSunday);
const prefix = week === weeks[0] ? "" : "assets/sermon-weeks/" + week + "/";
let checked = 0;
for (const [name, file] of Object.entries(manifest.files)) {
  if (name.startsWith("assets/sermon-weeks/")) continue;
  const path = "/" + name.replace(/index\.html$/, "");
  if (path.endsWith("/404.html")) {
    const redirect = await get(path);
    assert.equal(redirect.status, 308);
    assert.equal(redirect.headers.get("location"), path.slice(0,-5));
  }
  const reply = await get(path.endsWith("/404.html") ? path.slice(0,-5) : path);
  const shortcut = /^\/(?:en\/|zh-hant\/)?bulletin\/$/.test(path);
  assert.equal(reply.status, shortcut && reply.status === 302 ? 302 : 200, path);
  assert.match(reply.headers.get("x-robots-tag"), /noindex/);
  if (shortcut || path.includes("/bulletin/") || path.startsWith("/images/bulletins/")) {
    assert.equal(reply.headers.get("cache-control"), "no-store");
  }
  if (shortcut || path === "/robots.txt" || path === "/sitemap.xml") continue;
  const body = Buffer.from(await reply.arrayBuffer());
  const archive = /^(?:en\/|zh-hant\/)?sermons\/(?:page\/\d+\/)?(?:index\.html|search\.json)$/.test(name);
  assert.equal(digest(body), archive ? manifest.files[prefix + name].sha256 : file.sha256, path);
  checked++;
}
for (const path of ["/captions", "/captions/"]) assert.equal((await get(path)).status, 302);
const siteMap = await (await get("/sitemap.xml")).text();
const links = [...siteMap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => new URL(m[1]).pathname);
assert.ok(links.length > 10 && links.length === new Set(links).size);
for (const path of links) assert.ok([200, 302].includes((await get(path)).status), path);
console.log({ checked, sitemap: links.length, releaseId: manifest.releaseId, publicContact: "disabled" });
