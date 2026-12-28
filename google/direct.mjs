import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonical,digest,id,sha } from "./release.mjs";
import { eventRetention } from "../lib/events.js";
import { editorial } from "./workspace.mjs";
import { packaged } from "./packaged.mjs";
import { productionConfig } from "./canonical.mjs";
import { LeaseConflict } from "./writer-lease.mjs";
import { googleStore } from "./release-store.mjs";
import { serve } from "./server.mjs";
import { candidate,expire,historical,hydrate,image,keys,mediaIndex,readPublished,Rejection,requireInput,uuid } from "./direct-content.mjs";
import { render,retain,reviewPaths } from "./direct-render.mjs";
import { previewProof,savePreview,reusePreview,discardPreview,sweepPreviews,sameWindow } from "./preview-cache.mjs";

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

function cleanup(env){
  if(!env.RELEASE_CLEANUP)return;
  const report=execFileSync("/usr/bin/python3",["-I","-B","/app/google/direct_retention.py"],{
    env:{RELEASE_CLEANUP:env.RELEASE_CLEANUP,RELEASE_PINS:env.RELEASE_PINS},
    timeout:180000,stdio:"pipe",encoding:"utf8"});
  console.log(JSON.stringify({retention:JSON.parse(report)}));
}
export function publisher({env=process.env,store=googleStore(),clock=Date.now,build=packaged,
    renderer=render,retention=retain}={}){
  productionConfig(env);
  assert.match(build||"",id);
  const mode=env.PUBLISHER_MODE;
  assert(["portal","history","expire","rebuild"].includes(mode));
  const key=env.RECAPTCHA_SITE_KEY;
  async function execute(action,request){
    try{
      const result=await reconcile(action,request);
      if(action==="publish")await discardPreview(store,request);
      return result;
    }finally{
      if(action==="expire")await sweepPreviews(store,clock());
    }
  }
  async function reconcile(action,request){
    try{return await attempt(action,request);}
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
  async function attempt(action,request){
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
    const view=await readPublished(store,pointer);
    const {releaseId:baseReleaseId,sourceSha:current}=view.summary;
    if(!rebuild){
      requireInput(pointer.fields.websiteBuild?.stringValue===build,409,"buildChanged");
      if(!expireOnly)requireInput(request.baseReleaseId===baseReleaseId,409,"stale");
    }
    // The release and editorial index are verified above. An expiry with
    // nothing due needs no original uploads. Preview sweeping and normal
    // release retention still run in the outer handlers.
    if(expireOnly && !eventRetention(view.content.events.items,clock()).expired.length)
      return {...view.summary,unchanged:true};
    const original=await hydrate(store,view);
    const now=clock();
    const data=rebuild?original:expireOnly?expire(original,baseReleaseId,now,build):candidate(original,request,now,build);
    if(!data)return {...view.summary,unchanged:true};
    const paths=preview ? reviewPaths(request) : undefined;
    if(action==="render")requireInput(paths.includes(request.path),404,"path");
    const dir=await mkdtemp(join(tmpdir(),"pcbc-direct-"));
    try{
      const context={store,request,pointer,build,data,dir,key,now};
      const cached=publish ? await reusePreview(context) : undefined;
      if(publish)console.log(JSON.stringify({previewCache:{hits:cached?1:0,misses:cached?0:1}}));
      const {manifest,html,pages}=cached??await renderer(data,dir,now,key,request.path,
        action==="preview"?paths:undefined,Date.parse(pointer.updateTime));
      const sourceSha=data.content.sourceSha;
      assert.equal(manifest.sourceSha,sourceSha);
      assert.equal(manifest.contentRevision,data.contentRevision);
      if(rebuild){
        assert.equal(sourceSha,current);
        assert.equal(manifest.contentRevision,view.summary.contentRevision);
      }
      const previewDigest=previewProof(baseReleaseId,build,manifest);
      if(request.previewDigest!==undefined)requireInput(request.previewDigest===previewDigest,409,"previewChanged");
      if(action==="preview"){
        await savePreview(context,manifest);
        return {baseReleaseId,previewDigest,sourceSha,build,pages};
      }
      if(action==="render")return {baseReleaseId,previewDigest,sourceSha,html};
      const next=await retention(store,baseReleaseId,dir,manifest,key);
      assert.equal(next.sourceSha,sourceSha);
      assert.equal(next.contentRevision,data.contentRevision);
      const media=mediaIndex(data);
      const create=[];
      const result={sourceSha,releaseId:next.releaseId,contentRevision:data.contentRevision,
        previousSha:rebuild?view.summary.previousSha:current,
        approvalId:rebuild?view.summary.approvalId:approvalId??null,expiredAt:rebuild?view.summary.expiredAt:expireOnly?now:null};
      if(rebuild&&next.releaseId===baseReleaseId&&pointer.fields.websiteBuild?.stringValue===build)
        return {...result,unchanged:true};
      return await store.exclusive(next.releaseId,async lease=>{
        // A complete staged release without its activation history blocks
        // retention. Ensure the whole remaining write interval fits before
        // creating any media or staging record, never reject time after upload.
        if(publish){
          requireInput(sameWindow(data,now,clock()),409,"previewChanged");
          requireInput(sameWindow(data,now,lease.writeUntil),409,"writerBusy");
        }
        // Render concurrently, but serialize *all* uploads with activation
        // and retirement. Reject a loser before its first object creation.
        const latest=await store.active();
        requireInput(latest?.updateTime===pointer.updateTime &&
          canonical(latest.fields)===canonical(pointer.fields),409,"stale");
        if(!rebuild){
          for(const [name,hash] of Object.entries(media)){
            if(view.media[name]!==hash){
              lease.check();
              await store.create("publisher-media/"+hash,data.media[name]);
            }
          }
          create.push(["websiteRevisions/"+sourceSha,{...result,media,contentVersion:2}]);
        }
        if(publish)create.push(["websiteApprovals/"+approvalId,{requestHash,result}]);
        await store.stage(next,join(dir,"output"),lease);
        try{
          await store.activate(pointer,next,canonical(editorial(data.content)),{build,create,lease});
        }catch(error){
          requireInput((await store.active())?.updateTime===pointer.updateTime,409,"stale");
          throw error;
        }
        return result;
      });
    }finally{await rm(dir,{recursive:true,force:true});}
  }

  async function retire(){
    if(env.RELEASE_CLEANUP)await store.exclusive("cleanup",async lease=>{
      await lease.verify();
      cleanup(env);
    });
  }
  async function dispatch(request){
    const url=new URL(request.url);
    const path=url.pathname;
    requireInput(!request.headers.has("origin")&&!request.headers.has("cookie"),403,"forbidden");
    if(request.method==="GET" && ["history","portal"].includes(mode)){
      if(path==="/v1/active"&&!url.search){
        const pointer=await store.active();
        const {summary,content}=await readPublished(store,pointer);
        if(mode==="portal"){
          const activeBuild=pointer.fields.websiteBuild?.stringValue;
          assert.match(activeBuild,id);
          return {...summary,content:editorial(content),build:activeBuild};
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
      const route=path.match(/^\/v1\/(preview|render|publish|expire)$/)?.[1];
      if(route&&(route==="expire"?mode==="expire":mode==="portal")){
        const value=await body(request);
        requireInput(value&&typeof value==="object"&&!Array.isArray(value));
        const result=await execute(route,value);
        if(mode==="expire")await retire();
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
