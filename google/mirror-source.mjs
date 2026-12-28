// Historical Pages mirror rehearsals only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha } from "./release.mjs";
import { archiveLimit,buildFingerprint,readArchive,sourceInventory } from "./source-inventory.mjs";
export { buildFingerprint,mutable,readArchive,sourceInventory } from "./source-inventory.mjs";
export const baseline = "c6585dc44d612adaa406996ca64bfa40ed92676a";
const text = new TextDecoder("utf-8", { fatal:true });
// The trusted build context supplies this file, never the downloaded tree.
// Keep the historical inventory for isolated rehearsals without a packaged build.
import { packaged } from "./packaged.mjs";
export { packaged };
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
