// Shared, Google-only storage operations. The caller supplies rendering policy.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writerLease } from "./writer-lease.mjs";
import { authorizedRequest } from "./credentials.mjs";
import { canonical, digest, id, marker, verifyManifest } from "./release.mjs";

const database="projects/pcbc-production/databases/pcbc-website/documents";
const firestore="https://firestore.googleapis.com/v1/"+database;
const bucket="pcbc-production-published-562809889891";
const storage="/storage/v1/b/"+bucket+"/o";
const currentCollections = new Set(["sermons", "sundaySchoolLessons", "events"]);

// Permit the new authority only at the frozen handoff. Once enabled, both
// full recovery and data publication must preserve it and its history.
function bindRecordVersion(previous, fields, { collections, create, transition, recordConversion }) {
  const priorVersion = previous?.fields.recordVersion;
  const recordVersion = collections?.recordVersion;
  if (priorVersion === undefined && recordVersion === undefined && recordConversion === undefined) return;
  assert.equal(recordVersion, 1, "Record storage downgrade or unsupported version");
  assert.deepEqual(previous.fields.storageFormat, { integerValue: "3" });
  assert.equal(collections.roots, undefined, "Record releases cannot carry content pages");
  assert.match(collections.readRoot, id);
  assert.match(previous.fields.readRoot.stringValue, id);
  const change = fields.sourceSha.stringValue !== previous.fields.sourceSha.stringValue;
  assert.equal(Boolean(collections.history), change, "Record changes require history");
  if (change) {
    assert(collections.current.size && collections.current.size === collections.history.bodies.size);
    const revision = create.find(([path]) => path === "websiteRevisions/" + fields.sourceSha.stringValue)?.[1];
    assert(revision, "Missing record revision");
    for (const key of ["sourceSha", "contentRevision", "releaseId"]) assert.equal(revision[key], fields[key].stringValue);
  } else {
    assert(!create.length && !collections.current.size);
    assert.deepEqual(fields.contentRevision, previous.fields.contentRevision);
  }
  if (priorVersion !== undefined) {
    assert.deepEqual(priorVersion, { integerValue: "1" });
    assert.equal(recordConversion, undefined, "Record migration already active");
  } else {
    assert(recordConversion && !change && transition === "enable" &&
      previous.fields.directVersion.integerValue === "1" && previous.fields.publicationFrozen?.booleanValue === true &&
      !previous.fields.dataPublisher, "Record migration requires a frozen paged release");
    assert.equal(collections.recordPlanSha, recordConversion.planSha, "Unverified record migration");
    assert.equal(collections.readRoot, previous.fields.readRoot.stringValue);
  }
  fields.recordVersion = { integerValue: "1" };
}

function releaseSnapshot(previous, fields, content, writes, options = {}) {
  const { collections, transition } = options;
  assert(!fields.recordVersion && !fields.contentRoots && !fields.contentJson);
  bindRecordVersion(previous, fields, options);
  if (previous?.fields.storageFormat !== undefined) {
    assert.deepEqual(previous.fields.storageFormat, { integerValue: "3" });
    assert(collections, "Storage downgrade refused");
  } else if (collections) {
    assert(transition === "enable" && previous?.fields.publicationFrozen?.booleanValue === true,
      "Conversion requires a frozen full release");
  }
  if (!collections) {
    assert.equal(typeof content, "string");
    return { ...fields, contentJson: { stringValue: content } };
  }
  fields.storageFormat = { integerValue: "3" };
  if (collections.readRoot !== undefined) {
    assert.match(collections.readRoot, id);
    fields.readRoot = { stringValue: collections.readRoot };
  }
  if (collections.history) {
    assert.equal(collections.history.sourceSha, fields.sourceSha.stringValue);
    assert.equal(collections.history.previousSha, previous.fields.sourceSha.stringValue);
    for (const [key, payload] of collections.history.bodies) {
      assert.match(key, id);
      writes.push({ update: { name: database + "/websiteContentHistory/" + key,
        fields: { payload: { stringValue: payload } } }, currentDocument: { exists: false } });
    }
  }
  for (const [path, change] of collections.current) {
    const [collection, key, ...extra] = path.split("/");
    assert(currentCollections.has(collection) && key && /^[a-z0-9_-]+$/.test(key) && !extra.length);
    writes.push({ update: { name: database + "/" + path, fields: change.fields },
      currentDocument: change.currentDocument });
  }
  return fields.recordVersion ? { ...fields } : { ...fields, contentRoots: { stringValue: canonical(collections.roots) } };
}

function recordFields(path, record, collections) {
  assert.match(path, /^website(?:Revisions\/[0-9a-f]{40}|Approvals\/[0-9a-f-]{36})$/);
  if (collections && path.startsWith("websiteRevisions/")) {
    const { media, ...summary } = record;
    if (collections.recordVersion === 1) {
      assert(collections.history && summary.contentVersion === 2 && !Object.hasOwn(summary, "mediaRoot"));
      record = { ...summary, storageFormat: 3, recordVersion: 1 };
    } else record = { ...summary, storageFormat: 3, mediaRoot: collections.roots.media };
    if (collections.history) {
      assert.equal(path, "websiteRevisions/" + collections.history.sourceSha);
      assert.equal(record.previousSha, collections.history.previousSha);
      // Keep audit evidence separate from the long-standing private API payload.
      return { record: { stringValue: canonical(record) },
        history: { stringValue: collections.history.audit } };
    }
  }
  return { record: { stringValue: canonical(record) } };
}

function checkCommit(writes) {
  assert(writes.length <= 500 && Buffer.byteLength(JSON.stringify({ writes })) < 8 * 1024 * 1024,
    "Publication exceeds the atomic write budget");
}

const backoffMs=[250,500];
const unconfirmed=Symbol("upload response lost");

// Retry an individual operation only. The upload is create-only and the
// caller must verify the bytes even when every response was lost.
async function objectRequest(lease,operation,run,sizeBytes) {
  if(!lease)return run();
  for(let attempt=1;;attempt++){
    const start=performance.now();
    try{
      const result=await run();
      const durationMs=Math.round(performance.now()-start);
      if(operation==="create" && (durationMs>=5000 || attempt>1))
        console.log(JSON.stringify({websiteStaging:{operation,sizeBytes,durationMs,attempt,status:result}}));
      return result;
    }catch(error){
      const status=error instanceof StorageError ? error.status : undefined;
      const timeout=error?.name==="TimeoutError";
      const network=error instanceof TypeError && !!error.cause;
      const transient=timeout || network || [408,429,500,502,503,504].includes(status);
      const wait=backoffMs[attempt-1];
      const left=lease.remaining();
      const retry=transient && wait!==undefined && left>wait;
      const reason=status?"http":timeout?"timeout":network?"network":"unknown";
      const durationMs=Math.round(performance.now()-start);
      console.warn(JSON.stringify({websiteStaging:{operation,reason,status,attempt,retry,sizeBytes,durationMs}}));
      if(!retry){
        if(!transient || operation!=="create" || !left)throw error;
        await lease.verify();
        return unconfirmed;
      }
      await delay(wait);
      await lease.verify();
    }
  }
}

class StorageError extends Error {
  constructor(status){super("Storage request failed");this.status=status;}
}

export async function batch(entries,run,lease) {
  for(let i=0;i<entries.length;i+=8) {
    if(lease)await lease.verify();
    // Finish outstanding writes before removing the private staging directory.
    const batch=await Promise.allSettled(entries.slice(i,i+8).map(run));
    const failed=batch.find(result=>result.status==="rejected");
    if(failed) throw failed.reason;
  }
}

export function googleStore(request=fetch,legacy,clock=Date.now) {
  const call=authorizedRequest(request);
  async function doc(path,remaining) {
    const response=await call(firestore+"/"+path,{},{remaining});
    if(response.status===404) return null;
    assert.ok(response.ok,"Document read failed");
    const result=await response.json();
    assert.equal(result.name,database+"/"+path);
    assert.ok(result.updateTime && result.fields);
    return result;
  }
  async function commit(writes,remaining){
    const response=await call(firestore+":commit",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({writes})},{remaining});
    if([409,412].includes(response.status)){
      await response.body?.cancel();
      return null;
    }
    // REST can map FAILED_PRECONDITION to 400. Do not swallow validation errors.
    if(response.status===400 && (await response.json().catch(()=>null))?.error?.status==="FAILED_PRECONDITION")return null;
    assert.ok(response.ok,"Firestore commit failed");
    return response.json();
  }
  async function read(name,lease,sizeBytes) {
    return objectRequest(lease,"read",async()=>{
      const response=await call("https://storage.googleapis.com"+storage+"/"+encodeURIComponent(name)+"?alt=media",
        {},{remaining:lease?.check});
      if(response.status!==200){
        await response.body?.cancel();
        throw new StorageError(response.status);
      }
      return Buffer.from(await response.arrayBuffer());
    },sizeBytes);
  }
  async function create(name,bytes,lease) {
    const url="https://storage.googleapis.com/upload"+storage+"?uploadType=media&ifGenerationMatch=0&name="+encodeURIComponent(name);
    const result=await objectRequest(lease,"create",async()=>{
      const response=await call(url,{method:"POST",headers:{"Content-Type":"application/octet-stream"},body:bytes},
        lease ? {timeoutMs:30000,remaining:lease.check} : undefined);
      await response.body?.cancel();
      if(!response.ok && response.status!==412)throw new StorageError(response.status);
      return response.status;
    },bytes.length);
    assert.equal(digest(await read(name,lease,bytes.length)),digest(bytes),"Published file mismatch");
    if(result===unconfirmed)
      console.log(JSON.stringify({websiteStaging:{operation:"verifiedAfterFailure",sizeBytes:bytes.length}}));
  }
  async function stagePage(prefix, hash, fields, lease) {
    assert(!legacy && lease);
    assert.match(hash, id);
    assert.equal(digest(fields.payload.stringValue), hash);
    const path = prefix + hash;
    let stored = await doc(path, lease.check);
    if (!stored) {
      // Pages become reachable only at activation. A concurrent create or
      // a prior interrupted attempt is safe only for the identical bytes.
      await commit([{ update: { name: database + "/" + path, fields },
        currentDocument: { exists: false } }], lease.check);
      stored = await doc(path, lease.check);
    }
    assert(stored && canonical(stored.fields) === canonical(fields), "Content page verification failed");
  }
  return {
    doc, read, create,
    async acknowledge(...args) {
      const { historyWriter } = await import("./history-transaction.mjs");
      return historyWriter(call).acknowledge(...args);
    },
    async pruneHistory(plan) {
      const { historyWriter } = await import("./history-transaction.mjs");
      return historyWriter(call).pruneHistory(plan);
    },
    async listCurrent(collection, remaining) {
      assert(currentCollections.has(collection));
      const docs = [], tokens = new Set(), prefix = database + "/" + collection + "/";
      const url = new URL(firestore + "/" + collection);
      url.searchParams.set("pageSize", "100");
      for (;;) {
        const response = await call(url.href, {}, { remaining });
        assert.ok(response.ok, "Current collection read failed");
        const { documents = [], nextPageToken } = await response.json();
        assert(Array.isArray(documents));
        for (const doc of documents) {
          assert(doc.name.startsWith(prefix) && /^[a-z0-9_-]+$/.test(doc.name.slice(prefix.length)));
          assert(doc.updateTime && doc.fields);
          docs.push(doc);
        }
        if (!nextPageToken) return docs;
        assert(typeof nextPageToken === "string" && !tokens.has(nextPageToken), "Repeated page token");
        tokens.add(nextPageToken);
        url.searchParams.set("pageToken", nextPageToken);
      }
    },
    stageContentPage: (hash, fields, lease) => stagePage("websiteContentPages/", hash, fields, lease),
    stageReadIndex: (hash, fields, lease) => stagePage("websiteReadIndexes/", hash, fields, lease),
    // Preview deletion is confined to eight private
    // cache documents. A replacement always survives an older cleanup.
    previewSlot(index) {
      assert.ok(Number.isInteger(index)&&index>=0&&index<8);
      const path="websitePreviewBuilds/"+index,name=database+"/"+path;
      function generation(previous){
        assert(previous?.name===name && previous.updateTime);
        return {updateTime:previous.updateTime};
      }
      return {
        read:()=>doc(path),
        save:(fields,previous)=>commit([{update:{name,fields},
          currentDocument:previous?generation(previous):{exists:false}}]),
        remove:previous=>commit([{delete:name,currentDocument:generation(previous)}]),
      };
    },
    exclusive:writerLease({doc,commit,database,clock}),
    active:()=>doc("website/active"),
    async recover(pin,dir) {
      assert.match(pin,id);
      const prefix="releases/"+pin+"/";
      const manifest=verifyManifest(JSON.parse(await read(prefix+"manifest.json")),pin);
      await mkdir(dir);
      await batch(Object.entries(manifest.files),async ([path,expected])=>{
        const file=join(dir,"files",path);
        const bytes=await read(prefix+"files/"+path);
        assert.equal(digest(bytes),expected.sha256);
        await mkdir(dirname(file),{recursive:true});
        await writeFile(file,bytes,{flag:"wx"});
      });
      await writeFile(join(dir,"manifest.json"),canonical(manifest),{flag:"wx"});
    },
    async stage(manifest,dir,lease) {
      if(!legacy){
        assert.equal(lease?.candidate,manifest.releaseId);
        await lease.verify();
      }
      // A retired generation can never be restaged under the same identifier.
      const prior = await doc("websiteReleases/" + manifest.releaseId,lease?.check);
      assert.ok(!prior?.fields.retiredInventory, "Release was retired");
      // A previously activated release is read-only. A concurrent retirement
      // can cause verification to fail, but cannot recreate removed files.
      const put = prior ? async (name,bytes) => {
        assert.equal(digest(await read(name,lease,bytes.length)),digest(bytes),"Published file mismatch");
      } : create;
      if(lease && !prior){
        // This immutable, non-authorizing breadcrumb distinguishes a partial
        // upload from an activated release even if the process is killed.
        const path="websiteStaging/"+manifest.releaseId;
        const fields={manifest:{stringValue:canonical(marker(manifest))},
          count:{integerValue:String(Object.keys(manifest.files).length)}};
        const staged=await doc(path,lease.check);
        if(staged)assert.deepEqual(staged.fields,fields);
        else {
          lease.check();
          const registered=await commit([{update:{name:database+"/"+path,fields},currentDocument:{exists:false}}],lease.check);
          assert.ok(registered,"Conflicting staging record");
        }
      }
      const prefix="releases/"+manifest.releaseId+"/";
      await batch(Object.entries(manifest.files),async ([path,expected])=>{
        const bytes=await readFile(join(dir,"files",path));
        assert.equal(digest(bytes),expected.sha256);
        lease?.check();
        await put(prefix+"files/"+path,bytes,lease);
      },lease);
      if(lease)await lease.verify();
      await put(prefix+"manifest.json",Buffer.from(canonical(manifest)),lease);
    },
    async activateData(previous, fields, content, create, lease, collections) {
      assert(!legacy && !previous.fields.publicationFrozen);
      assert.equal(fields.directVersion.integerValue, "2");
      const pin = fields.releaseId.stringValue;
      assert.match(pin, id);
      assert.equal(lease.candidate, pin);
      assert.equal(previous.fields.websiteBuild.stringValue, fields.websiteBuild.stringValue);
      const writes = [lease.release];
      const add = (path, value, currentDocument = { exists: false }) =>
        writes.push({ update: { name: database + "/" + path, fields: value }, currentDocument });
      add("websiteReleases/" + pin, releaseSnapshot(previous, fields, content, writes, { collections, create }));
      for (const [path, record] of create) add(path, recordFields(path, record, collections));
      add("website/active", { ...fields, rollbackId: previous.fields.releaseId }, { updateTime: previous.updateTime });
      // The data publisher just verified ownership after uploads and before
      // the final clock check. The atomic release write fences its exact stamp.
      checkCommit(writes);
      lease.check();
      if (!await commit(writes, lease.check)) return false;
      lease.done();
      return true;
    },
    async activate(previous,manifest,content,direct) {
      assert.ok(!previous?.fields.directVersion || direct, "Direct publication already active");
      const fields=Object.fromEntries(Object.entries(marker(manifest)).filter(([k])=>k!=="version")
        .map(([k,v])=>[k,{stringValue:v}]));
      const history="websiteReleases/"+manifest.releaseId;
      const past=await doc(history,direct?.lease.check);
      const writes=[];
      const snapshot=releaseSnapshot(previous,fields,content,writes,direct);
      if(past) {
        // Recovery of a pre-index deterministic full release preserves the
        // original manifest. Only the new pointer gains the verified root.
        if (!past.fields.readRoot && !snapshot.recordVersion) delete snapshot.readRoot;
        assert.ok(!past.fields.retiredInventory, "Release was retired");
        assert.deepEqual(past.fields,snapshot);
        writes.push({update:{name:database+"/"+history,fields:snapshot},currentDocument:{updateTime:past.updateTime}});
      } else writes.push({update:{name:database+"/"+history,fields:snapshot},currentDocument:{exists:false}});
      // Only the approved image supplies this value. Never accept it from a notification.
      if (direct) {
        assert.match(direct.build,id);
        assert.equal(direct.lease?.candidate,manifest.releaseId);
        // Only the first frozen handoff records a migration receipt. A lost
        // job response can be resolved without inventing a Portal approval.
        const converting = direct.collections && !previous.fields.storageFormat;
        if (converting || direct.conversion || direct.recordConversion) {
          const records = direct.recordConversion;
          assert((records ? !converting && !direct.conversion : converting && direct.conversion) && direct.create.length === 0);
          const { planSha, build, releaseId, updateTime } = records ?? direct.conversion;
          assert.match(planSha, id);
          assert.equal(build, direct.build);
          assert.equal(build, previous.fields.websiteBuild.stringValue);
          assert.equal(releaseId, previous.fields.releaseId.stringValue);
          assert.equal(updateTime, previous.updateTime);
          assert.equal(manifest.sourceSha, previous.fields.sourceSha.stringValue);
          assert.equal(manifest.contentRevision, previous.fields.contentRevision.stringValue);
          const receipt = { planSha, build, releaseId, updateTime, activatedRelease: manifest.releaseId };
          if (records) {
            assert(!past && releaseId !== manifest.releaseId, "Record migration must create a distinct release");
            Object.assign(receipt, { baseline: manifest.sourceSha, contentRevision: manifest.contentRevision,
              readRoot: fields.readRoot.stringValue });
          }
          writes.push({ update: { name: database + (records ? "/website/recordMigration" : "/website/collectionMigration"),
            fields: Object.fromEntries(Object.entries(receipt).map(([k, v]) => [k, { stringValue: v }])) },
            currentDocument: { exists: false } });
        }
        writes.push(direct.lease.release);
        fields.websiteBuild={stringValue:direct.build};
        fields.directVersion={integerValue:"1"};
        if(direct.transition==="freeze")fields.publicationFrozen={booleanValue:true};
        if(direct.transition==="enable")fields.dataPublisher={booleanValue:true};
        for(const [path,record] of direct.create) {
          writes.push({update:{name:database+"/"+path,fields:recordFields(path,record,direct.collections)},
            currentDocument:{exists:false}});
        }
      } else {
        assert.ok(legacy,"Missing direct publication metadata");
        if(legacy.build) fields.websiteBuild={stringValue:legacy.build};
        fields.mirrorConfig={stringValue:legacy.config()};
      }
      const oldId=previous?.fields.releaseId?.stringValue;
      const rollback=oldId===manifest.releaseId?previous?.fields.rollbackId?.stringValue:oldId;
      if (rollback) {
        assert.match(rollback,id);
        fields.rollbackId={stringValue:rollback};
      }
      writes.push({update:{name:database+"/website/active",fields},
        currentDocument:previous?{updateTime:previous.updateTime}:{exists:false}});
      checkCommit(writes);
      if(direct)await direct.lease.verify();
      if(!await commit(writes,direct?.lease.check)){
        if(!direct){
          const current=await doc("website/active");
          if(current && canonical(current.fields)===canonical(fields))return;
        }
        throw new Error("Activation failed or superseded");
      }
      direct?.lease.done();
      assert.deepEqual((await doc("website/active")).fields,fields);
    },
  };
}
