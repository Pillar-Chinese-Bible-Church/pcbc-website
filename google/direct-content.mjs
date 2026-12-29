// The only mutable editorial inputs come from a verified active Firestore
// snapshot and one approved row. Git provides only the static renderer inputs.
import assert from "node:assert/strict";
import { expandLegacy, handoffSettings, legacySettings, seed } from "./legacy-settings.mjs";
import { basename } from "node:path";
import { canonical, collections, digest, id, records, sha } from "./release.mjs";
import { editorial, snapshot, validateShape, settingImages, collectionImages } from "./workspace.mjs";
import { assertSermon } from "../lib/sermons.js";
import { assertEvent } from "../lib/content.js";
import { assertLessons } from "../lib/sunday-school.js";
import { eventRetention } from "../lib/events.js";
import { bulletinFiles } from "../lib/bulletin-images.js";

export { seed };
// Measure the canonical editorial JSON, excluding media blobs and Git settings.
export const contentLimit = 900_000;
export function capacitySignal(contentBytes) {
  if (contentBytes >= contentLimit * 0.85) return "capacity85";
  if (contentBytes >= contentLimit * 0.70) return "capacity70";
}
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

function readContent(entry) {
  const content=expandLegacy(JSON.parse(entry.fields.contentJson.stringValue));
  validateShape(content);
  return content;
}

function verifyHandoff(content, media) {
  assert.equal(digest(canonical(content.settings)), handoffSettings, "Unexpected legacy website settings");
  for (const name of settingImages(content.settings)) {
    assert.ok(Object.hasOwn(seed.media, name) && seed.media[name] === media[name], "Unexpected legacy artwork");
  }
}

export const mediaIndex=data=>Object.fromEntries(Object.keys(data.media).map(name=>[name,data.entries["media/"+name]]));
export function checkIndex(content,revision,media) {
  assert.equal(indexRevision(content,media),revision);
}
function indexRevision(content,media) {
  validateShape(content);
  const names = collectionImages(content);
  if (content.version === 1) for (const name of settingImages(content.settings)) names.add(name);
  assert.deepEqual(Object.keys(media).sort(), [...names].sort());
  const entries=records(content);
  for(const [name,hash] of Object.entries(media)){
    assert.match(name,filename);
    assert.match(hash,id);
    entries["media/"+name]=hash;
  }
  return digest(canonical(entries));
}

// Only for a server-verified review. Reapply the normal single-row validation
// and derive exactly the same inventory from the approved original hashes.
// No retained image is available here as a buffer or taken from the caller.
export function indexedCandidate(view,body,now,build) {
  return candidate({content:view.content,contentRevision:view.summary.contentRevision,
    media:{},originalHashes:view.media},body,now,build);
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
  requireInput(Buffer.byteLength(canonical(content))<contentLimit,413,"contentLimit");
  return result;
}
export function expire(data,baseReleaseId,now,build) {
  const content=structuredClone(editorial(data.content));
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
  assert.ok(record.contentVersion===undefined || record.contentVersion===2);
  assert.match(record.releaseId,id);
  assert.match(record.contentRevision,id);
  if(record.previousSha!==null)assert.match(record.previousSha,sha);
  if(record.approvalId!==null)assert.match(record.approvalId,uuid);
  if(record.expiredAt!==null)assert(Number.isSafeInteger(record.expiredAt)&&record.expiredAt>0&&!record.approvalId);
  return record;
}

export async function readPublished(store,pointer,expectedVersion="1"){
  const releaseId=pointer.fields.releaseId.stringValue;
  assert.match(releaseId,id);
  const entry=await store.doc("websiteReleases/"+releaseId);
  const {sourceSha,contentRevision,rendererDigest}=entry.fields;
  for(const field of ["releaseId","sourceSha","contentRevision","rendererDigest"])
    assert.deepEqual(pointer.fields[field],entry.fields[field]);
  assert.match(rendererDigest.stringValue,id);
  assert(!entry.fields.retiredInventory);
  assert.equal(pointer.fields.directVersion?.integerValue,expectedVersion,"A verified direct publication is required");
  if(expectedVersion==="2") {
    for(const field of ["assetDigest","calendarAt","staticReleaseId"])assert.deepEqual(pointer.fields[field],entry.fields[field]);
    assert.match(entry.fields.assetDigest.stringValue,id);
    assert.match(entry.fields.staticReleaseId.stringValue,id);
    assert(Number.isFinite(Date.parse(entry.fields.calendarAt.stringValue)));
  }
  const stored=readContent(entry);
  assert.equal(stored.sourceSha,sourceSha.stringValue);
  const record=await readRevision(store,stored.sourceSha);
  assert.ok(record,"Missing approved website revision");
  assert.equal(record.contentRevision,contentRevision.stringValue);
  const {media,contentVersion=1,...summary}=record;
  // A code rebuild keeps the original editorial digest. Until the next
  // approved edit or expiry, verify its compact payload against that v1
  // digest using the fixed historical inputs, never today's Git settings.
  let content=stored;
  if(stored.version===2 && contentVersion===1){
    assert.notEqual(record.releaseId,releaseId,"Original v1 release cannot be relabeled");
    content={...stored,version:1,settings:legacySettings()};
  }
  assert.equal(content.version,contentVersion);
  checkIndex(content,summary.contentRevision,media);
  if (content.version===1) verifyHandoff(content,media);
  return {summary:{...summary,releaseId},content,media};
}

export async function historical(store,sourceSha){
  const record=await readRevision(store,sourceSha);
  requireInput(record,404,"revision");
  const entry=await store.doc("websiteReleases/"+record.releaseId);
  const content=readContent(entry);
  for(const field of ["releaseId","sourceSha","contentRevision"])assert.equal(entry.fields[field].stringValue,record[field]);
  assert.equal(content.sourceSha,sourceSha);
  const {media,contentVersion=1,...summary}=record;
  checkIndex(content,summary.contentRevision,media);
  assert.equal(content.version,contentVersion);
  return {summary,content,media};
}

export async function image(store,view,name){
  requireInput(filename.test(name)&&Object.hasOwn(view.media,name),404,"media");
  const hash=view.media[name];
  const bytes=await store.read("publisher-media/"+hash);
  assert.equal(digest(bytes),hash);
  return bytes;
}
export async function hydrate(store,view) {
  const images={};
  // Only the collections need original upload bytes. Legacy static image
  // hashes have already been checked and stay available to history readers.
  const names=[...collectionImages(view.content)];
  for(let i=0;i<names.length;i+=6)
    await Promise.all(names.slice(i,i+6).map(async name=>{images[name]=await image(store,view,name);}));
  const content=view.content.version===1
    ? {...editorial(view.content),version:1,settingsRef:handoffSettings} : view.content;
  const data=snapshot(content,name=>images[name]);
  assert.equal(data.contentRevision,view.summary.contentRevision);
  return data;
}
