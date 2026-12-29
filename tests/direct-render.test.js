import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seed } from "../google/direct-content.mjs";
import { render,reviewPaths } from "../google/direct-render.mjs";
import { at, key, approvalId, body, lesson, event, fake, call, init, fixture, cachedDocs, unpack } from "./fixtures/direct.js";

test("one real preview renders three private lesson pages and the fallback verifies the same proof",{timeout:180000},async()=>{
  const f=await fixture(),root=await call(f.portal,"active");
  let builds=0;
  const portal=f.app("portal",{renderer(...args){builds++;return render(...args);}});
  const change=lesson(f.data,root.releaseId);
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
  assert.equal(proof.build,root.build);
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
});

test("offline real renderer stages no drafts, verifies full bundles, retries failed copy and retains prior event and bulletin images",{timeout:240000},async()=>{
  const f=fake(),data=body();
  const dir=mkdtempSync(join(tmpdir(),"direct-test-"));
  try{
    const {manifest}=render(data,dir,at,key);
    await f.store.exclusive(manifest.releaseId,lease=>f.store.stage(manifest,join(dir,"output"),lease));
    init(f,data,manifest);
    const original=await f.app("rebuild").rebuild();
    assert.equal(original.sourceSha,seed.sourceSha);
    let builds=0;
    const portal=f.app("portal",{clock:()=>f.flags.wall,renderer(...args){builds++;return render(...args);}});
    const change=event(data,original.releaseId);
    const count=f.objects.size;
    const preview=await call(portal,"preview",change);
    const [[slot,saved]]=cachedDocs(f);
    assert.match(slot,/^websitePreviewBuilds\/[0-7]$/);
    const {delta}=unpack(saved);
    assert(!Object.hasOwn(delta,change.row.image.slice(1)));
    assert(!Object.values(delta).includes(Object.values(change.media)[0]));
    assert.equal(builds,1);
    f.flags.wall+=90000;
    assert.deepEqual(Object.keys(preview.pages),reviewPaths(change));
    for(const page of Object.values(preview.pages)){
      assert.match(page,new RegExp(change.row.image));
      assert.doesNotMatch(page,/<script|srcset|<iframe|<form|<!--pcbc-preview-/);
    }
    assert.equal(f.objects.size,count);
    const request={...change,approvalId,previewDigest:preview.previewDigest};
    const expired=fake();
    for(const [k,v] of f.docs)expired.docs.set(k,structuredClone(v));
    for(const [k,v] of f.objects)expired.objects.set(k,v);
    await call(expired.app("portal",{clock:()=>Date.parse(change.row.end)}),"publish",request,400);
    assert.equal(cachedDocs(expired).length,0);
    assert.equal(expired.commits.length,0);
    f.flags.failure=11;
    await call(portal,"publish",request,503);
    assert.equal(builds,1);
    assert(f.docs.has(slot));
    assert.equal((await call(portal,"active")).releaseId,original.releaseId);
    const interrupted=[...f.docs.keys()].find(k=>k.startsWith("websiteStaging/")&&!k.endsWith(original.releaseId));
    assert.ok(interrupted);
    const failedPin=interrupted.split("/")[1];
    assert(!f.docs.has("websiteReleases/"+failedPin));
    assert(!f.docs.has("websiteApprovals/"+approvalId));
    assert(!f.objects.has("releases/"+failedPin+"/manifest.json"));
    const partial=[...f.objects].filter(([path])=>path.startsWith("releases/"+failedPin+"/"));
    assert(partial.length>=8);
    assert.equal(f.docs.get("website/publisherLease").fields.owner.stringValue,"");
    assert.equal(f.flags.uploads.filter(name=>name===f.flags.failedObject).length,3);
    delete f.flags.failedObject;
    const next=await call(portal,"publish",request);
    assert.equal(builds,1);
    assert(!f.docs.has(slot));
    assert.equal(next.releaseId,failedPin);
    for(const [path,bytes] of partial)assert.equal(f.objects.get(path),bytes);
    const expected=Buffer.from(Object.values(change.media)[0],"base64");
    const poster="files"+change.row.image;
    assert.deepEqual(f.objects.get("releases/"+next.releaseId+"/"+poster),expected);
    const later=await f.app("rebuild",{build:"c".repeat(64),clock:()=>at+12*86400000}).rebuild();
    assert.equal(later.sourceSha,next.sourceSha);
    assert.equal(later.contentRevision,next.contentRevision);
    assert.deepEqual(f.objects.get("releases/"+later.releaseId+"/"+poster),expected);
    for(const name of Object.keys(data.media).filter(n=>n.startsWith("bulletin-")))
      assert.deepEqual(f.objects.get("releases/"+later.releaseId+"/files/images/"+name),data.media[name]);
  }finally{rmSync(dir,{force:true,recursive:true});}
});
