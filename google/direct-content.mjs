// The only mutable editorial inputs come from a verified active Firestore
// snapshot and one approved row. Never load content or settings from the image.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { canonical, collections, digest, id, records, sha } from "./release.mjs";
import { snapshot } from "./workspace.mjs";
import { assertSermon } from "../lib/sermons.js";
import { assertEvent } from "../lib/content.js";
import { assertLessons } from "../lib/sunday-school.js";
import { eventRetention } from "../lib/events.js";
import { bulletinFiles } from "../lib/bulletin-images.js";

export const seed=JSON.parse(readFileSync(new URL("direct-seed.json",import.meta.url)));
export const filename=/^[A-Za-z0-9_-]+\.(?:jpe?g|webp|png)$/;
export const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export class Rejection extends Error {
  constructor(status,reason){ super(reason);this.status=status; }
}
export function requireInput(ok,status=400,reason="invalid") {
  if(!ok)throw new Rejection(status,reason);
}
export function keys(value,allowed) {
  requireInput(value && typeof value==="object" && !Array.isArray(value) &&
    Object.keys(value).every(k=>allowed.includes(k)));
}

export function original(name,expected) {
  assert.match(name,filename);
  assert.equal(seed.media[name],expected);
  const bytes=readFileSync(new URL("../src/images/"+name,import.meta.url));
  assert.equal(digest(bytes),expected);
  return bytes;
}
export function verifySeed() {
  for(const [name,hash] of Object.entries(seed.media))original(name,hash);
}
export const mediaIndex=data=>Object.fromEntries(Object.keys(data.media).map(name=>[name,data.entries["media/"+name]]));
export function checkIndex(content,revision,media) {
  const entries=records(content);
  for(const [name,hash] of Object.entries(media)){
    assert.match(name,filename);
    assert.match(hash,id);
    entries["media/"+name]=hash;
  }
  assert.equal(digest(canonical(entries)),revision);
}
export function candidate(data,body,now,build) {
  const {baseReleaseId,collection,key,row,media={}}=body;
  requireInput(typeof baseReleaseId==="string" && id.test(baseReleaseId) &&
    typeof collection==="string" && Object.hasOwn(collections,collection) &&
    typeof key==="string" && /^[a-z0-9_-]{1,80}$/.test(key));
  const content=structuredClone(data.content);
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
  const result=snapshot(content,name=>{
    requireInput(Object.hasOwn(images,name),400,"missingMedia");
    return images[name];
  });
  requireInput(result.contentRevision!==data.contentRevision,409,"unchanged");
  content.sourceSha=digest(canonical(["pcbc-publish-v1",baseReleaseId,build,result.contentRevision])).slice(0,40);
  requireInput(Buffer.byteLength(canonical(content))<900000,413,"contentLimit");
  return result;
}
export function expire(data,baseReleaseId,now,build) {
  const content=structuredClone(data.content);
  const {retained,expired}=eventRetention(content.events.items,now);
  if(!expired.length)return null;
  content.events.items=retained;
  return next(data,content,data.media,baseReleaseId,build);
}

export async function readRevision(store,sourceSha){
  assert.match(sourceSha,sha);
  const doc=await store.doc("websiteRevisions/"+sourceSha);
  if(!doc)return null;
  const record=JSON.parse(doc.fields.record.stringValue);
  assert.equal(record.sourceSha,sourceSha);
  assert.match(record.releaseId,id);
  assert.match(record.contentRevision,id);
  if(record.previousSha!==null)assert.match(record.previousSha,sha);
  if(record.approvalId!==null)assert.match(record.approvalId,uuid);
  if(record.expiredAt!==null)assert(Number.isSafeInteger(record.expiredAt)&&record.expiredAt>0&&!record.approvalId);
  return record;
}

export async function readPublished(store,pointer){
  const releaseId=pointer.fields.releaseId.stringValue;
  assert.match(releaseId,id);
  const entry=await store.doc("websiteReleases/"+releaseId);
  const {sourceSha,contentRevision,rendererDigest}=entry.fields;
  for(const field of ["releaseId","sourceSha","contentRevision","rendererDigest"])
    assert.deepEqual(pointer.fields[field],entry.fields[field]);
  assert.match(rendererDigest.stringValue,id);
  assert(!entry.fields.retiredInventory);
  const content=JSON.parse(entry.fields.contentJson.stringValue);
  assert.match(content.sourceSha,sha);
  assert.equal(content.sourceSha,sourceSha.stringValue);
  const record=await readRevision(store,content.sourceSha);
  if(!record){
    assert(!pointer.fields.directVersion && content.sourceSha===seed.sourceSha && seed.contentRevision===contentRevision.stringValue);
  }else assert.equal(record.contentRevision,contentRevision.stringValue);
  const media=record?.media??seed.media;
  checkIndex(content,contentRevision.stringValue,media);
  return {summary:{sourceSha:content.sourceSha,releaseId,contentRevision:contentRevision.stringValue,
    previousSha:record?.previousSha??null,expiredAt:record?.expiredAt??null,approvalId:record?.approvalId??null},
    content,media,bootstrap:!record};
}

export async function historical(store,sourceSha){
  const record=await readRevision(store,sourceSha);
  if(!record){
    const active=await store.active();
    requireInput(active.fields.sourceSha.stringValue===sourceSha,404,"revision");
    return readPublished(store,active);
  }
  const entry=await store.doc("websiteReleases/"+record.releaseId);
  const content=JSON.parse(entry.fields.contentJson.stringValue);
  for(const field of ["releaseId","sourceSha","contentRevision"])assert.equal(entry.fields[field].stringValue,record[field]);
  assert.equal(content.sourceSha,sourceSha);
  const {media,...summary}=record;
  checkIndex(content,summary.contentRevision,media);
  return {summary,content,media,bootstrap:false};
}

export async function image(store,view,name){
  requireInput(filename.test(name)&&Object.hasOwn(view.media,name),404,"media");
  const hash=view.media[name];
  if(view.bootstrap)return original(name,hash);
  const bytes=await store.read("publisher-media/"+hash);
  assert.equal(digest(bytes),hash);
  return bytes;
}
export async function hydrate(store,view) {
  const images={};
  const names=Object.keys(view.media);
  for(let i=0;i<names.length;i+=6)
    await Promise.all(names.slice(i,i+6).map(async name=>{images[name]=await image(store,view,name);}));
  const data=snapshot(view.content,name=>images[name]);
  assert.equal(data.contentRevision,view.summary.contentRevision);
  return data;
}
