// Anonymous GET-only checks. Record only public delivery attributes.
// Each request stays on the two pinned origins, including on redirects.
import { writeFileSync, existsSync } from "node:fs";
import { strict as assert } from "node:assert";
import { setTimeout as wait } from "node:timers/promises";
import { documentHeaders } from "../../lib/security-headers.js";
import { live, review, pin, verify, probe, hash, comparable } from "./paired.mjs";

const output = process.argv[2];
assert.ok(output && !existsSync(output));
const started = new Date().toISOString();
const delivery = [];
await verify();
async function read(origin,path,encoding) {
  const result = await probe(origin,path,encoding);
  if (origin === review && result.headers["x-pcbc-release"]) assert.equal(result.headers["x-pcbc-release"],pin);
  await wait(800);
  return result;
}
function select(r) {
  const {meta,headers} = r;
  return {
    status:meta.status, redirect:meta.redirect, bytes:meta.bytes, encoding:meta.encoding,
    varyEncoding:/\baccept-encoding\b/i.test(headers.vary ?? ""),
    type:headers["content-type"]?.split(";")[0], cache:meta.cache, policy:headers["cache-control"],
    noindex:/\bnoindex\b/i.test(headers["x-robots-tag"] ?? ""),
    security:Object.entries(documentHeaders).filter(([k,v])=>headers[k.toLowerCase()]!==v).map(([k])=>k)
  };
}
for (const [path, type] of [["/", "text/html"],["/assets/site.css","text/css"],["/assets/site.js","application/javascript"],
  ["/assets/release.json","application/json"],["/images/bulletins/2026-12-27/cover.jpg","image/jpeg"],
  ["/sermons/2026-12-27/bulletin/","text/html"],["/sermons/","text/html"],["/bulletin/",null]]) {
  const compress = ["text/html","text/css","application/javascript"].includes(type);
  let digest;
  for (const offered of ["gzip","identity"]) {
    const b = await read(review,path,offered);
    const right = select(b);
    const issues = [];
    if (right.status !== (type ? 200 : 302)) issues.push("status");
    if (type && right.type !== type) issues.push("type");
    if (!right.noindex) issues.push("indexable");
    if (right.security.length) issues.push("security");
    if (compress && !right.varyEncoding) issues.push("vary");
    if (right.encoding !== (compress ? offered : "identity")) issues.push("encoding");
    if (digest && hash(b.body)!==digest) issues.push("changed decoded body");
    digest = hash(b.body);
    if (!["/","/assets/site.css","/assets/site.js"].includes(path) && right.cache!=="no-store") issues.push("cache");
    delivery.push({path,offered,right,issues});
  }
}
for (const prefix of ["","/en","/zh-hant"]) {
  for (const suffix of ["/about","/index.html","/about/index.html","/404.html","/404","/phase7-missing/"]) {
    const path = prefix+suffix;
    const a = await read(live,path,"identity");
    const b = await read(review,path,"identity");
    const left = select(a), right = select(b);
    const issues = [];
    const expected = suffix==="/404" ? 200 : suffix.endsWith("missing/") ? 404 : 308;
    if (right.status!==expected || right.status!==left.status) issues.push("status");
    if (right.redirect!==left.redirect) issues.push("redirect");
    if (expected!==308 && comparable(a.body,left.type)!==comparable(b.body,right.type)) issues.push("body");
    if (right.cache!=="no-store") issues.push("cache");
    if (!right.noindex) issues.push("indexable");
    if (right.security.length) issues.push("security");
    delivery.push({path,offered:"identity",left,right,issues});
  }
}
await verify();
writeFileSync(output,JSON.stringify({pin,started,finished:new Date().toISOString(),delivery},null,2),{flag:"wx"});
const issues = delivery.filter(o=>o.issues.length);
console.log({total:delivery.length,issues:issues.map(o=>[o.path,o.offered,o.issues])});
if (issues.length) process.exitCode=1;
