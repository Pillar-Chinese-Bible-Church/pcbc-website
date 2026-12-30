import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { canonical,digest,id,sha } from "./release.mjs";
import { editorial } from "./workspace.mjs";
import { packContent } from "./content-pages.mjs";
import { packaged } from "./packaged.mjs";
import { productionConfig } from "./review-headers.mjs";
import { LeaseConflict,writeBudgetMs } from "./writer-lease.mjs";
import { googleStore } from "./release-store.mjs";
import { serve } from "./server.mjs";
import { capacitySignal,historical,image,keys,readPublished,Rejection,requireInput,uuid } from "./direct-read.mjs";

const input=["baseReleaseId","collection","key","row","media"];
const bodyLimit=24*1024*1024;
async function body(request) {
  requireInput(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type")||""));
  requireInput(Number(request.headers.get("content-length")||0)<=bodyLimit,413,"limit");
  const chunks=[];
  let size=0;
  for await(const chunk of request.body??[]){
    size+=chunk.length;
    requireInput(size<=bodyLimit,413,"limit");
    chunks.push(chunk);
  }
  try{return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));}
  catch{throw new Rejection(400,"json");}
}
const headers={"Cache-Control":"private, no-store","X-Robots-Tag":"noindex, nofollow","X-Content-Type-Options":"nosniff"};
const reply=(data,status=200)=>Response.json(data,{status,headers});
async function receipt(store,approvalId,requestHash){
  const doc=await store.doc("websiteApprovals/"+approvalId);
  if(!doc)return null;
  const record=JSON.parse(doc.fields.record.stringValue);
  requireInput(record.requestHash===requestHash,409,"approvalConflict");
  assert.equal(record.result.approvalId,approvalId);
  return record.result;
}

export function cleanupEnvironment(env,lease){
  assert(["expire","rebuild"].includes(env.PUBLISHER_MODE));
  assert.equal(lease.candidate,"cleanup");
  const stamp=lease.release.currentDocument.updateTime;
  assert(Number.isFinite(Date.parse(stamp)));
  return {RELEASE_CLEANUP:env.RELEASE_CLEANUP,RELEASE_PINS:env.RELEASE_PINS,
    RELEASE_CLEANUP_LEASE:stamp,...(env.RELEASE_ASSET_CLEANUP==="active"?{RELEASE_ASSET_CLEANUP:"active"}:{})};
}
function cleanup(env,lease){
  if(!env.RELEASE_CLEANUP)return;
  const report=execFileSync("/usr/bin/python3",["-I","-B","/app/google/direct_retention.py"],{
    env:cleanupEnvironment(env,lease),
    timeout:180000,stdio:"pipe",encoding:"utf8"});
  console.log(JSON.stringify({retention:JSON.parse(report)}));
}
export function publisher({env=process.env,store=googleStore(),clock=Date.now,build=packaged,
    renderer,retention,publication}={}){
  productionConfig(env);
  assert.match(build||"",id);
  const mode=env.PUBLISHER_MODE;
  assert(["portal","history","expire","rebuild"].includes(mode));
  const key=env.RECAPTCHA_SITE_KEY;
  const activeView=publication?.activeView??readPublished;
  function legacyAllowed(pointer){
    return pointer?.fields?.directVersion?.integerValue==="1" &&
      !pointer.fields.publicationFrozen && !pointer.fields.dataPublisher;
  }
  async function execute(action,request,deadline=clock()+writeBudgetMs){
    const {discardPreview,sweepPreviews}=await import("./preview-cache.mjs");
    try{
      const result=await reconcile(action,request,deadline,discardPreview);
      if(action==="publish")await discardPreview(store,request);
      return result;
    }finally{
      if(action==="expire" && (publication || legacyAllowed(await store.active())))
        await sweepPreviews(store,clock());
    }
  }
  async function reconcile(action,request,deadline,discardPreview){
    try{return await attempt(action,request,deadline);}
    catch(error){
      // A winning request can commit between our first receipt lookup and
      // any later pointer, build, lease or upload check. Recover its exact
      // durable response before reporting even an early stale conflict.
      if(action==="publish" && typeof request.approvalId==="string" && uuid.test(request.approvalId)){
        const done=await receipt(store,request.approvalId,digest(canonical(request)));
        if(done)return done;
        if(error instanceof Rejection && (["stale","buildChanged","previewChanged"].includes(error.message) ||
          (error.message==="record" && request.collection==="events" && typeof request.row?.end==="string" &&
            Date.parse(request.row.end)<=clock())))
          await discardPreview(store,request);
      }
      if(error instanceof LeaseConflict)throw new Rejection(409,"writerBusy");
      throw error;
    }
  }
  async function attempt(action,request,deadline){
    const publish=action==="publish",expireOnly=action==="expire",rebuild=action==="rebuild";
    const preview=action==="preview"||action==="render";
    const {approvalId}=request;
    const requestHash=digest(canonical(request));
    if(publish){
      keys(request,[...input,"approvalId","previewDigest"]);
      requireInput(typeof approvalId==="string"&&uuid.test(approvalId)&&typeof request.previewDigest==="string"&&id.test(request.previewDigest));
      const old=await receipt(store,approvalId,requestHash);
      if(old)return old;
    }else if(preview){
      keys(request,action==="render"?[...input,"path","previewDigest"]:input);
      if(action==="render")requireInput(typeof request.path==="string");
    }else keys(request,[]);
    const pointer=await store.active();
    if(!publication)requireInput(legacyAllowed(pointer),409,"buildChanged");
    const view=await activeView(store,pointer);
    const {releaseId:baseReleaseId}=view.summary;
    if(!rebuild){
      requireInput(!pointer.fields.publicationFrozen,409,"buildChanged");
      requireInput(pointer.fields.websiteBuild?.stringValue===build,409,"buildChanged");
      if(!expireOnly)requireInput(request.baseReleaseId===baseReleaseId,409,"stale");
    }
    // The release and editorial index are verified above. An expiry with
    // nothing due needs no original uploads. Preview sweeping and normal
    // release retention still run in the outer handlers.
    if(expireOnly){
      if (view.storageFormat === 3) {
        const { checkCurrent } = await import("./collection-plan.mjs");
        try {
          await checkCurrent(store, view.content, true);
          requireInput(canonical(await store.active()) === canonical(pointer), 409, "stale");
        } catch (error) {
          console.error(JSON.stringify({ pcbcPublishing: "collectionCheckFailed" }));
          throw error;
        }
      }
      const {eventRetention}=await import("../lib/events.js");
      if(!eventRetention(view.content.events.items,clock()).expired.length){
        const contentBytes = Buffer.byteLength(canonical(editorial(view.content)));
        const maxDocumentBytes = view.storageFormat === 3 ? packContent(view.content, view.media).maxDocumentBytes : undefined;
        console.log(JSON.stringify({ pcbcPublishing: capacitySignal(maxDocumentBytes ?? contentBytes) ?? "capacityOK", contentBytes, maxDocumentBytes }));
        return {...view.summary,unchanged:true};
      }
    }
    const processRequest=publication?.process??(await import("./direct-activation.mjs")).processCandidate;
    return processRequest({action,request,requestHash,pointer,view,store,clock,build,key,renderer,retention,deadline});
  }

  async function retire(deadline){
    if(env.RELEASE_CLEANUP)await store.exclusive("cleanup",async lease=>{
      await lease.verify();
      if(!publication)requireInput(legacyAllowed(await store.active()),409,"buildChanged");
      cleanup(env,lease);
      if (mode === "expire" && publication && env.RELEASE_CLEANUP === "active") {
        const { cleanHistory } = await import("./history-cleanup.mjs");
        const result = await cleanHistory(store, lease, clock, env.RELEASE_PINS);
        console.log(JSON.stringify({ historyCleanup: result }));
      }
    },deadline);
  }
  async function dispatch(request){
    const deadline=clock()+writeBudgetMs;
    const url=new URL(request.url);
    const path=url.pathname;
    requireInput(!request.headers.has("origin")&&!request.headers.has("cookie"),403,"forbidden");
    if(request.method==="GET" && ["history","portal"].includes(mode)){
      if(path==="/v1/active"&&!url.search){
        const pointer=await store.active();
        const {summary,content}=await activeView(store,pointer);
        if(mode==="portal"){
          const activeBuild=pointer.fields.websiteBuild?.stringValue;
          assert.match(activeBuild,id);
          const enabled=publication && !pointer.fields.publicationFrozen &&
            (pointer.fields.dataPublisher?.booleanValue===true || pointer.fields.directVersion.integerValue==="2");
          const paused=pointer.fields.publicationFrozen || (publication ? !enabled : pointer.fields.dataPublisher);
          return {...summary,content:editorial(content),build:activeBuild,...(paused?{publishingPaused:true}:{}),
            ...(enabled?{previewVersion:2,previewEpoch:digest(pointer.updateTime)}:{})};
        }
        return {...summary,content:editorial(content)};
      }
      const revision=path.match(/^\/v1\/revision\/([a-f0-9]{40})$/);
      if(revision&&!url.search){
        const {summary,content}=await historical(store,revision[1]);
        return {...summary,content}; // Immutable historical API documents keep their original version.
      }
      const media=path.match(/^\/v1\/media\/([A-Za-z0-9_-]+\.(?:jpe?g|png|webp))$/);
      if(media&&/^\?revision=[0-9a-f]{40}$/.test(url.search)){
        const revision=url.searchParams.get("revision");
        assert.match(revision,sha);
        return {content:(await image(store,await historical(store,revision),media[1])).toString("base64")};
      }
    }
    if(request.method==="POST"&&!url.search){
      if (mode === "portal" && publication && path === "/v1/history-clearance") {
        const { acknowledgeHistory } = await import("./history-cleanup.mjs");
        return acknowledgeHistory(store, await body(request));
      }
      const route=path.match(/^\/v1\/(preview|render|publish|expire)$/)?.[1];
      if(route&&(route==="expire"?mode==="expire":mode==="portal")){
        const value=await body(request);
        requireInput(value&&typeof value==="object"&&!Array.isArray(value));
        const result=await execute(route,value,deadline);
        // Leave a minute inside the 900-second expiry request to drain.
        if(mode==="expire")await retire(deadline - writeBudgetMs + 840000);
        return result;
      }
    }
    throw new Rejection(404,"route");
  }
  return {
    async rebuild(){
      assert.equal(mode,"rebuild");
      const result=await execute("rebuild",{});
      await retire();
      return result;
    },
    async handle(request){
      try{return reply(await dispatch(request));}
      catch(error){return error instanceof Rejection?reply({error:error.message},error.status):reply({error:"unavailable"},503);}
    }
  };
}

if(import.meta.main){
  try{
    assert.match(process.env.MIRROR_BUILD||"",/^sha256:[a-f0-9]{64}$/);
    const app=publisher();
    if(process.env.PUBLISHER_MODE==="rebuild"){
      const result=await app.rebuild();
      console.log(JSON.stringify({releaseId:result.releaseId,sourceSha:result.sourceSha,contentRevision:result.contentRevision}));
    }else serve(app.handle);
  }catch{console.error("Private website operation failed");process.exitCode=1;}
}
