// Private, no-argument job. A notification is only a hint. Derive all input
// from the approved live head, with no GitHub write token or mail access.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { googleStore } from "./release-store.mjs";
import { readInput } from "./workspace.mjs";
import { mirror,mirrorMode } from "./mirror-input.mjs";
import { confirmLive, packaged } from "./mirror-source.mjs";
import { canonical, digest, id, marker, sha, verifyManifest } from "./release.mjs";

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

export function releaseStore(request=fetch,env=process.env) {
  return googleStore(request,{build:packaged,config:()=>configHash(env)});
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
