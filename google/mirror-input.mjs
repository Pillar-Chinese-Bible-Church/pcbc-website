// Read-only source adapter. No publishing, active pointer, editor or email access.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { join, dirname, resolve } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { importPublic, root, writeInput } from "./workspace.mjs";
import { canonical, digest, id, marker, sha, verifyManifest } from "./release.mjs";
import { confirmLive, githubSource } from "./mirror-source.mjs";
import { reviewDelivery } from "./review-headers.mjs";
import { productionConfig, inspect } from "./canonical.mjs";
import { productionContact, reviewContact, reviewDeliveryContact } from "./review-contact.mjs";

export function prepare(...args) {
  // Always execute our reviewed image code with a minimal child environment.
  const stdout=execFileSync(process.execPath,["google/prepare.mjs",...args],{
    cwd:root, env:{PATH:process.env.PATH,TZ:"UTC"}, timeout:300000,
    encoding:"utf8", stdio:["ignore","pipe","pipe"],
  });
  return JSON.parse(stdout);
}
function retainedSource(spec) {
  const pin=spec.slice(0,64);
  assert.ok(id.test(pin) && spec[64]==="=" && spec.length>65, "Expected RELEASE_ID=directory");
  const dir=resolve(spec.slice(65));
  const manifest=verifyManifest(JSON.parse(readFileSync(join(dir,"manifest.json"))),pin);
  assert.equal(prepare("verify","--input",dir).releaseId,pin);
  return {dir,manifest};
}

// Preserve only immutable paths proven by an explicitly approved earlier
// public release. A dated alias always follows the current live sermon.
export function retainBulletins(output, retained, files) {
  const path=join(output,"manifest.json");
  const {releaseId,...body}=JSON.parse(readFileSync(path));
  verifyManifest({...body,releaseId},releaseId);
  function add(name,entry,bytes) {
    assert.equal(name,"images/bulletin-"+entry.sha256+".jpg");
    assert.ok(bytes.length===entry.size && digest(bytes)===entry.sha256);
    if (body.files[name]) {
      assert.deepEqual(body.files[name],entry);
      return;
    }
    writeFileSync(join(output,"files",name),bytes,{flag:"wx"});
    body.files[name]=entry;
  }
  // Bootstrap known public paths only while the pinned source still carries
  // those exact bytes. Never enumerate unreferenced source artwork for export.
  const {bulletins}=JSON.parse(readFileSync(new URL("mirror-base.json",import.meta.url)));
  for (const [name,entry] of Object.entries(bulletins)) {
    const bytes=files.get("src/"+name);
    if (bytes) add(name,entry,bytes);
  }
  for (const {dir,manifest} of retained) {
    for (const [name,entry] of Object.entries(manifest.files)) {
      if (/^images\/bulletin-[0-9a-f]{64}\.jpg$/.test(name)) add(name,entry,readFileSync(join(dir,"files",name)));
    }
  }
  const next=digest(canonical(body));
  if (next!==releaseId) writeFileSync(path,canonical({...body,releaseId:next}));
  return next;
}

export function mirrorMode(env) {
  if(env.CONTACT_MODE==="production"){
    productionConfig(env);
    return "production";
  }
  assert.ok(!env.WEBSITE_ORIGIN,"Do not mix review and production origins");
  return reviewDelivery(env) ? "review-delivery" : "verify-only";
}

export async function mirror({source,out,at,"retain-public":prior=[]},request=fetch,step=()=>{},env=process.env) {
  const mode=mirrorMode(env);
  assert.match(source,sha);
  assert.match(at,/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/);
  const now=Date.parse(at);
  assert.ok(Number.isFinite(now) && new Date(at.slice(0,10)).toISOString().startsWith(at.slice(0,10)));
  assert.ok(out && !existsSync(out),"Output directory must be new");
  const destination=resolve(out);
  step("initial Cloudflare live check");
  await confirmLive(source,request);
  step("pinned GitHub archive and code review check");
  const files=await githubSource(source,request);
  step("public settings, collections and media");
  const data=importPublic(source,now,path=>{
    assert.ok(files.has(path),"Missing public collection, setting or media");
    return files.get(path);
  });
  step("prior release verification");
  const retained=prior.map(retainedSource);
  step("private staging");
  mkdirSync(dirname(destination),{recursive:true});
  const temp=mkdtempSync(join(dirname(destination),".pcbc-mirror-"));
  const input=join(temp,"input"), output=join(temp,"output");
  try {
    writeInput(input,data);
    const posters=retained.flatMap(({dir,manifest})=>["--retain-posters",manifest.releaseId+"="+dir]);
    step("reviewed renderer");
    prepare("render","--input",input,"--out",output,"--at",at,...posters);
    step("media retention and bundle verification");
    let release=retainBulletins(output,retained,files);
    if (env.RECAPTCHA_SITE_KEY) {
      step("Google "+mode+" form");
      const transform=mode==="production"?productionContact:mode==="review-delivery"?reviewDeliveryContact:reviewContact;
      release=transform(output,release,env.RECAPTCHA_SITE_KEY);
      if(mode==="production") inspect(output,release,mode,env.RECAPTCHA_SITE_KEY);
    }
    step("release verification");
    const verified=prepare("verify","--input",output);
    assert.equal(verified.sourceSha,source);
    assert.equal(verified.contentRevision,data.contentRevision);
    assert.equal(verified.releaseId,release);
    step("final Cloudflare live check");
    await confirmLive(source,request);
    step("local output rename");
    assert.ok(!existsSync(destination),"Output directory must be new");
    renameSync(temp,destination);
    return {...marker(verified),count:verified.count};
  } finally {
    if (existsSync(temp)) rmSync(temp,{recursive:true,force:true});
  }
}

if (import.meta.main) {
  let stage="arguments";
  try {
    const {values}=parseArgs({options:{
      source:{type:"string"},out:{type:"string"},at:{type:"string"},"retain-public":{type:"string",multiple:true},
    }});
    console.log(JSON.stringify(await mirror(values,fetch,name=>{ stage=name; })));
  } catch (error) {
    // Do not echo untrusted YAML, paths, stack traces or child stderr to job logs.
    const reason=error.message.startsWith("Unreviewed public source drift:") ? "Unreviewed public source drift" :
      error.message==="Cloudflare live revision mismatch" ? error.message : stage;
    console.error("Mirror stopped at "+reason+". No output activated.");
    process.exitCode=1;
  }
}
