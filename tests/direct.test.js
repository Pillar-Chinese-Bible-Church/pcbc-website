import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { candidate,seed,expire } from "../google/direct-content.mjs";
import { inert,previewPages,reviewPaths } from "../google/direct-render.mjs";
import { importPublic, snapshot, editorial } from "../google/workspace.mjs";
import { LeaseConflict,leaseMs } from "../google/writer-lease.mjs";
import { canonical,digest } from "../google/release.mjs";
import { sameWindow } from "../google/preview-cache.mjs";
import { at, build, approvalId, uuid2, body, lesson, event, fake, call, init, simple, fixture } from "./fixtures/direct.js";

test("single-target change excludes drafts, samples, spoofed keys, unreferenced media and stale filenames",()=>{
  const data=body(),edit=lesson(data);
  assert.ok(!Object.hasOwn(data.content,"settings"));
  const next=candidate(data,edit,at,build);
  assert.deepEqual(next.content.sermons,data.content.sermons);
  assert.deepEqual(next.content.events,data.content.events);
  assert.ok(!Object.hasOwn(next.content,"settings"));
  for(const bad of [{key:"wrong"},{row:{...edit.row,published:false}},{row:{...edit.row,sample:true}},
    {collection:"__proto__"},{media:{"private.jpg":"YQ=="}},{row:{...edit.row,private:"secret"}}])
    assert.throws(()=>candidate(data,{...edit,...bad},at,build));
  const poster=event(data);
  candidate(data,poster,at,build);
  assert.throws(()=>candidate(data,{...poster,media:{}},at,build));
  assert.throws(()=>candidate(data,{...poster,media:{[poster.row.image.slice(8)]:"YQ=="}},at,build));
  assert.equal(expire(data,edit.baseReleaseId,at,build),null);
  assert.equal(candidate(data,{...poster,row:null,media:{},key:data.content.events.items[0].slug},at,build).content.events.items.length,0);
});

test("history and scheduler surfaces cannot invoke Portal actions and never trust browser traffic",async()=>{
  const f=await fixture();
  for(const mode of ["history","expire","portal"]){
    const app=f.app(mode,f.options);
    for(const op of ["preview","render","publish","expire"]){
      if(mode==="expire"&&op==="expire"||mode==="portal"&&op!=="expire")continue;
      await call(app,op,{},404);
    }
    await call(app,"active",undefined,403,{origin:"https://example.test"});
    await call(app,"media/secret.jpg?revision="+seed.sourceSha,undefined,404);
  }
  await call(f.portal,"publish",{},413,{"content-length":String(26<<20)});
  await call(f.portal,"publish",{token:"secret"},400);
  await call(f.portal,"render",{},400);
  await call(f.portal,"preview",{...lesson(f.data),settings:{}},400);
  await call(f.app("expire",f.options),"expire",{at:0},400);
  assert.equal(f.commits.length,1);
  assert.ok((await f.store.active()).fields.directVersion);
});

test("exact approvals, competing activation, lost response, superseded retry, code rebuild and expiry form one immutable chain",async()=>{
  const f=await fixture();
  const root=await call(f.portal,"active");
  const change=lesson(f.data,root.releaseId);
  const preview=await call(f.portal,"preview",change);
  assert.equal(f.commits.length,1);
  const request={...change,approvalId,previewDigest:preview.previewDigest};
  await call(f.portal,"publish",{...request,previewDigest:"0".repeat(64)},409);
  f.flags.conflict=true;
  await call(f.portal,"publish",request,409);
  assert.equal(f.commits.length,1);
  f.flags.lost=true;
  const first=await call(f.portal,"publish",request);
  assert.equal(first.previousSha,root.sourceSha);
  assert.equal(first.sourceSha,preview.sourceSha);
  assert.deepEqual(f.commits[1],["websiteReleases/"+first.releaseId,"website/publisherLease","websiteRevisions/"+first.sourceSha,"websiteApprovals/"+approvalId,"website/active"]);
  await call(f.portal,"publish",{...request,media:{}},409);
  await call(f.portal,"publish",{...request,approvalId:uuid2},409);
  const second=await call(f.app("expire",{...f.options,clock:()=>at+7*86400000}),"expire",{});
  assert.equal(second.expiredAt,at+7*86400000);
  assert.equal(second.previousSha,first.sourceSha);
  assert.equal(second.approvalId,null);
  const history=f.app("history");
  assert.equal((await call(history,"revision/"+first.sourceSha)).approvalId,approvalId);
  assert.equal((await call(history,"revision/"+root.sourceSha)).previousSha,null);
  assert.deepEqual(await call(f.portal,"publish",request),first);
  assert.equal(f.commits.length,3);
  const active=await call(history,"active");
  assert.equal(active.content.events.items.length,0);
  assert.equal(active.content.lessons.items.at(-1).title.en,"Offline lesson");
  const rebuild=await f.app("rebuild",{...f.options,build:"a".repeat(64)}).rebuild();
  assert.equal(rebuild.contentRevision,second.contentRevision);
  assert.equal(rebuild.sourceSha,second.sourceSha);
  assert.deepEqual((await call(history,"active")).content,active.content);
  await call(f.portal,"preview",change,409);
  await call(history,"media/building.jpg?revision="+second.sourceSha,undefined,404);
  const cover=Object.keys(f.data.media).find(name=>name.startsWith("bulletin-"));
  const url="media/"+cover+"?revision="+second.sourceSha;
  const media=(await call(history,url)).content;
  assert.deepEqual(Buffer.from(media,"base64"),f.data.media[cover]);
  f.objects.set("publisher-media/"+digest(f.data.media[cover]),Buffer.from("bad"));
  await call(history,url,undefined,503);
  await assert.rejects(f.app("rebuild",f.options).rebuild());
  assert.equal(f.commits.length,4);
});

test("private markup has no active features and preserves only local media paths",()=>{
  const html=inert('<html><head><base href="https://bad.test"></head><body><form></form><iframe src="https://bad.test"></iframe><script>evil()</script><img onerror="evil()" src="https://bad.test"><a href="javascript:evil()">copy</a><img src="/images/a.jpg" srcset="https://bad.test"><svg onload="evil()"></svg></body></html>',"body{color:red}",body().content,"/");
  assert.doesNotMatch(html,/evil|href|bad.test|iframe|script|form|svg|srcset/);
  assert.match(html,/images\/a.jpg/);
});

test("bundles are limited to resolved review paths, available pages and 2 MiB of UTF-8 JSON",()=>{
  const locales=paths=>["","/en","/zh-hant"].flatMap(prefix=>paths.map(p=>prefix+p));
  const paths=(collection,row={})=>reviewPaths({collection,row,key:"approved"});
  assert.deepEqual(paths("events"),locales(["/events/approved/"]));
  assert.deepEqual(paths("events",null),["/","/en/","/zh-hant/"]);
  assert.deepEqual(paths("lessons"),locales(["/sunday-school/approved/"]));
  assert.deepEqual(paths("sermons"),locales(["/sermons/approved/","/sermons/approved/bulletin/"]));
  assert.deepEqual(paths("sermons",null),locales(["/sermons/"]));
  const partial=previewPages(paths("sermons"),p=>p.endsWith("/bulletin/")?undefined:"page");
  assert.deepEqual(Object.keys(partial),locales(["/sermons/approved/"]));
  assert.equal(previewPages(paths("lessons"),()=>undefined),undefined);
  assert.equal(previewPages(paths("events"),()=>"堂".repeat(240000)),undefined);
  const full="x".repeat(2*1024*1024-Buffer.byteLength(JSON.stringify({"/":""})));
  assert.equal(previewPages(["/"],()=>full)["/"],full);
  assert.equal(previewPages(["/"],()=>full+"x"),undefined);
});

test("only the matching lesson template can provide trusted video and slide comments",()=>{
  const {content}=body();
  const row=content.lessons.items.at(-1);
  const path="/sunday-school/"+row.id+"/";
  const raw='<!--pcbc-preview-video--><html><head><title>&lt;!--pcbc-preview-video--&gt;'+
    '&lt;/title&gt;&lt;script&gt;bad&lt;/script&gt;</title></head><body><main class="school" id="main">'+
    '<div class="lesson-detail"><div class="lesson-media"><section id="recording">'+
    '<div class="sermon-video" data-sermon-video data-video-id="not-the-row">'+
    '<button hidden data-video-load>play</button></div></section>'+
    '<section id="slides"><iframe src="https://bad.test"></iframe><!--pcbc-preview-slides--></section></div></div>'+
    '<p title="&lt;!--pcbc-preview-slides--&gt;">&lt;!--pcbc-preview-video--&gt;</p>'+
    '<!--pcbc-preview-video--></main></body></html><!--pcbc-preview-slides-->';
  for(const p of [path,"/","/events/other/","/sunday-school/missing/"]){
    const html=inert(raw,"",content,p);
    assert.doesNotMatch(html,/<!--pcbc-preview-|bad\.test|<iframe|<script/i);
    assert.match(html,/<title>&lt;!--pcbc-preview-video--&gt;&lt;\/title&gt;/);
  }
  const valid=raw.replace("not-the-row",row.youtube_id);
  assert.doesNotMatch(inert(valid,"",content,"/"),/<!--pcbc-preview-/);
  assert.equal(inert(valid,"",content,path).match(/<!--pcbc-preview-video-->/g)?.length,1);
});

test("a code-only rebuild changes the Portal active build even with identical release bytes",async()=>{
  const f=await fixture(),root=await call(f.portal,"active");
  assert.equal(root.build,build);
  const change=lesson(f.data,root.releaseId);
  const proof=await call(f.portal,"preview",change);
  assert.equal(proof.build,build);
  assert.equal(proof.pages,undefined); // renderer without bundle support
  const switched="c".repeat(64);
  await f.app("rebuild",{...f.options,build:switched}).rebuild();
  const after=await call(f.portal,"active");
  assert.equal(after.releaseId,root.releaseId);
  assert.equal(after.build,switched);
  assert.equal((await call(f.app("history"),"active")).build,undefined);
  await call(f.portal,"preview",change,409);
  await call(f.app("portal",{...f.options,build:switched}),"publish",{...change,previewDigest:proof.previewDigest,approvalId},409);
});

test("a closing event or Pacific week cannot orphan a staged release",async()=>{
  for(const boundary of ["2026-12-28T08:00:00Z","2027-01-03T08:00:00Z","2027-01-03T04:00:00Z"]){
    const f=await fixture();
    const root=await call(f.portal,"active");
    f.flags.wall=Date.parse(boundary)-300000;
    const portal=f.app("portal",{...f.options,clock:()=>f.flags.wall});
    const proposed=boundary.endsWith("04:00:00Z")?event(f.data,root.releaseId):lesson(f.data,root.releaseId);
    const preview=await call(portal,"preview",proposed);
    const uploads=f.flags.uploads.length;
    let stages=0;
    f.store.stage=async()=>{stages++;};
    const response=await call(portal,"publish",{...proposed,approvalId,previewDigest:preview.previewDigest},409);
    assert.equal(response.error,"writerBusy");
    assert.equal(stages,0);
    assert.equal(f.flags.uploads.length,uploads);
    assert.equal(f.commits.length,1);
  }
});

test("cache respects Pacific Sunday and Monday changes, and the exact event end",()=>{
  const data=body();
  for(const boundary of ["2026-12-27T08:00:00Z","2026-12-28T08:00:00Z",data.content.events.items[0].end]){
    const end=Date.parse(boundary);
    assert.equal(sameWindow(data,end-2,end-1),true);
    assert.equal(sameWindow(data,end-1,end),false);
  }
});

test("bulletin edits preserve other rows and cover identity, missing unpublished samples never enter history",async()=>{
  const f=await fixture();
  const active=await call(f.portal,"active");
  const row=structuredClone(active.content.sermons.items[0]);
  const original=structuredClone(row);
  row.title.en="Reviewed bulletin update";
  const edit={baseReleaseId:active.releaseId,collection:"sermons",key:row.date,row,media:{}};
  const preview=await call(f.portal,"preview",edit);
  const result=await call(f.portal,"publish",{...edit,approvalId,previewDigest:preview.previewDigest});
  const entry=await call(f.portal,"revision/"+result.sourceSha);
  assert.deepEqual(entry.content.sermons.items[0],row);
  assert.deepEqual(entry.content.sermons.items[0].bulletin,original.bulletin);
  assert.deepEqual(entry.content.sermons.items.slice(1),active.content.sermons.items.slice(1));
  assert.deepEqual(entry.content.lessons,active.content.lessons);
  const removal={...edit,baseReleaseId:result.releaseId,row:null};
  const proof=await call(f.portal,"preview",removal);
  await call(f.portal,"publish",{...removal,approvalId:uuid2,previewDigest:proof.previewDigest});
  assert.deepEqual((await call(f.portal,"active")).content.sermons.items,active.content.sermons.items.slice(1));
  assert.equal((await call(f.portal,"revision/"+result.sourceSha)).content.sermons.items[0].title.en,row.title.en);
});

test("handoff cannot silently seed from a different source or restore the image's old collection",async()=>{
  const f=fake(),data=body();
  init(f,data,simple(data).manifest);
  f.docs.get("website/active").fields.sourceSha={stringValue:"a".repeat(40)};
  const before=f.objects.size;
  await assert.rejects(f.app("rebuild").rebuild());
  assert.equal(f.commits.length,0);
  assert.equal(f.objects.size,before);
  const g=await fixture();
  const root=await call(g.portal,"active");
  g.docs.delete("websiteRevisions/"+root.sourceSha);
  await call(g.portal,"active",undefined,503);
  await assert.rejects(g.app("rebuild",g.options).rebuild());
  assert.equal(g.commits.length,1);
});

async function reviewed(f,edit,approval=approvalId) {
  const {previewDigest}=await call(f.portal,"preview",edit);
  return {...edit,approvalId:approval,previewDigest};
}
test("a timed-out poster upload retries under the same approval before staging",async()=>{
  const f=await fixture();
  const root=await call(f.portal,"active");
  const submission=await reviewed(f,event(f.data,root.releaseId));
  f.flags.mediaTimeout=true;
  const before=f.commits.length;
  const result=await call(f.portal,"publish",submission);
  assert.equal(result.approvalId,approvalId);
  assert.equal(f.commits.length,before+1);
  const posts=f.flags.uploads.filter(name=>name.startsWith("publisher-media/"));
  assert.equal(posts.length,2);
  assert.equal(posts[0],posts[1]);
});

test("rendering and staging share one nine-minute publication deadline",async()=>{
  const f=await fixture();
  const root=await call(f.portal,"active");
  const submission=await reviewed(f,lesson(f.data,root.releaseId));
  const portal=f.app("portal",{...f.options,retention:async(_s,_p,_d,m)=>{
    f.flags.wall+=535000;
    return m;
  }});
  f.store.stage=async(_manifest,_dir,lease)=>{
    assert.equal(lease.check(),5000);
    f.flags.wall+=5000;
  };
  const result=await call(portal,"publish",submission,409);
  assert.equal(result.error,"writerBusy");
  assert.equal(f.commits.length,1);
  assert(!f.docs.has("websiteApprovals/"+approvalId));
  assert.equal(f.docs.get("website/publisherLease").fields.owner.stringValue,"");
});

test("an active change during lease acquisition stops new media and release uploads",async()=>{
  const f=await fixture();
  const root=await call(f.portal,"active");
  const submission=await reviewed(f,event(f.data,root.releaseId));
  const uploads=f.flags.uploads.length;
  let staged=false;
  f.store.stage=async()=>{staged=true;};
  f.flags.onCommit=async writes=>{
    if(!writes[0].update.name.endsWith("/website/publisherLease"))return;
    f.flags.onCommit=null;
    f.set("website/active",f.docs.get("website/active").fields);
  };
  assert.equal((await call(f.portal,"publish",submission,409)).error,"stale");
  assert.equal(f.flags.uploads.length,uploads);
  assert.equal(staged,false);
  assert.equal(f.docs.get("website/publisherLease").fields.owner.stringValue,"");
  assert.equal(f.commits.length,1);
});

test("distinct racing writers, cleanup and a rebuild cannot stage during the winner's lease",async()=>{
  const f=await fixture();
  const root=await call(f.portal,"active");
  const first=await reviewed(f,lesson(f.data,root.releaseId));
  const second=await reviewed(f,event(f.data,root.releaseId),uuid2);
  const start=Promise.withResolvers(),resume=Promise.withResolvers();
  const uploads=f.flags.uploads.length;
  let stages=0;
  f.store.stage=async()=>{
    stages++;
    start.resolve();
    await resume.promise;
  };
  const winner=call(f.portal,"publish",first);
  await start.promise;
  try {
    assert.equal((await call(f.portal,"publish",second,409)).error,"writerBusy");
    await assert.rejects(f.store.exclusive("cleanup",async()=>assert.fail()),LeaseConflict);
    await assert.rejects(f.app("rebuild",{...f.options,build:"a".repeat(64)}).rebuild(),/writerBusy/);
    await call(f.app("expire",{...f.options,clock:()=>at+7*86400000}),"expire",{},409);
    assert.equal(f.flags.uploads.length,uploads);
    assert.equal(stages,1);
  }finally{resume.resolve();}
  const approved=await winner;
  assert.equal((await call(f.portal,"active")).releaseId,approved.releaseId);
  assert(!f.docs.has("websiteApprovals/"+uuid2));
  assert.equal(f.commits.length,2);
});

test("an abandoned lease expires, a superseded activation and its unlock cannot defeat the newer fence",async()=>{
  const f=await fixture();
  const before=await call(f.portal,"active");
  const submission=await reviewed(f,lesson(f.data,before.releaseId));
  const lock="website/publisherLease";
  const stranger={owner:{stringValue:uuid2},candidate:{stringValue:"f".repeat(64)}};
  f.flags.onCommit=async writes=>{
    if(!writes.some(w=>w.update.name.endsWith("/website/active")))return;
    f.flags.onCommit=null;
    f.set(lock,stranger);
  };
  await call(f.portal,"publish",submission,503);
  assert.equal((await call(f.portal,"active")).releaseId,before.releaseId);
  assert(!f.docs.has("websiteApprovals/"+approvalId));
  assert.deepEqual(f.docs.get(lock).fields,stranger);
  f.flags.wall+=leaseMs-1;
  await call(f.portal,"publish",submission,409);
  f.flags.wall+=1000;
  const result=await call(f.portal,"publish",submission);
  assert.equal(result.previousSha,before.sourceSha);
  assert.equal(f.commits.length,2);
  assert.equal(f.docs.get(lock).fields.owner.stringValue,"");
});

test("a lease stops issuing writes before expiry and cannot unlock a replacement",async()=>{
  const f=fake();
  await f.store.exclusive("a".repeat(64),async original=>{
    f.flags.wall+=leaseMs-30_000;
    assert.throws(()=>original.check(),LeaseConflict);
    await assert.rejects(f.store.exclusive("cleanup",()=>assert.fail()),LeaseConflict);
    f.flags.wall+=31_000;
    await f.store.exclusive("cleanup",async replacement=>{
      await assert.rejects(original.verify(),LeaseConflict);
      await replacement.verify();
    });
  });
  assert.equal(f.docs.get("website/publisherLease").fields.owner.stringValue,"");
});

for(const changedBuild of [false,true])test("same approval wins after first receipt read, before "+(changedBuild?"buildChanged":"stale")+" check",async()=>{
  const f=await fixture();
  const root=await call(f.portal,"active");
  const proposal=await reviewed(f,lesson(f.data,root.releaseId));
  const original=f.store.active;
  let outcome;
  f.store.active=async()=>{
    f.store.active=original;
    outcome=await call(f.portal,"publish",proposal);
    if(changedBuild)await f.app("rebuild",{...f.options,build:"a".repeat(64)}).rebuild();
    return original();
  };
  const response=await call(f.portal,"publish",proposal);
  assert.deepEqual(response,outcome);
  assert.equal(f.commits.filter(list=>list.includes("websiteApprovals/"+approvalId)).length,1);
  assert.equal(f.commits.length,changedBuild?3:2);
});

test("exact 5 MiB event media fits padded base64, a single extra decoded byte fails",()=>{
  const data=body();
  const edit=event(data);
  const image=Buffer.from(Object.values(edit.media)[0],"base64");
  function sized(size){
    const bytes=Buffer.alloc(size);
    image.copy(bytes);
    const name="event-test-event-"+digest(bytes).slice(0,16)+".jpg";
    return {...edit,row:{...edit.row,image:"/images/"+name},media:{[name]:bytes.toString("base64")}};
  }
  const allowed=sized(5*1024*1024);
  assert.equal(Object.values(allowed.media)[0].length,6_990_508);
  candidate(data,allowed,at,build);
  assert.throws(()=>candidate(data,sized(5*1024*1024+1),at,build));
});

test("an unrecognized legacy settings change blocks a static rebuild before rendering",async()=>{
  const current=importPublic(seed.sourceSha,at,readFileSync);
  current.content.settings.site.address="Unexpected address";
  const data=snapshot(current.content,name=>current.media[name]);
  const f=fake();
  init(f,data,simple(data).manifest);
  await assert.rejects(f.app("rebuild",{renderer:()=>assert.fail("must not render")}).rebuild(),/legacy website settings/);
  assert.equal(f.commits.length,0);
});

const legacySettings = JSON.parse(readFileSync("google/legacy-settings.json"));
const settingsRef = digest(canonical(legacySettings));

function legacySnapshot() {
  const data=body();
  // Old static files can be replaced in Git. Use their immutable proof and
  // give the fake publisher access to the Portal uploads alone.
  const proof=snapshot({...data.content,version:1,settingsRef},name=>data.media[name]);
  return {...proof,content:{...data.content,version:1,settings:legacySettings}};
}
function initLegacy(f,data,manifest) {
  const media=Object.fromEntries(Object.entries(data.entries)
    .filter(([key])=>key.startsWith("media/")).map(([key,hash])=>[key.slice(6),hash]));
  init(f,data,manifest,media);
}

test("v1 to v2 rebuilds preserve the approved chain until a real Portal edit",async ()=>{
  const data=legacySnapshot();
  const f=fake(),before=simple(data).manifest;
  initLegacy(f,data,before);
  const oldKey="websiteReleases/"+before.releaseId, revKey="websiteRevisions/"+seed.sourceSha;
  const original=structuredClone([f.docs.get(oldKey),f.docs.get(revKey)]);
  f.store.stage=async()=>{};
  function options(tag){
    return {build:tag.repeat(64),retention:async(_s,_p,_d,m)=>m,renderer(value){
      const {releaseId,...body}=simple(value).manifest;
      body.rendererDigest=digest(tag);
      return {manifest:{...body,releaseId:digest(canonical(body))}};
    }};
  }
  const history=f.app("history");
  const first=await f.app("rebuild",options("a")).rebuild();
  assert.equal(first.contentRevision,data.contentRevision);
  assert.equal(first.sourceSha,seed.sourceSha);
  assert.equal(f.docs.get("website/active").fields.rollbackId.stringValue,before.releaseId);
  const read=key=>f.docs.get("websiteReleases/"+key).fields.contentJson;
  assert.deepEqual(JSON.parse(read(first.releaseId).stringValue),editorial(data.content));
  const second=await f.app("rebuild",options("b")).rebuild();
  assert.equal(second.sourceSha,first.sourceSha);
  assert.equal(second.contentRevision,first.contentRevision);
  assert.notEqual(second.releaseId,first.releaseId);
  assert.equal(f.docs.get("website/active").fields.rollbackId.stringValue,first.releaseId);
  assert.deepEqual([f.docs.get(oldKey),f.docs.get(revKey)],original);
  assert.deepEqual((await call(history,"active")).content,editorial(data.content));
  const compact=read(second.releaseId),saved=compact.stringValue;
  const forged=JSON.parse(saved);
  forged.lessons.items.pop();
  compact.stringValue=canonical(forged);
  await call(history,"active",undefined,503);
  compact.stringValue=saved;
  const proposal=lesson(data,second.releaseId);
  const portal=f.app("portal",options("b"));
  const unchanged={...proposal,row:data.content.lessons.items.at(-1)};
  await call(portal,"preview",unchanged,409);
  // Compact the archived snapshot while the active release is already v2.
  const archive=read(before.releaseId);
  const {settings,...rest}=data.content;
  archive.stringValue=canonical({...rest,settingsRef});
  original[0].fields.contentJson.stringValue=archive.stringValue;
  assert.deepEqual((await call(history,"revision/"+seed.sourceSha)).content,data.content);
  const request=await reviewed({portal},proposal);
  const approved=await call(portal,"publish",request);
  assert.equal(approved.previousSha,seed.sourceSha);
  assert.deepEqual(await call(portal,"publish",request),approved);
  const next=JSON.parse(read(approved.releaseId).stringValue);
  assert.equal(next.version,2);
  assert.equal(next.settings,undefined);
  assert.deepEqual(next.sermons,data.content.sermons);
  assert.deepEqual(next.events,data.content.events);
  const record=JSON.parse(f.docs.get("websiteRevisions/"+approved.sourceSha).fields.record.stringValue);
  assert.equal(record.contentVersion,2);
  assert.deepEqual(Object.keys(record.media).sort(),Object.keys(body().media).sort());
  assert.deepEqual((await call(history,"revision/"+seed.sourceSha)).content,data.content);
  assert.deepEqual((await call(history,"revision/"+approved.sourceSha)).content,next);
  assert.deepEqual([f.docs.get(oldKey),f.docs.get(revKey)],original);
  const [name,bytes]=Object.entries(data.media)[0];
  const oldImage=await call(history,"media/"+name+"?revision="+seed.sourceSha);
  assert.deepEqual(Buffer.from(oldImage.content,"base64"),bytes);
  const third=await f.app("rebuild",options("c")).rebuild();
  assert.equal(third.sourceSha,approved.sourceSha);
  assert.equal(third.contentRevision,approved.contentRevision);
  assert.deepEqual(await call(portal,"publish",request),approved);
  const altered=legacySnapshot();
  altered.entries["media/building.jpg"]=digest("drift");
  altered.contentRevision=digest(canonical(altered.entries));
  const changed=fake();
  initLegacy(changed,altered,simple(altered).manifest);
  await assert.rejects(changed.app("rebuild",options("d")).rebuild(),/legacy artwork/);
  assert.equal(changed.commits.length,0);
});

test("compact v1 verifies the original hash and rejects malformed references and modified rows",async()=>{
  const data=legacySnapshot(),f=fake(),before=simple(data).manifest;
  initLegacy(f,data,before);
  const field=f.docs.get("websiteReleases/"+before.releaseId).fields.contentJson;
  const history=f.app("history"),url="revision/"+seed.sourceSha;
  const original=await call(history,url);
  const {settings,...rest}=data.content;
  const compact={...rest,settingsRef};
  field.stringValue=canonical(compact);
  assert.deepEqual(await call(history,url),original);
  assert.equal((await call(history,"active")).contentRevision,data.contentRevision);
  assert.equal(digest(canonical(original.content.settings)),settingsRef);
  const changed=structuredClone(compact);
  changed.lessons.items.pop();
  for(const invalid of [rest,{...rest,version:2},{...compact,settings},{...compact,version:2},{...compact,extra:true},
      {...compact,settingsRef:"0".repeat(64)},{...compact,settingsRef:null},{...compact,settingsRef:[settingsRef]},changed]){
    field.stringValue=canonical(invalid);
    await call(history,url,undefined,503);
    await call(history,"active",undefined,503);
    await assert.rejects(f.app("rebuild").rebuild());
  }
  assert.equal(f.commits.length,0);
  field.stringValue=canonical(compact);
  const active=await f.app("rebuild",{retention:async(_s,_p,_d,m)=>m}).rebuild();
  assert.equal(active.contentRevision,data.contentRevision);
  const prefix="releases/"+active.releaseId+"/files/";
  const {parseHTML}=await import("linkedom");
  const {document}=parseHTML(f.objects.get(prefix+"en/index.html").toString());
  const {readYaml}=await import("../lib/content.js");
  const git=readYaml("src/_data/homepage.yml");
  assert.deepEqual([...document.querySelectorAll("#church-life .row p")].map(p=>p.textContent),
    git.life.rows.map(row=>row.text.en));
  assert.deepEqual(await call(history,url),original);
  assert.equal(field.stringValue,canonical(compact));
  await call(f.app("expire",{clock:()=>at+7*86400000}),"expire",{});
  const expired=await call(history,"active");
  assert.equal(expired.previousSha,seed.sourceSha);
  assert.equal(expired.content.version,2);
  assert.equal(expired.content.events.items.length,0);
  assert.deepEqual(await call(history,url),original);
});

test("nothing due on expiry checks the index without downloading any original media",async()=>{
  const f=await fixture();
  let reads=0;
  f.store.read=async()=>{reads++;throw Error("unused");};
  assert.equal((await call(f.app("expire",f.options),"expire",{})).unchanged,true);
  assert.equal(reads,0);
  const doc=f.docs.get("website/active");
  doc.fields.contentRevision.stringValue="a".repeat(64);
  await call(f.app("expire",f.options),"expire",{},503);
  assert.equal(reads,0);
});
