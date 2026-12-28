// Compare only the paths listed by the verified local public release, plus
// known shortcuts and deliberate missing-route checks. Never follow redirects.
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { live, review, pin, verify, probe, hash, comparable } from "./paired.mjs";
import { verifyManifest } from "../release.mjs";
import { documentHeaders } from "../../lib/security-headers.js";

const { values } = parseArgs({ options: { out: { type: "string" }, assets: { type: "boolean" }, delay: { type: "string" } } });
const release = verifyManifest(JSON.parse(readFileSync(".cache/benchmark/manifest.json")), pin);
const delay = Number(values.delay ?? 800);
assert.ok(delay >= 650 && delay <= 5000 && values.out);
const paths = Object.keys(release.files).filter(name => !name.startsWith("assets/sermon-weeks/"))
  .filter(name => values.assets === true ? /^(?:images|img)\//.test(name) : !/^(?:images|img)\//.test(name))
  .map(name => "/" + name.replace(/index\.html$/, ""));
if (!values.assets) paths.push("/captions", "/captions/", "/en/bulletin", "/zh-hant/bulletin", "/bulletin",
  "/phase7-missing/", "/en/phase7-missing/", "/zh-hant/phase7-missing/");
const rows = [];
function policy(r) {
  return { status: r.meta.status, cache: r.meta.cache, encoding: r.meta.encoding, bytes: r.meta.bytes,
    type: r.headers["content-type"]?.split(";")[0], noindex: /noindex/i.test(r.headers["x-robots-tag"] || ""),
    missingSecurity: Object.keys(documentHeaders).filter(k => !r.headers[k.toLowerCase()]),
    changedSecurity: Object.entries(documentHeaders).filter(([k,v]) => r.headers[k.toLowerCase()] && r.headers[k.toLowerCase()] !== v).map(([k]) => k) };
}
const start = new Date().toISOString();
await verify();
for (const [index, path] of paths.entries()) {
  const ordered = index % 2 ? [review,live] : [live,review];
  const pair = {};
  try {
    for (const origin of ordered) {
      pair[origin] = await probe(origin, path);
      await wait(delay);
    }
    const a = pair[live], b = pair[review];
    const left = policy(a), right = policy(b);
    const bothRedirect = [301,302,307,308].includes(left.status) && left.status === right.status;
    const issues = [];
    if (left.status !== right.status || right.status >= 500) issues.push("status");
    if (a.meta.redirect !== b.meta.redirect) issues.push("redirect");
    if (b.headers["x-pcbc-release"] && b.headers["x-pcbc-release"] !== pin) throw new Error("release changed");
    if (right.status === 200 && !right.noindex) issues.push("indexable");
    if (!bothRedirect && left.type !== right.type) issues.push("type");
    if (right.type === "text/html" && right.missingSecurity.length) issues.push("security");
    if (right.status === 404 && right.cache !== "no-store") issues.push("cached-miss");
    const exact = hash(a.body) === hash(b.body);
    let match = exact ? "exact" : "different";
    if (!exact && bothRedirect && a.meta.redirect === b.meta.redirect) match = "same-redirect";
    if (!exact && path === "/robots.txt" && /^User-agent: \*\s+Disallow: \/\s*$/.test(b.body)) match = "review-robots";
    if (!exact && path === "/sitemap.xml") {
      const locs = bytes => [...bytes.toString().matchAll(/<loc>([^<]+)<\/loc>/g)].map(m => m[1]).sort();
      if (JSON.stringify(locs(a.body)) === JSON.stringify(locs(b.body))) match = "same-locations";
    }
    if (!exact && comparable(a.body, left.type) === comparable(b.body, right.type)) match = "normalized";
    if (match === "different") issues.push("body");
    rows.push({ path, left, right, match, issues });
  } catch (e) {
    if (e.message === "release changed") throw e;
    rows.push({ path, issues: ["request-failure"] });
  }
}
await verify();
const failures = rows.filter(row => row.issues.length);
writeFileSync(values.out, JSON.stringify({ start, end: new Date().toISOString(), pin, rows }, null, 2), { flag:"wx" });
console.log({ routes: rows.length, exact: rows.filter(r => r.match === "exact").length, review: failures.length });
if (failures.length) process.exitCode = 1;
