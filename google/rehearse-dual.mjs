// Offline only. Two existing public Git objects feed the real mirror, storage
// adapter, renderer, production reader and comparison reader. No remote fetch.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { sync } from "./mirror-job.mjs";
import { pagesMarker,baseline as historical } from "./mirror-source.mjs";
import { activeReader } from "./canonical-active.mjs";
import { website } from "./reader.mjs";
import { googleSource } from "./storage.mjs";
import { digest } from "./release.mjs";

// Optional pair of local fixture commits with the same content and the new renderer.
const [baseline=historical,second="7a6354de770e6ed163616617c6fb1f654aedf144"]=process.argv.slice(2);
for(const revision of [baseline,second])assert.match(revision,/^[0-9a-f]{40}$/);
const env={WEBSITE_DATABASE:"pcbc-website",WEBSITE_BUCKET:"pcbc-production-published-562809889891",
  CONTACT_MODE:"production",WEBSITE_ORIGIN:"https://pillarcbc.org",RECAPTCHA_SITE_KEY:"fixture-canonical",
  MIRROR_BUILD:"sha256:"+"a".repeat(64)};
const database="projects/pcbc-production/databases/pcbc-website/documents";
const db="https://firestore.googleapis.com/v1/"+database;
const objects="https://storage.googleapis.com/storage/v1/b/"+env.WEBSITE_BUCKET+"/o/";
const upload="https://storage.googleapis.com/upload/storage/v1/b/"+env.WEBSITE_BUCKET+"/o?";
const files=new Map(),documents=new Map(),approvals=new Set(),events=[];
let head=baseline,pages=baseline,generation=0,checks=0,uploads=0,reused=0,failAt=0,offlineCalls=0,mailCalls=0;
let now=Date.parse("2026-12-23T12:00:00Z");
const clock=()=>now;
const bad=status=>new Response(null,{status});
const current=()=>documents.get(database+"/website/active");
const active=()=>current()?.fields.releaseId.stringValue;
const archives=new Map([baseline,second].map(sha=>[sha,execFileSync("git",
  ["archive","--format=tar.gz","--prefix=pcbc-website-"+sha+"/",sha],{
    maxBuffer:64<<20,env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:"1",GIT_ALLOW_PROTOCOL:""}})]));
globalThis.fetch=()=>{throw Error("Network access forbidden in rehearsal");};
async function mock(url,options={}) {
  offlineCalls++;
  const method=options.method??"GET";
  if(url==="http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token")
    return Response.json({access_token:"fixture-only",expires_in:3600},{headers:{"Metadata-Flavor":"Google"}});
  if(url.startsWith(db+"/")||url===db+":commit"||url.startsWith(objects)||url.startsWith(upload)){
    assert.equal(options.headers.Authorization,"Bearer fixture-only");
    if(url===db+":commit"){
      assert.equal(method,"POST");
      const {writes}=JSON.parse(options.body);
      assert.equal(writes.length,2);
      for(const {update,currentDocument} of writes){
        const old=documents.get(update.name);
        assert.deepEqual(currentDocument,old?{updateTime:old.updateTime}:{exists:false});
      }
      for(const {update} of writes)documents.set(update.name,{...update,updateTime:String(++generation)});
      return Response.json({});
    }
    if(url.startsWith(db+"/")){
      assert.equal(method,"GET");
      const entry=documents.get(database+url.slice(db.length));
      return entry?Response.json(entry):bad(404);
    }
    if(url.startsWith(upload)){
      const query=new URL(url).searchParams;
      assert.equal(method,"POST");assert.equal(query.get("ifGenerationMatch"),"0");
      const name=query.get("name");
      if(++uploads===failAt)return bad(503);
      if(files.has(name)){reused++;return bad(412);}
      files.set(name,Buffer.from(options.body));return bad(200);
    }
    assert.equal(method,"GET");
    const name=decodeURIComponent(url.slice(objects.length).split("?")[0]);
    return files.has(name)?new Response(files.get(name)):bad(404);
  }
  if(/resend|subscriber|sender\.net/.test(url))mailCalls++;
  assert.equal(method,"GET");assert.equal(options.redirect,"error");assert.equal(options.credentials,"omit");
  assert.equal(options.headers.Authorization,undefined);
  if(url==="https://api.github.com/repos/Pillar-Chinese-Bible-Church/pcbc-website/git/ref/heads/live")
    return Response.json({ref:"refs/heads/live",object:{type:"commit",sha:head}});
  if(url===pagesMarker){
    checks++;
    return Response.json({version:1,revision:pages,branch:"live"},{headers:{"Cache-Control":"no-store"}});
  }
  assert.equal(url,"https://codeload.github.com/Pillar-Chinese-Bible-Church/pcbc-website/tar.gz/"+head);
  return new Response(archives.get(head));
}
export const reader=activeReader(env,mock,clock);
const review=website(googleSource(env,mock),clock,{CONTACT_MODE:"review-delivery",RECAPTCHA_SITE_KEY:"fixture-review"});
const get=(path,host=env.WEBSITE_ORIGIN)=>reader(new Request(host+path));
const marker=async()=>{
  const response=await get("/assets/release.json?check=offline");
  assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");
  assert.equal(response.headers.get("x-pcbc-release"),active());
  const proof=await response.json();
  const v2=await review(new Request("https://pcbc-web-review-562809889891.web.app/assets/release.json"));
  assert.match(v2.headers.get("x-robots-tag"),/noindex/);
  const metadata=await v2.json();
  assert.equal(metadata.releaseId,active());
  assert.deepEqual(proof,{version:1,revision:metadata.sourceSha,branch:"live"});
  return proof.revision;
};
const poster="/images/event-christmas-eve-2026-f7f8adf9b6099715.jpg";
const cover="/images/bulletins/2026-12-27/cover.jpg";
const hash=async path=>{const response=await get(path);assert.equal(response.status,200);return digest(Buffer.from(await response.arrayBuffer()));};
const observe=async(label,expected,approved=false)=>{
  const revision=await marker();
  assert.equal(revision,expected);
  // One fake observer only. It never dispatches mail or writes an actual receipt.
  if(approved && head===revision && pages===revision) approvals.add(revision);
  events.push({label,source:revision.slice(0,8),release:active().slice(0,12),simulatedReceipts:approvals.size});
};
const copy=async(step=()=>{})=>{
  const start=performance.now();
  const r=await sync({env,request:mock,step,clock});
  assert.equal(r.releaseId,active());
  return {status:r.status,ms:Math.round(performance.now()-start)};
};
const start=performance.now();
const first=await copy();const prior=structuredClone(current());
await observe("first publish",baseline,true);
const original=await hash(cover),art=await hash(poster);
assert.ok(original.startsWith("5d03aec5"));assert.ok(art.startsWith("f7f8adf9b6099715"));
for(const prefix of ["","/en","/zh-hant"]){
  const page=await get(prefix+"/contact/");
  assert.match(await page.text(),/data-contact-mode="production"/);
  assert.equal(page.headers.get("x-robots-tag"),null);
  assert.equal((await get(prefix+"/events/christmas-eve-2026/")).status,200);
}
assert.match(await (await get("/events/christmas-eve-2026/calendar.ics")).text(),/BEGIN:VCALENDAR/);
assert.match(await (await get("/robots.txt")).text(),/Allow: \//);
assert.match((await get("/","https://pcbc-web-live-562809889891.web.app")).headers.get("x-robots-tag"),/noindex/);
assert.equal((await get("/en/?topic=visit","https://www.pillarcbc.org")).headers.get("location"),"https://pillarcbc.org/en/?topic=visit");
now=Date.parse("2026-12-25T05:30:00Z");
assert.equal((await get("/events/christmas-eve-2026/")).status,404);
assert.equal((await get("/events/christmas-eve-2026/calendar.ics")).status,404);
assert.doesNotMatch(await (await get("/")).text(),/christmas-eve-2026/);
head=second;
await assert.rejects(copy(),/revision mismatch/);
await observe("Pages still stale",baseline,true);
pages=second;
failAt=uploads+20;
await assert.rejects(copy(),/upload failed/);
assert.equal(active(),prior.fields.releaseId.stringValue);
assert.equal(await hash(cover),original);
await observe("copy interrupted",baseline,true);
now+=30000;
await assert.rejects(copy(stage=>{if(stage==="recheck")pages=baseline;}),/revision mismatch/);
assert.ok(reused>0);
await observe("Pages changed before activation",baseline,true);
pages=second;
now+=30000;
const retry=await copy();
await observe("second publish via copy retry",second,true);
assert.equal(current().fields.rollbackId.stringValue,prior.fields.releaseId.stringValue);
assert.equal(await hash(poster),art);
assert.equal(await hash("/images/bulletin-"+original+".jpg"),original);
const replacement=await hash(cover);
assert.ok(replacement.startsWith("b032fdf0"));
assert.equal((await get("/en/bulletin/")).headers.get("location"),"/en/sermons/2026-12-27/bulletin/");
const complete=structuredClone(current());
const duplicate=await copy();assert.equal(duplicate.status,"unchanged");
await observe("duplicate notification",second,true);
assert.equal(approvals.size,2);
const rollback=async doc=>{
  const previous=active();
  const target=structuredClone(doc);
  target.updateTime=String(++generation);target.fields.rollbackId={stringValue:previous};
  documents.set(target.name,target);
};
await rollback(prior);
await observe("rollback with approvals held",baseline);
assert.equal(await hash(cover),original);
assert.equal(await hash(poster),art);
await rollback(complete);
await observe("restore verified second release",second);
assert.equal(await hash(cover),replacement);
assert.equal(await hash(poster),art);
assert.equal(approvals.size,2);assert.equal(mailCalls,0);
assert.equal([...files.keys()].filter(name=>name.endsWith("/manifest.json")).length,2);
console.log(JSON.stringify({events,first,retry,duplicate,checks,offlineCalls,mailCalls,reused,ms:Math.round(performance.now()-start)},null,2));
