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

// Only repeat individual object operations. A lost upload response is safe
// because create uses ifGenerationMatch=0 and always verifies the stored bytes.
async function objectRequest(lease,operation,run) {
  if(!lease)return run();
  for(let attempt=1;;attempt++){
    try{return await run();}
    catch(error){
      const status=error instanceof StorageError ? error.status : undefined;
      const timeout=error?.name==="TimeoutError";
      const network=error instanceof TypeError && !!error.cause;
      const retry=attempt===1 && (timeout || network || [408,429,500,502,503,504].includes(status));
      const reason=status?"http":timeout?"timeout":network?"network":"unknown";
      console.warn(JSON.stringify({websiteStaging:{operation,reason,status,attempt,retry}}));
      if(!retry)throw error;
      await delay(250);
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
  async function doc(path) {
    const response=await call(firestore+"/"+path);
    if(response.status===404) return null;
    assert.ok(response.ok,"Document read failed");
    const result=await response.json();
    assert.equal(result.name,database+"/"+path);
    assert.ok(result.updateTime && result.fields);
    return result;
  }
  async function commit(writes){
    const response=await call(firestore+":commit",{method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({writes})});
    if([409,412].includes(response.status)){
      await response.body?.cancel();
      return null;
    }
    // REST can map FAILED_PRECONDITION to 400. Do not swallow validation errors.
    if(response.status===400 && (await response.json().catch(()=>null))?.error?.status==="FAILED_PRECONDITION")return null;
    assert.ok(response.ok,"Firestore commit failed");
    return response.json();
  }
  async function read(name,lease) {
    return objectRequest(lease,"read",async()=>{
      const response=await call("https://storage.googleapis.com"+storage+"/"+encodeURIComponent(name)+"?alt=media");
      if(response.status!==200){
        await response.body?.cancel();
        throw new StorageError(response.status);
      }
      return Buffer.from(await response.arrayBuffer());
    });
  }
  async function create(name,bytes,lease) {
    const url="https://storage.googleapis.com/upload"+storage+"?uploadType=media&ifGenerationMatch=0&name="+encodeURIComponent(name);
    await objectRequest(lease,"create",async()=>{
      const response=await call(url,{method:"POST",headers:{"Content-Type":"application/octet-stream"},body:bytes},
        lease ? 15000 : undefined);
      await response.body?.cancel();
      if(!response.ok && response.status!==412)throw new StorageError(response.status);
    });
    assert.equal(digest(await read(name,lease)),digest(bytes),"Published file mismatch");
  }
  return {
    doc, read, create,
    // The only delete operation in this client is confined to eight private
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
      const prior = await doc("websiteReleases/" + manifest.releaseId);
      assert.ok(!prior?.fields.retiredInventory, "Release was retired");
      // A previously activated release is read-only. A concurrent retirement
      // can cause verification to fail, but cannot recreate removed files.
      const put = prior ? async (name,bytes) => {
        assert.equal(digest(await read(name,lease)),digest(bytes),"Published file mismatch");
      } : create;
      if(lease && !prior){
        // This immutable, non-authorizing breadcrumb distinguishes a partial
        // upload from an activated release even if the process is killed.
        const path="websiteStaging/"+manifest.releaseId;
        const fields={manifest:{stringValue:canonical(marker(manifest))},
          count:{integerValue:String(Object.keys(manifest.files).length)}};
        const staged=await doc(path);
        if(staged)assert.deepEqual(staged.fields,fields);
        else {
          lease.check();
          const registered=await commit([{update:{name:database+"/"+path,fields},currentDocument:{exists:false}}]);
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
    async activate(previous,manifest,content,direct) {
      assert.ok(!previous?.fields.directVersion || direct, "Direct publication already active");
      const fields=Object.fromEntries(Object.entries(marker(manifest)).filter(([k])=>k!=="version")
        .map(([k,v])=>[k,{stringValue:v}]));
      const history="websiteReleases/"+manifest.releaseId;
      const past=await doc(history);
      const snapshot={...fields,contentJson:{stringValue:content}};
      const writes=[];
      if(past) {
        assert.ok(!past.fields.retiredInventory, "Release was retired");
        assert.deepEqual(past.fields,snapshot);
        writes.push({update:{name:database+"/"+history,fields:snapshot},currentDocument:{updateTime:past.updateTime}});
      } else writes.push({update:{name:database+"/"+history,fields:snapshot},currentDocument:{exists:false}});
      // Only the approved image supplies this value. Never accept it from a notification.
      if (direct) {
        assert.match(direct.build,id);
        assert.equal(direct.lease?.candidate,manifest.releaseId);
        writes.push(direct.lease.release);
        fields.websiteBuild={stringValue:direct.build};
        fields.directVersion={integerValue:"1"};
        for(const [path,record] of direct.create) {
          assert.match(path,/^website(?:Revisions\/[0-9a-f]{40}|Approvals\/[0-9a-f-]{36})$/);
          writes.push({update:{name:database+"/"+path,fields:{record:{stringValue:canonical(record)}}},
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
      if(direct)await direct.lease.verify();
      if(!await commit(writes)){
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
