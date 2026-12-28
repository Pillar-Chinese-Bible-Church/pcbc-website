// Private, no-argument job. A notification is only a hint. Derive all input
// from the approved live head, with no GitHub write token or mail access.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { authorizedRequest } from "./credentials.mjs";
import { readInput } from "./workspace.mjs";
import { mirror,mirrorMode } from "./mirror-input.mjs";
import { confirmLive, packaged } from "./mirror-source.mjs";
import { canonical, digest, id, marker, sha, verifyManifest } from "./release.mjs";

const database="projects/pcbc-production/databases/pcbc-website/documents";
const firestore="https://firestore.googleapis.com/v1/"+database;
const bucket="pcbc-production-published-562809889891";
const storage="/storage/v1/b/"+bucket+"/o";
export function configHash(env=process.env) {
  return digest(canonical([env.RECAPTCHA_SITE_KEY||"",env.MIRROR_BUILD||"local",
    mirrorMode(env)]));
}
const head="https://api.github.com/repos/Pillar-Chinese-Bible-Church/pcbc-website/git/ref/heads/live";

async function liveSource(request) {
  const res=await request(head,{redirect:"error",credentials:"omit",cache:"no-store",
    headers:{"User-Agent":"PCBC-website-mirror"},signal:AbortSignal.timeout(10000)});
  assert.equal(res.status,200);
  const {ref,object}=await res.json();
  assert.equal(ref,"refs/heads/live");
  assert.equal(object.type,"commit");
  assert.match(object.sha,sha);
  await confirmLive(object.sha,request);
  return object.sha;
}

async function batch(entries,run) {
  for(let i=0;i<entries.length;i+=8) {
    // Finish outstanding writes before removing the private staging directory.
    const batch=await Promise.allSettled(entries.slice(i,i+8).map(run));
    const failed=batch.find(result=>result.status==="rejected");
    if(failed) throw failed.reason;
  }
}

export function releaseStore(request=fetch,env=process.env) {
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
  async function read(name) {
    const response=await call("https://storage.googleapis.com"+storage+"/"+encodeURIComponent(name)+"?alt=media");
    assert.equal(response.status,200);
    return Buffer.from(await response.arrayBuffer());
  }
  async function create(name,bytes) {
    const url="https://storage.googleapis.com/upload"+storage+"?uploadType=media&ifGenerationMatch=0&name="+encodeURIComponent(name);
    const response=await call(url,{method:"POST",headers:{"Content-Type":"application/octet-stream"},body:bytes});
    assert.ok(response.ok || response.status===412,"Object upload failed");
    await response.body?.cancel();
    assert.equal(digest(await read(name)),digest(bytes),"Published file mismatch");
  }
  return {
    doc, read, create,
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
    async stage(manifest,dir) {
      // A retired generation can never be restaged under the same identifier.
      const prior = await doc("websiteReleases/" + manifest.releaseId);
      assert.ok(!prior?.fields.retiredInventory, "Release was retired");
      // A previously activated release is read-only. A concurrent retirement
      // can cause verification to fail, but cannot recreate removed files.
      const put = prior ? async (name,bytes) => {
        assert.equal(digest(await read(name)),digest(bytes),"Published file mismatch");
      } : create;
      const prefix="releases/"+manifest.releaseId+"/";
      await batch(Object.entries(manifest.files),async ([path,expected])=>{
        const bytes=await readFile(join(dir,"files",path));
        assert.equal(digest(bytes),expected.sha256);
        await put(prefix+"files/"+path,bytes);
      });
      await put(prefix+"manifest.json",Buffer.from(canonical(manifest)));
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
      if(packaged) fields.websiteBuild={stringValue:packaged};
      if (direct) {
        assert.match(direct.build,id);
        fields.websiteBuild={stringValue:direct.build};
        fields.directVersion={integerValue:"1"};
        for(const [path,record] of direct.create) {
          assert.match(path,/^website(?:Revisions\/[0-9a-f]{40}|Approvals\/[0-9a-f-]{36})$/);
          writes.push({update:{name:database+"/"+path,fields:{record:{stringValue:canonical(record)}}},
            currentDocument:{exists:false}});
        }
      } else fields.mirrorConfig={stringValue:configHash(env)};
      const oldId=previous?.fields.releaseId?.stringValue;
      const rollback=oldId===manifest.releaseId?previous?.fields.rollbackId?.stringValue:oldId;
      if (rollback) {
        assert.match(rollback,id);
        fields.rollbackId={stringValue:rollback};
      }
      writes.push({update:{name:database+"/website/active",fields},
        currentDocument:previous?{updateTime:previous.updateTime}:{exists:false}});
      const response=await call(firestore+":commit",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({writes})});
      if(!response.ok) {
        // A competing invocation may already have activated identical bytes.
        if([400,409,412].includes(response.status)) {
          const current=await doc("website/active");
          if(!direct && current && canonical(current.fields)===canonical(fields)) return;
        }
        throw new Error("Activation failed or superseded");
      }
      assert.deepEqual((await doc("website/active")).fields,fields);
    },
  };
}

export async function sync({env=process.env,request=fetch,store=releaseStore(request,env),render=mirror,step=()=>{},clock=Date.now}={}) {
  const config=configHash(env);
  step("resolve");
  const previous=await store.active();
  assert.ok(!previous?.fields.directVersion, "Direct publication already active");
  const source=await liveSource(request);
  const prior=previous?.fields.releaseId?.stringValue;
  if(previous) {
    assert.match(prior,id);
    assert.match(previous.fields.sourceSha.stringValue,sha);
    if(previous.fields.sourceSha.stringValue===source && previous.fields.mirrorConfig?.stringValue===config) return {status:"unchanged",source,releaseId:prior};
  }
  const dir=await mkdtemp(join(tmpdir(),"pcbc-sync-"));
  try {
    const out=join(dir,"next"), retained=[];
    if(prior) {
      step("recover");
      const old=join(dir,"prior");
      await store.recover(prior,old);
      if(mirrorMode(env)!=="production") {
        const page=await readFile(join(old,"files/contact/index.html"),"utf8");
        assert.ok(!page.includes('data-contact-mode="production"'),"Review job cannot replace a production release");
      }
      retained.push(prior+"="+old);
    }
    const result=await render({source,out,at:new Date(clock()).toISOString(),"retain-public":retained},request,step,env);
    const output=join(out,"output");
    const manifest=verifyManifest(JSON.parse(await readFile(join(output,"manifest.json"))),result.releaseId);
    const {content:data,contentRevision}=readInput(join(out,"input"));
    assert.equal(data.sourceSha,source);
    assert.equal(manifest.sourceSha,source);
    assert.equal(manifest.contentRevision,contentRevision);
    const content=canonical(data);
    assert.ok(Buffer.byteLength(content)<900000,"Content exceeds single-document limit");
    step("stage");
    await store.stage(manifest,output);
    step("recheck");
    assert.equal(await liveSource(request),source);
    step("activate");
    await store.activate(previous,manifest,content);
    return {status:"activated",...marker(manifest),files:Object.keys(manifest.files).length};
  } finally {
    await rm(dir,{force:true,recursive:true});
  }
}

if(import.meta.main) {
  let stage="start";
  try {
    assert.match(process.env.MIRROR_BUILD||"",/^sha256:[a-f0-9]{64}$/);
    const result=await sync({step:name=>{stage=name;}});
    console.log(JSON.stringify(result));
    if (process.env.RELEASE_CLEANUP) {
      // On retry, an unchanged release skips the expensive render and rechecks cleanup.
      stage="retention";
      const report=execFileSync("/usr/bin/python3",["-B","/app/retention/cleanup.py"],{
        env:{RELEASE_CLEANUP:process.env.RELEASE_CLEANUP, RELEASE_PINS:process.env.RELEASE_PINS},
        stdio:["ignore","pipe","pipe"], timeout:180000, encoding:"utf8"});
      console.log(JSON.stringify({status:"retention",...JSON.parse(report)}));
    }
  }
  catch { console.error(JSON.stringify({status:"failed",stage})); process.exitCode=1; }
}
