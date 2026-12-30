// Approved reads verify the stored revision and media inventory. Loading an
// editor or a renderer is unnecessary until a draft or a write arrives.
import assert from "node:assert/strict";
import { expandLegacy, handoffSettings, legacySettings, seed } from "./legacy-settings.mjs";
import { canonical, digest, id, records, sha } from "./release.mjs";
import { editorial, snapshot, validateShape, settingImages, collectionImages } from "./workspace.mjs";
import { packContent, unpackContent } from "./content-pages.mjs";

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

// Storage metadata never enters the approved API response or preview hash.
export function revisionSummary(record) {
  const { media, mediaRoot, storageFormat, recordVersion, contentVersion, ...summary } = record;
  return summary;
}

async function readContent(store, entry, record) {
  const { storageFormat, contentRoots, contentJson } = entry.fields;
  assert.equal(entry.fields.recordVersion, undefined);
  assert.equal(record.recordVersion, undefined);
  const { media, mediaRoot, storageFormat: revisionFormat, contentVersion = 1 } = record;
  const summary = revisionSummary(record);
  if (storageFormat === undefined) {
    assert(!contentRoots && revisionFormat === undefined && mediaRoot === undefined);
    const content = expandLegacy(JSON.parse(contentJson.stringValue));
    validateShape(content);
    return { content, media, contentVersion, summary };
  }
  assert.deepEqual(storageFormat, { integerValue: "3" });
  assert.equal(contentJson, undefined);
  const roots = JSON.parse(contentRoots.stringValue);
  assert.equal(contentRoots.stringValue, canonical(roots));
  const decoded = await unpackContent(roots, record.sourceSha, path => store.doc(path));
  if (revisionFormat === 3) {
    assert.equal(contentVersion, 2);
    assert.equal(media, undefined);
    assert.equal(mediaRoot, roots.media);
  } else {
    // The migration rebuild retains the original editorial revision.
    assert.equal(revisionFormat, undefined);
    assert.equal(mediaRoot, undefined);
    assert.notEqual(entry.fields.releaseId.stringValue, record.releaseId);
    assert.deepEqual(decoded.media, media);
  }
  return { ...decoded, contentVersion, summary, storageFormat: 3 };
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
  return doc ? parseRevision(doc, sourceSha) : null;
}

export function parseRevision(doc, sourceSha) {
  const record=JSON.parse(doc.fields.record.stringValue);
  assert.equal(record.sourceSha,sourceSha);
  assert.ok(record.contentVersion===undefined || record.contentVersion===2);
  if (record.recordVersion !== undefined) {
    assert.equal(record.recordVersion, 1);
    assert.equal(record.storageFormat, 3);
    assert.equal(record.contentVersion, 2);
    assert.equal(record.media, undefined);
    assert.equal(record.mediaRoot, undefined);
    assert.match(record.previousSha, sha);
    assert.ok(doc.fields.history?.stringValue, "Missing record history metadata");
  }
  assert.match(record.releaseId,id);
  assert.match(record.contentRevision,id);
  if(record.previousSha!==null)assert.match(record.previousSha,sha);
  if(record.approvalId!==null)assert.match(record.approvalId,uuid);
  if(record.expiredAt!==null)assert(Number.isSafeInteger(record.expiredAt)&&record.expiredAt>0&&!record.approvalId);
  return record;
}

const activePointer = store => store.active ? store.active() : store.doc("website/active");

// Private APIs need every approved row. Resolve the same immutable routing
// inventory as the public reader, then bind all mutable reads to one pointer.
async function readRecords(store, pointer, expectedVersion) {
  const f = pointer.fields;
  assert.equal(f.directVersion.integerValue, expectedVersion);
  assert.match(f.rendererDigest.stringValue, id);
  if (expectedVersion === "2") {
    assert.match(f.assetDigest.stringValue, id);
    assert.match(f.staticReleaseId.stringValue, id);
    assert(Number.isFinite(Date.parse(f.calendarAt.stringValue)));
  }
  const { fullIndexedView } = await import("./read-index.mjs");
  const view = await fullIndexedView(store, pointer);
  checkIndex(view.content, view.summary.contentRevision, view.media);
  assert.deepEqual(await activePointer(store), pointer, "Publication changed during record read");
  return view;
}

export async function readPublished(store,pointer,expectedVersion="1"){
  if (pointer.fields.recordVersion !== undefined) return readRecords(store, pointer, expectedVersion);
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
  assert.deepEqual(entry.fields.storageFormat,pointer.fields.storageFormat);
  const record=await readRevision(store,sourceSha.stringValue);
  assert.ok(record,"Missing approved website revision");
  assert.equal(record.contentRevision,contentRevision.stringValue);
  const {content:stored,media,contentVersion,summary,storageFormat}=await readContent(store,entry,record);
  assert.equal(stored.sourceSha,sourceSha.stringValue);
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
  return {summary:{...summary,releaseId},content,media,...(storageFormat && { storageFormat })};
}

export async function historical(store,sourceSha){
  const record=await readRevision(store,sourceSha);
  requireInput(record,404,"revision");
  const original = record.recordVersion === 1 ? null : await store.doc("websiteReleases/" + record.releaseId);
  const retired = original?.fields.retiredPages;
  if (record.recordVersion === 1 || retired) {
    // An original release may have been retired. The immutable revision
    // supplies its identity even after a rebuild reuses the editorial SHA.
    const pointer = await activePointer(store);
    assert.deepEqual(pointer.fields.recordVersion, { integerValue: "1" });
    const current = await readPublished(store, pointer, pointer.fields.directVersion.integerValue);
    const { reconstructHistory } = await import("./record-history.mjs");
    const { content, media } = await reconstructHistory(store, current, sourceSha);
    if (retired) {
      // The last paged editorial revision is also the record migration
      // baseline. Preserve the original receipt and verify the exact
      // retired tree in memory without fetching any content pages.
      assert.equal(record.storageFormat, 3);
      assert.equal(original.fields.contentRoots, undefined);
      assert.equal(original.fields.contentJson, undefined);
      for (const key of ["releaseId", "contentRevision", "sourceSha"])
        assert.equal(original.fields[key].stringValue, record[key]);
      const { roots } = packContent(content, media);
      assert.equal(digest(canonical(roots)), retired.stringValue);
      assert.equal(record.mediaRoot, roots.media);
    }
    assert.equal(content.sourceSha, sourceSha);
    assert.equal(content.version, record.contentVersion);
    checkIndex(content, record.contentRevision, media);
    assert.deepEqual(await activePointer(store), pointer, "Publication changed during history read");
    return { summary: revisionSummary(record), content, media };
  }
  const entry=original;
  for(const field of ["releaseId","sourceSha","contentRevision"])assert.equal(entry.fields[field].stringValue,record[field]);
  const {content,media,contentVersion,summary}=await readContent(store,entry,record);
  assert.equal(content.sourceSha,sourceSha);
  assert.equal(content.version,contentVersion);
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
  if (view.storageFormat === 3) data.storageFormat = 3;
  assert.equal(data.contentRevision,view.summary.contentRevision);
  return data;
}
