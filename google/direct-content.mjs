// The only mutable editorial inputs come from a verified active Firestore
// snapshot and one approved row. Git provides only the static renderer inputs.
import assert from "node:assert/strict";
import { basename } from "node:path";
import { canonical, collections, digest, id } from "./release.mjs";
import { editorial, snapshot, collectionImages } from "./workspace.mjs";
import { filename, Rejection, requireInput, keys, indexRevision, contentLimit, mediaIndex } from "./direct-read.mjs";
import { packContent, ContentSizeError } from "./content-pages.mjs";
export * from "./direct-read.mjs";
import { assertSermon } from "../lib/sermons.js";
import { assertEvent } from "../lib/content.js";
import { assertLessons } from "../lib/sunday-school.js";
import { eventRetention } from "../lib/events.js";
import { bulletinFiles } from "../lib/bulletin-images.js";

// Only for a server-verified review. Reapply the normal single-row validation
// and derive exactly the same inventory from the approved original hashes.
// No retained image is available here as a buffer or taken from the caller.
export function indexedCandidate(view,body,now,build) {
  return candidate({content:view.content,contentRevision:view.summary.contentRevision,
    media:{},originalHashes:view.media,storageFormat:view.storageFormat},body,now,build);
}

function indexedSnapshot(content,media,originals) {
  const hashes={};
  for(const name of collectionImages(content)){
    const prior=originals[name];
    const hash=media[name]?digest(media[name]):prior;
    requireInput(hash && (!prior || hash===prior),400,"missingMedia");
    hashes[name]=hash;
  }
  return {content,media,hashes,contentRevision:indexRevision(content,hashes)};
}
export function candidate(data,body,now,build) {
  const {baseReleaseId,collection,key,row,media={}}=body;
  requireInput(typeof baseReleaseId==="string" && id.test(baseReleaseId) &&
    typeof collection==="string" && Object.hasOwn(collections,collection) &&
    typeof key==="string" && /^[a-z0-9_-]{1,80}$/.test(key));
  const content=structuredClone(editorial(data.content));
  const items=content[collection].items;
  const field=collections[collection],index=items.findIndex(x=>x[field]===key);
  const permitted=[];
  if(row===null) {
    requireInput(index>=0);
    items.splice(index,1);
  }else{
    requireInput(row?.[field]===key && row.published===true && !row.sample);
    try {
      if(collection==="events"){
        assertEvent(row);
        assert.ok(Date.parse(row.end)>now);
        if(row.image){
          const name=basename(row.image);
          if(row.image!==items[index]?.image){
            assert.ok(name.startsWith("event-"+key+"-")&&/^[a-f0-9]{16}\.(?:jpe?g|webp|png)$/.test(name.slice(key.length+7)));
          }
          permitted.push(name);
        }
      }else if(collection==="sermons"){
        assertSermon(row);
        for(const name of bulletinFiles([row]).keys())permitted.push(basename(name));
      }else assertLessons({version:1,items:[row]});
    }catch{throw new Rejection(400,"record");}
    if(index<0)items.push(row);
    else items[index]=row;
  }
  keys(media,permitted);
  const images={...data.media};
  for(const [name,value] of Object.entries(media)){
    requireInput(filename.test(name)&&typeof value==="string"&&value.length>0&&value.length<=7_000_000);
    const bytes=Buffer.from(value,"base64");
    const hash=digest(bytes);
    requireInput(bytes.toString("base64")===value && bytes.length<=5*1024*1024 &&
      (collection==="events" ? name.startsWith("event-"+key+"-"+hash.slice(0,16)+".") :
       name==="bulletin-"+hash+".jpg" && bytes.length<=250000));
    requireInput(!images[name]||images[name].equals(bytes));
    images[name]=bytes;
  }
  return next(data,content,images,baseReleaseId,build);
}
function next(data,content,images,baseReleaseId,build){
  // A format transition alone is never a new editorial approval.
  requireInput(canonical(content)!==canonical(editorial(data.content)),409,"unchanged");
  const result=data.originalHashes ? indexedSnapshot(content,images,data.originalHashes) : snapshot(content,name=>{
    requireInput(Object.hasOwn(images,name),400,"missingMedia");
    return images[name];
  });
  requireInput(result.contentRevision!==data.contentRevision,409,"unchanged");
  content.sourceSha=digest(canonical(["pcbc-publish-v1",baseReleaseId,build,result.contentRevision])).slice(0,40);
  if (data.storageFormat === 3) {
    try { packContent(content, result.hashes ?? mediaIndex(result)); }
    catch (error) {
      if (error instanceof ContentSizeError) throw new Rejection(413,"recordLimit");
      throw error;
    }
    result.storageFormat = 3;
  } else requireInput(Buffer.byteLength(canonical(content))<contentLimit,413,"contentLimit");
  return result;
}
export function expire(data,baseReleaseId,now,build) {
  const content=structuredClone(editorial(data.content));
  const {retained,expired}=eventRetention(content.events.items,now);
  if(!expired.length)return null;
  content.events.items=retained;
  return next(data,content,data.media,baseReleaseId,build);
}
