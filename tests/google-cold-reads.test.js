import test from "node:test";
import assert from "node:assert/strict";
import { digest, canonical } from "../google/release.mjs";
import { releaseReader } from "../google/storage.mjs";
import { batch } from "../google/release-store.mjs";

function manifest(bytes) {
  const entry={size:bytes.length,sha256:digest(bytes)};
  const files=Object.fromEntries(["index.html", "en/index.html", "zh-hant/index.html", "sitemap.xml",
    "assets/bulletins.json", "assets/sermon-weeks.json", "images/giving-zelle.webp"].map(path=>[path,entry]));
  const body={version:2,sourceSha:"a".repeat(40),contentRevision:digest(bytes),rendererDigest:digest("code"),files};
  return {releaseId:digest(canonical(body)),...body};
}

test("eight cold callers check the pointer separately and share verified reads per release",async()=>{
  const first=manifest("one"),second=manifest("two");
  let active=first,checks=0,manifests=0,files=0;
  const current=releaseReader({
    active(){checks++;return active.releaseId;},
    async get(pin,path){
      const a=pin===first.releaseId;
      if(path==="manifest.json"){manifests++;return JSON.stringify(a?first:second);}
      files++;
      return Buffer.from(a?"one":"two");
    },
  });
  const callers=await Promise.all(Array.from({length:8},()=>current()));
  await Promise.all(callers.map(release=>release.bytes("index.html")));
  assert.deepEqual([checks,manifests,files],[8,1,1]);
  active=second;
  const next=await current();
  assert.equal((await next.bytes("index.html")).toString(),"two");
  assert.equal((await callers[0].bytes("index.html")).toString(),"one");
  await assert.rejects(next.bytes("unlisted"),/Unlisted/);
  assert.deepEqual([checks,manifests,files],[9,2,2]);
});

test("a failed shared lookup is discarded and the next read verifies fresh bytes",async()=>{
  const release=manifest("one");
  let attempts=0;
  const current=releaseReader({async get(){
    return ["bad manifest",JSON.stringify(release),"bad","one"][attempts++];
  }});
  for(const result of await Promise.allSettled([current(release.releaseId),current(release.releaseId)]))
    assert.equal(result.status,"rejected");
  const {bytes}=await current(release.releaseId);
  for(const result of await Promise.allSettled([bytes("index.html"),bytes("index.html")]))
    assert.match(result.reason.message,/Invalid object/);
  assert.equal(await bytes("index.html"),"one");
  assert.equal(attempts,4);
});

test("a failed poster batch drains all eight outstanding copies before unwinding",async()=>{
  let started=0,finished=0;
  await assert.rejects(batch(Array.from({length:14},(_,i)=>i),async index=>{
    started++;
    if(index===0)throw Error("bad poster");
    await new Promise(resolve=>setImmediate(resolve));
    finished++;
  }),/bad poster/);
  assert.deepEqual([started,finished],[8,7]);
});
