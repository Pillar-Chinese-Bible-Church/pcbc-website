import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { render } from "../google/direct-render.mjs";
import { sweepPreviews } from "../google/preview-cache.mjs";
import { at, approvalId, body, lesson, event, fake, call, init, simple, cachedDocs, unpack } from "./fixtures/direct.js";

test("verified lesson and bulletin cache, corruption, eviction, age, expiry, and delayed event fallback",{timeout:240000},async()=>{
  const base=fake();
  base.data=body();
  init(base,base.data,simple(base.data).manifest);
  const active=await base.app("rebuild").rebuild();
  const copy=f=>{
    const g=fake();
    for(const [k,v] of f.docs)g.docs.set(k,structuredClone(v));
    for(const [k,v] of f.objects)g.objects.set(k,v);
    g.flags.wall=at+120000;
    return g;
  };
  const cold=()=>assert.fail("Unexpected full render");
  const app=(f,renderer=cold)=>f.app("portal",{clock:()=>f.flags.wall,renderer});
  const lessonEdit=lesson(base.data,active.releaseId);
  const reviewed=await call(app(base,render),"preview",lessonEdit);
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

  const delayed=copy(base);
  const proposal=event(base.data,active.releaseId);
  delayed.flags.onCommit=writes=>{if(writes.some(w=>w.update?.name.includes("websitePreviewBuilds/")))throw Error("no cache write");};
  const eventProof=await call(app(delayed,render),"preview",proposal);
  assert(!cachedDocs(delayed).some(([,d])=>d.fields.proof.stringValue===eventProof.previewDigest));
  delayed.flags.wall+=300000;
  delayed.flags.onCommit=null;
  const published=await call(app(delayed,render),"publish",{...proposal,approvalId,previewDigest:eventProof.previewDigest});
  assert.equal(published.sourceSha,eventProof.sourceSha);
  const calendar=delayed.objects.get("releases/"+published.releaseId+"/files/events/test-event/calendar.ics");
  assert.match(calendar.toString(),/DTSTAMP:20261228T100000Z/);
  const past=copy(base);
  past.flags.wall=Date.parse(proposal.row.end);
  await call(app(past),"publish",{...proposal,approvalId,previewDigest:eventProof.previewDigest},400);
  assert.equal(past.commits.length,0);
});
