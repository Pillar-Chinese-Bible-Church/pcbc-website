import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { render, reviewPaths } from "../google/direct-render.mjs";
import { sweepPreviews } from "../google/preview-cache.mjs";
import { at, approvalId, lesson, call, copy, renderedFixture, cachedDocs, unpack } from "./fixtures/direct.js";

// The real preview used to populate the cache also exercises the private
// lesson markup and the single-page fallback against the same proof.
async function reviewLesson(f,change){
  let builds=0;
  const portal=f.app("portal",{renderer(...args){builds++;return render(...args);}});
  const {key:id}=change;
  const path="/en/sunday-school/"+id+"/";
  const count=f.objects.size;
  for(const bad of ["/","/contact/","/sunday-school/another/","/en/../","/zh/sunday-school/"+id+"/"]){
    await call(portal,"render",{...change,path:bad},404);
  }
  await call(portal,"preview",{...change,path},400);
  await call(portal,"preview",{...change,pages:{}},400);
  assert.equal(builds,0);
  const proof=await call(portal,"preview",change);
  assert.equal(builds,1);
  assert.equal(proof.build,(await call(portal,"active")).build);
  assert.deepEqual(Object.keys(proof.pages),reviewPaths(change));
  for(const html of Object.values(proof.pages)){
    assert.match(html,/<div class="sermon-video"><!--pcbc-preview-video--><\/div>/);
    assert.match(html,/<section id="slides">[^]*?<!--pcbc-preview-slides-->\s*<\/section>/);
    assert.equal(html.match(/<!--pcbc-preview-/g)?.length,2);
    assert.doesNotMatch(html,/<script|<iframe|https?:\/\/| href=|data-video|<form|srcset|class="lesson-tools">\s*<h2>[^<]*<\/h2>\s*<a/i);
    assert.match(html,/\.sermon-video iframe\s*\{[^}]*height:\s*100%/);
    assert.match(html,/\.school #slides iframe\s*\{[^}]*56\.25cqw/);
  }
  const page=await call(portal,"render",{...change,path,previewDigest:proof.previewDigest});
  assert.equal(builds,2);
  assert.equal(page.html,proof.pages[path]);
  assert.equal(page.previewDigest,proof.previewDigest);
  assert.equal(page.sourceSha,proof.sourceSha);
  assert.equal(page.pages,undefined);
  assert.equal(f.objects.size,count);
  assert.equal(f.commits.length,1);
  return proof;
}

test("private lesson preview, single-page fallback, verified lesson and bulletin cache, corruption, eviction and expiry",{timeout:240000},async()=>{
  const base=await renderedFixture();
  const {active}=base;
  const cold=()=>assert.fail("Unexpected full render");
  const app=(f,renderer=cold)=>f.app("portal",{clock:()=>f.flags.wall,renderer});
  const lessonEdit=lesson(base.data,active.releaseId);
  const reviewed=await reviewLesson(base,lessonEdit);
  const req={...lessonEdit,approvalId,previewDigest:reviewed.previewDigest};
  const [[slot,saved]]=cachedDocs(base);
  assert.ok(Buffer.from(saved.fields.packed.bytesValue,"base64").length<900*1024);
  const warm=copy(base);
  warm.flags.lost=true;
  const result=await call(app(warm),"publish",req);
  assert.equal(result.sourceSha,reviewed.sourceSha);
  assert.equal(cachedDocs(warm).length,0);
  assert.deepEqual(await call(app(warm),"publish",req),result);
  assert.equal(warm.commits.length,1);

  const bulletin=copy(base);
  const row=structuredClone(base.data.content.sermons.items[0]);
  row.title.en="Offline bulletin revision";
  const edit={baseReleaseId:active.releaseId,collection:"sermons",key:row.date,row,media:{}};
  const proof=await call(app(bulletin,render),"preview",edit);
  bulletin.flags.wall+=60000;
  bulletin.flags.onCommit=writes=>{if(writes.some(w=>w.delete))throw Error("cleanup unavailable");};
  const approval={...edit,approvalId,previewDigest:proof.previewDigest};
  const approved=await call(app(bulletin),"publish",approval);
  assert.equal(approved.sourceSha,proof.sourceSha);
  assert(cachedDocs(bulletin).some(([,doc])=>doc.fields.proof.stringValue===proof.previewDigest));
  bulletin.flags.onCommit=null;
  assert.deepEqual(await call(app(bulletin),"publish",approval),approved);
  assert.equal(bulletin.commits.length,1);
  await sweepPreviews(bulletin.store,bulletin.flags.wall);
  assert.equal(cachedDocs(bulletin).length,0);

  const stale=copy(base);
  await sweepPreviews(stale.store,at+3599999);
  assert(stale.docs.has(slot));
  const expiry=stale.app("expire",{clock:()=>at+3600000});
  assert.equal((await call(expiry,"expire",{})).unchanged,true);
  assert(!stale.docs.has(slot));
  const raced=copy(base);
  raced.flags.onCommit=writes=>{
    if(writes.some(w=>w.delete))raced.set(slot,{...saved.fields,at:{integerValue:String(at+3600000)}});
  };
  await sweepPreviews(raced.store,at+3600000);
  assert.equal(raced.docs.get(slot).fields.at.integerValue,String(at+3600000));
  assert.throws(()=>raced.store.previewSlot(8));
  assert.throws(()=>raced.store.previewSlot("../active"));
  assert.throws(()=>raced.store.previewSlot(0).remove({}));
  const invalid=copy(base);
  invalid.set("website/active",{...invalid.docs.get("website/active").fields,websiteBuild:{stringValue:"a".repeat(64)}});
  await call(app(invalid),"publish",req,409);
  assert(!invalid.docs.has(slot));
  const failedSweep=copy(base);
  failedSweep.flags.onCommit=writes=>{if(writes.some(w=>w.delete))throw Error("cleanup unavailable");};
  assert.equal((await call(failedSweep.app("expire",{clock:()=>at+3600000}),"expire",{})).unchanged,true);
  assert(failedSweep.docs.has(slot));

  for(const scenario of ["oversize","age","corrupt","delta","path","base","wrongApproval","differentEdit"]){
    const f=copy(base);
    const doc=f.docs.get(slot);
    const request=structuredClone(req);
    if(scenario==="oversize")doc.fields.packed.bytesValue="A".repeat(4*1024*1024);
    if(scenario==="age")f.flags.wall=at+3600000;
    if(scenario==="corrupt")doc.fields.packed.bytesValue="AAAA";
    if(scenario==="base")f.set("website/active",f.docs.get("website/active").fields);
    if(scenario==="wrongApproval")request.previewDigest="0".repeat(64);
    if(scenario==="differentEdit")request.row.title.en="A different lesson";
    if(["path","delta"].includes(scenario)){
      const payload=unpack(doc);
      if(scenario==="path")payload.manifest.files["../../attack.html"]=payload.manifest.files["index.html"];
      else payload.delta[Object.keys(payload.delta)[0]]=Buffer.from("<script>bad</script>").toString("base64");
      doc.fields.packed.bytesValue=gzipSync(JSON.stringify(payload)).toString("base64");
    }
    let rebuilt=0;
    await call(app(f,()=>{rebuilt++;throw Error("fallback reached");}),"publish",request,503);
    assert.equal(rebuilt,1,scenario);
    assert.equal(f.commits.length,0);
    if(["wrongApproval","differentEdit"].includes(scenario))assert(f.docs.has(slot));
  }
});
