// Render outside the writer lease. Only a verified publish, expiry or rebuild
// can enter the serialized upload and activation sequence below.
import assert from "node:assert/strict";
import { mkdtemp,rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonical } from "./release.mjs";
import { editorial } from "./workspace.mjs";
import { candidate,expire,hydrate,mediaIndex,requireInput } from "./direct-content.mjs";
import { render,retain,reviewPaths } from "./direct-render.mjs";
import { previewProof,savePreview,reusePreview,sameWindow } from "./preview-cache.mjs";
import { stageCollections, usesCollections, usesRecords } from "./collection-writes.mjs";
import { verifyConversion, markCollectionManifest } from "./collection-plan.mjs";

export async function processCandidate({action,request,requestHash,pointer,view,store,clock,build,key,renderer=render,retention=retain,deadline,transition,conversion,recordConversion}){
  const publish=action==="publish",expireOnly=action==="expire",rebuild=action==="rebuild";
  if (conversion !== undefined) {
    assert(conversion && rebuild && transition === "enable" && !usesCollections(pointer) &&
      pointer.fields.publicationFrozen?.booleanValue === true, "Unexpected collection conversion");
  }
  if (recordConversion !== undefined) {
    assert(recordConversion && !conversion && rebuild && transition === "enable" && usesCollections(pointer) &&
      !usesRecords(pointer) && recordConversion.build === build && pointer.fields.publicationFrozen?.booleanValue === true,
      "Unexpected record conversion");
  }
  const preview=action==="preview"||action==="render";
  const {releaseId:baseReleaseId,sourceSha:current}=view.summary;
  const original=await hydrate(store,view);
  const now=clock();
  const data=rebuild?original:expireOnly?expire(original,baseReleaseId,now,build):candidate(original,request,now,build);
  if(!data)return {...view.summary,unchanged:true};
  const paths=preview ? reviewPaths(request) : undefined;
  if(action==="render")requireInput(paths.includes(request.path),404,"path");
  const dir=await mkdtemp(join(tmpdir(),"pcbc-direct-"));
  try{
    const context={store,request,pointer,build,data,dir,key,now,transition,conversion,recordConversion};
    const cached=publish ? await reusePreview(context) : undefined;
    if(publish)console.log(JSON.stringify({previewCache:{hits:cached?1:0,misses:cached?0:1}}));
    const {manifest,html,pages}=cached??await renderer(data,dir,now,key,request.path,
      action==="preview"?paths:undefined,Date.parse(pointer.fields.calendarAt?.stringValue??pointer.updateTime));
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
    return await activate(context,{action,requestHash,view,clock,manifest,retention,deadline});
  }finally{await rm(dir,{recursive:true,force:true});}
}

async function activate({store,request,pointer,build,data,dir,key,now,transition,conversion,recordConversion},{action,requestHash,view,clock,manifest,retention,deadline}){
  const publish=action==="publish",expireOnly=action==="expire",rebuild=action==="rebuild";
  assert(publish||expireOnly||rebuild);
  const {releaseId:baseReleaseId,sourceSha:current}=view.summary;
  const {sourceSha}=data.content;
  const {approvalId}=request;
  let next=await retention(store,baseReleaseId,dir,manifest,key,clock());
  if (usesCollections(pointer) || conversion)
    next = markCollectionManifest(dir, next, usesRecords(pointer) || Boolean(recordConversion));
  assert.equal(next.sourceSha,sourceSha);
  assert.equal(next.contentRevision,data.contentRevision);
  const media=rebuild ? view.media : mediaIndex(data);
  const create=[];
  const result={sourceSha,releaseId:next.releaseId,contentRevision:data.contentRevision,
    previousSha:rebuild?view.summary.previousSha:current,
    approvalId:rebuild?view.summary.approvalId:approvalId??null,expiredAt:rebuild?view.summary.expiredAt:expireOnly?now:null};
  if(rebuild&&!transition&&next.releaseId===baseReleaseId&&pointer.fields.websiteBuild?.stringValue===build)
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
    if (conversion) await verifyConversion(store, pointer, view, build, conversion, lease.check);
    const collections = await stageCollections({ store, pointer, view, content: data.content, media, lease, conversion, recordConversion });
    if(!rebuild){
      for(const [name,hash] of Object.entries(media)){
        if(view.media[name]!==hash){
          lease.check();
          await store.create("publisher-media/"+hash,data.media[name],lease);
        }
      }
      create.push(["websiteRevisions/"+sourceSha,{...result,media,contentVersion:2}]);
    }
    if(publish)create.push(["websiteApprovals/"+approvalId,{requestHash,result}]);
    await store.stage(next,join(dir,"output"),lease);
    try{
      const serialized = collections ? undefined : canonical(editorial(data.content));
      await store.activate(pointer,next,serialized,{build,create,lease,transition,collections,conversion,recordConversion});
    }catch(error){
      requireInput((await store.active())?.updateTime===pointer.updateTime,409,"stale");
      throw error;
    }
    return result;
  },deadline);
}
