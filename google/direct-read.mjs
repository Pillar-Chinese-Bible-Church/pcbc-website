// Approved reads verify the stored revision and media inventory. Loading an
// editor or a renderer is unnecessary until a draft or a write arrives.
import assert from "node:assert/strict";
import { expandLegacy, handoffSettings, legacySettings, seed } from "./legacy-settings.mjs";
import { canonical, digest, id, records, sha } from "./release.mjs";
import { editorial, snapshot, validateShape, settingImages, collectionImages } from "./workspace.mjs";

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
export function indexRevision(content,media) {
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
