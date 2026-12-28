// GitHub codeload emits a PAX commit comment and a single ustar prefix.
// Parse a bounded, deliberately narrow subset in memory. Never extract an
// archive into the renderer directory or evaluate any downloaded module.
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import { existsSync, readFileSync } from "node:fs";
import { sha, digest } from "./release.mjs";

export const baseline = "c6585dc44d612adaa406996ca64bfa40ed92676a";
const text = new TextDecoder("utf-8", { fatal:true });
const archiveLimit = 64 << 20;
const sourceLimit = 128 << 20;
const readString = bytes => text.decode(bytes).replace(/\0+$/, "");
function octal(bytes) {
  const field = readString(bytes).replace(/[\0 ]+$/,"");
  assert.match(field,/^[0-7]+$/);
  return parseInt(field,8);
}

export function readArchive(bytes, source) {
  assert.match(source,sha);
  assert.ok(bytes.length <= archiveLimit);
  const tar = gunzipSync(bytes, { maxOutputLength:sourceLimit });
  const files = new Map(), seen = new Set();
  const prefix = "pcbc-website-"+source+"/";
  let offset=0;
  while (offset+512<=tar.length && tar[offset]) {
    const head = tar.subarray(offset, offset+512);
    const type = String.fromCharCode(head[156]);
    assert.equal(head.toString("ascii",257,265),"ustar\x0000");
    assert.equal(head.reduce((sum,b,i)=>sum+(i>=148 && i<156 ? 32 : b),0),octal(head.subarray(148,156)));
    const name = readString(head.subarray(0,100)), base = readString(head.subarray(345,500));
    const full = base ? base+"/"+name : name;
    const size = octal(head.subarray(124,136));
    assert.ok(size<=16<<20 && seen.size<5000 && offset+512+size<=tar.length);
    const value = tar.subarray(offset+512,offset+512+size);
    if (!offset) {
      assert.equal(type,"g");
      assert.equal(full,"pax_global_header");
      assert.equal(text.decode(value),"52 comment="+source+"\n","GitHub archive commit mismatch");
    } else {
      assert.ok(type==="0" || (type==="5" && !size && full.endsWith("/")), "Unsupported archive member");
      assert.ok(full.startsWith(prefix) && !seen.has(full), "Duplicate or unpinned archive member");
      seen.add(full);
      const path = full.slice(prefix.length);
      assert.ok(path.split("/").every(s=>s!=="." && s!==".." && /^[a-zA-Z0-9._@+\[\]-]*$/.test(s)));
      if (type==="0") {
        assert.ok(path && !path.startsWith("/") && !path.endsWith("/") && !path.includes("//"));
        files.set(path,value);
      }
    }
    offset+=512+Math.ceil(size/512)*512;
  }
  assert.ok(files.size && offset+1024<=tar.length && tar.length%512===0 && !tar.subarray(offset).some(Boolean),
    "Incomplete GitHub archive");
  return files;
}

// Compare every executable, template, static asset, schema and build input
// against the approved upstream tree. New unclassified paths also need review.
export function mutable(path) {
  if (/^content\/(?:events|sermons|sunday-school)\.yml$/.test(path)) return true;
  if (/^src\/_data\/(?:about|beliefs|events|giving|homepage|photos|site|values)\.yml$/.test(path)) return true;
  return /^src\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/.test(path) && path!=="src/images/church-logo-white.png";
}
export function sourceInventory(files) {
  return Object.fromEntries([...files].filter(([path]) =>
    !mutable(path) && !/^(?:tests\/|\.github\/|[^/]+\.md$)/.test(path))
    .map(([path,bytes])=>[path,digest(bytes)]).sort(([a],[b])=>a<b?-1:a>b?1:0));
}
// The trusted build context supplies this file, never the downloaded tree.
// Keep the historical inventory for isolated rehearsals without a packaged build.
const pin = new URL("deployed-source.sha256", import.meta.url);
export const packaged = existsSync(pin) ? readFileSync(pin,"utf8").trim() : undefined;
export function buildFingerprint(files) {
  return digest(JSON.stringify(sourceInventory(files)));
}
export function checkSource(files, expected=packaged) {
  if(expected!==undefined) {
    assert.match(expected,/^[0-9a-f]{64}$/);
    assert.equal(buildFingerprint(files),expected,"Unreviewed public source drift: rebuild required");
    return;
  }
  const approved = JSON.parse(readFileSync(new URL("mirror-base.json", import.meta.url)));
  assert.equal(approved.source,baseline);
  const actual = sourceInventory(files);
  const drift = [...new Set([...Object.keys(approved.files),...Object.keys(actual)])]
    .filter(name=>actual[name]!==approved.files[name]);
  if (drift.length) throw new Error("Unreviewed public source drift: "+drift.slice(0,6).join(", "));
}

async function download(url, limit, request) {
  const response = await request(url, { redirect:"error", credentials:"omit", cache:"no-store",
    signal:AbortSignal.timeout(60000), headers:{"user-agent":"PCBC-public-mirror/1.0"} });
  assert.ok(response.status===200 && !response.redirected && response.body, "Public source unavailable");
  const chunks = [];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    assert.ok(size<=limit,"Public source exceeds limit");
    chunks.push(chunk);
  }
  return { bytes:Buffer.concat(chunks), headers:response.headers };
}
// The canonical domain is downstream of this job after the hosting switch.
export const pagesMarker="https://pillarcbc.pages.dev/assets/release.json";
export async function confirmLive(source, request=fetch) {
  assert.match(source,sha);
  const {bytes,headers} = await download(pagesMarker,2048,request);
  assert.match(headers.get("cache-control")||"",/\bno-store\b/i);
  const marker=JSON.parse(text.decode(bytes));
  assert.ok(marker.version===1 && marker.branch==="live" && marker.revision===source, "Cloudflare live revision mismatch");
}
export async function githubSource(source, request=fetch) {
  assert.match(source,sha);
  const url="https://codeload.github.com/Pillar-Chinese-Bible-Church/pcbc-website/tar.gz/"+source;
  const {bytes}=await download(url,archiveLimit,request);
  const files=readArchive(bytes,source);
  checkSource(files);
  return files;
}
