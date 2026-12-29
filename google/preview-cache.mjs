// Private, disposable optimization. Only the server may create these documents.
// No draft inputs, original uploads, approval IDs or API results are stored.
import assert from "node:assert/strict";
import { mkdir,readFile,rename,writeFile } from "node:fs/promises";
import { dirname,join } from "node:path";
import { gzipSync,gunzipSync } from "node:zlib";
import { sundayWindow } from "../lib/sermon-calendar.js";
import { verifyManifest,canonical,digest,id } from "./release.mjs";
import { inspect } from "./canonical.mjs";
import { withRenderer,rendererFingerprint } from "./workspace.mjs";
import { productionFingerprint } from "./contact-render.mjs";

const ttl=3600000,maxPacked=900*1024,maxRaw=12*1024*1024;
const hash=value=>digest(canonical(value));
export const previewProof=(base,build,manifest)=>hash([base,build,manifest.releaseId]);

// Repeated edits of a row replace one slot. A collision can only cause a miss.
export function slot(store,{baseReleaseId,collection,key}){
  return store.previewSlot(parseInt(hash([baseReleaseId,collection,key]).slice(0,2),16)%8);
}

function identity({request,build,pointer,data}) {
  return hash([1,request.baseReleaseId,pointer.updateTime,build,data.content.sourceSha,data.contentRevision]);
}

export function sameWindow(data,from,to) {
  return canonical(sundayWindow(from))===canonical(sundayWindow(to)) &&
    data.content.events.items.every(event=>(Date.parse(event.end)>from)===(Date.parse(event.end)>to));
}

export function fresh(doc,pointer,now) {
  const at=Number(doc.fields.at?.integerValue);
  return doc.fields.baseVersion?.stringValue===pointer.updateTime &&
    Number.isSafeInteger(at) && at<=now && now-at<ttl && now-Date.parse(doc.updateTime)<ttl;
}

async function activeManifest(store,base){
  assert.match(base,id);
  return verifyManifest(JSON.parse(await store.read("releases/"+base+"/manifest.json")),base);
}

function originals(data){
  return new Map(Object.values(data.media).map(bytes=>[digest(bytes),bytes]));
}

function checked(bytes,entry) {
  assert.equal(bytes.length,entry.size);
  assert.equal(digest(bytes),entry.sha256);
  return bytes;
}

export async function savePreview(context,manifest) {
  const {store,request,pointer,build,data,dir,now}=context;
  try{
    const base=request.baseReleaseId;
    const active=await activeManifest(store,base);
    const media=originals(data),delta={};
    let size=0;
    for(const [path,entry] of Object.entries(manifest.files)){
      if(media.has(entry.sha256)||active.files[path]?.sha256===entry.sha256)continue;
      size+=entry.size;
      if(size>maxRaw)return;
      delta[path]=checked(await readFile(join(dir,"output/files",path)),entry).toString("base64");
    }
    const raw=Buffer.from(JSON.stringify({manifest,delta}));
    if(raw.length>maxRaw)return;
    const packed=gzipSync(raw);
    if(packed.length>maxPacked)return;
    const target=slot(store,request);
    const previous=await target.read();
    if((await store.active()).updateTime!==pointer.updateTime)return;
    await target.save({
      identity:{stringValue:identity(context)},at:{integerValue:String(now)},
      baseVersion:{stringValue:pointer.updateTime},
      proof:{stringValue:previewProof(base,build,manifest)},
      packed:{bytesValue:packed.toString("base64")},
    },previous);
  }catch{/* A missing cache entry never prevents private review. */}
}

async function restore(context,doc){
  const {store,request,build,data,dir,key,now}=context;
  const {baseReleaseId:base,previewDigest}=request;
  assert.equal(doc.fields.proof.stringValue,previewDigest);
  assert(sameWindow(data,Number(doc.fields.at.integerValue),now));
  const value=doc.fields.packed.bytesValue;
  assert(typeof value==="string" && value.length<=4*maxPacked/3);
  const packed=Buffer.from(value,"base64");
  assert.equal(packed.toString("base64"),value);
  const {manifest,delta}=JSON.parse(gunzipSync(packed,{maxOutputLength:maxRaw}));
  // Verify all path names and the approved, complete output before opening
  // even one local file. Never use an unverified delta key as a path.
  verifyManifest(manifest,manifest.releaseId);
  assert.equal(previewProof(base,build,manifest),previewDigest);
  assert.equal(manifest.contentRevision,data.contentRevision);
  assert.equal(manifest.sourceSha,data.content.sourceSha);
  assert.equal(manifest.rendererDigest,productionFingerprint(withRenderer(data,rendererFingerprint),key));
  assert.deepEqual(manifest.eventEnds,Object.fromEntries(data.content.events.items
    .filter(event=>Date.parse(event.end)>now).map(event=>[event.slug,Date.parse(event.end)])));
  const active=await activeManifest(store,base);
  const media=originals(data),files=Object.entries(manifest.files);
  const changes=files.filter(([path,e])=>!media.has(e.sha256)&&active.files[path]?.sha256!==e.sha256);
  assert.deepEqual(Object.keys(delta).sort(),changes.map(([name])=>name).sort());
  const out=join(dir,"restored");
  await mkdir(out);
  for(let i=0;i<files.length;i+=8){
    const results=await Promise.allSettled(files.slice(i,i+8).map(async ([path,entry])=>{
      const bytes=media.get(entry.sha256)??(Object.hasOwn(delta,path)
        ? Buffer.from(delta[path],"base64") : await store.read("releases/"+base+"/files/"+path));
      checked(bytes,entry);
      const file=join(out,"files",path);
      await mkdir(dirname(file),{recursive:true});
      await writeFile(file,bytes,{flag:"wx"});
    }));
    assert(results.every(r=>r.status==="fulfilled"));
  }
  await writeFile(join(out,"manifest.json"),canonical(manifest),{flag:"wx"});
  inspect(out,manifest.releaseId,"production",key);
  // On any failure the clean fallback renderer still owns its own output path.
  await rename(out,join(dir,"output"));
  return {manifest};
}

export async function reusePreview(context){
  const {store,request,pointer,now}=context;
  try{
    const target=slot(store,request),doc=await target.read();
    if(!doc || doc.fields.proof?.stringValue!==request.previewDigest)return;
    try{
      assert(fresh(doc,pointer,now));
      if(doc.fields.identity?.stringValue!==identity(context))return;
      return await restore(context,doc);
    }catch{await target.remove(doc);}
  }catch{/* Fall back to the original full render, with the same approval. */}
}

export async function discardPreview(store,request){
  try{
    const target=slot(store,request),doc=await target.read();
    if(doc && doc.fields.proof?.stringValue===request.previewDigest)await target.remove(doc);
  }catch{/* Expiry retries abandoned generations. */}
}

export async function sweepPreviews(store,now){
  try{
    const targets=Array.from({length:8},(_,i)=>store.previewSlot(i));
    const seen=await Promise.allSettled(targets.map(target=>target.read()));
    const pointer=await store.active();
    await Promise.allSettled(seen.map(async (result,i)=>{
      const doc=result.status==="fulfilled"&&result.value;
      if(doc&&!fresh(doc,pointer,now))await targets[i].remove(doc);
    }));
  }catch{/* Best effort, including when the expiry operation has no work. */}
}
