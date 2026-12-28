// One-off closed Cloud Run job. No endpoint, no traffic and no mail credential.
// All verification and delivery calls terminate inside this process.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { operationalForm } from "./website-form.mjs";
import { authorizedRequest } from "./credentials.mjs";
const project="pcbc-production";
const db="pcbc-website-form-limits";
const root="https://firestore.googleapis.com/v1/projects/"+project+"/databases/";
const docs=root+db+"/documents";
const secretPrefix="https://secretmanager.googleapis.com/v1/projects/"+project+"/secrets/";
const metadata="http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/";
let stage="context";
let sent=0, assessments=0, lastCounter;
const checked=async(url,options)=>{
  if(url===metadata+"token") return fetch(url,options);
  if(url==="https://api.resend.com/emails"){
    assert.equal(options.headers.Authorization,"Bearer offline-only");
    const mail=JSON.parse(options.body);
    assert.deepEqual(mail.to,["info@pillarcbc.org"]);
    assert.equal(mail.from,"website@pillarcbc.org");
    assert.equal(mail.reply_to,"visitor@example.test");
    sent++;
    return Response.json({id:"simulation"});
  }
  if(url==="https://recaptchaenterprise.googleapis.com/v1/projects/"+project+"/assessments"){
    assessments++;
    return Response.json({tokenProperties:{valid:true,action:"contact",hostname:"pillarcbc.org"},riskAnalysis:{score:0.9}});
  }
  if(url===docs+":commit"){
    const {writes}=JSON.parse(options.body);
    assert.equal(writes.length,1);
    const doc=writes[0].update;
    assert.deepEqual(Object.keys(doc.fields).sort(),["attempts","expiresAt"]);
    assert.match(doc.name,/^projects\/pcbc-production\/databases\/pcbc-website-form-limits\/documents\/contactAttempts\/[a-f0-9]{64}$/);
    assert.ok(writes[0].currentDocument);
    return fetch(url,options);
  }
  assert.ok(url.startsWith(docs+"/contactAttempts/") && /^[a-f0-9]{64}$/.test(url.split("/").at(-1)));
  assert.equal(options.method,undefined);
  lastCounter=url;
  return fetch(url,options);
};
async function check(){
  assert.equal(process.env.CLOUD_RUN_JOB,"form75-check");
  assert.equal(process.env.RESEND_API_KEY,undefined);
  const identity=await fetch(metadata+"email",{headers:{"Metadata-Flavor":"Google"},redirect:"error"});
  assert.equal((await identity.text()).trim(),"run-website-form@pcbc-production.iam.gserviceaccount.com");
  const get=authorizedRequest(fetch);
  stage="permissions";
  for(const secret of ["form-resend-api-key","form-limiter-salt"]){
    const test=await get(secretPrefix+secret+":testIamPermissions",{method:"POST",
      headers:{"Content-Type":"application/json"},body:JSON.stringify({permissions:["secretmanager.versions.access","secretmanager.versions.add","secretmanager.versions.destroy"]})});
    assert.equal(test.status,200);
    assert.deepEqual((await test.json()).permissions,["secretmanager.versions.access"]);
  }
  stage="isolation";
  const dummy=randomBytes(32).toString("hex");
  for (const database of ["pcbc-website","pcbc-dashboard","pcbc-contacts"]){
    const result=await get(root+database+"/documents/contactAttempts/"+dummy);
    assert.equal(result.status,403);
    await result.body?.cancel();
  }
  const list=await get(docs+"/contactAttempts?pageSize=1");
  assert.equal(list.status,403);
  await list.body?.cancel();
  const env={K_SERVICE:"pcbc-website-form",CONTACT_MODE:"production",WEBSITE_ORIGIN:"https://pillarcbc.org",
    RESEND_API_KEY:"offline-only",RECAPTCHA_SITE_KEY:"mock",LIMITER_SALT:randomBytes(32).toString("hex")};
  const peer=Object.freeze({address:"192.0.2.49"});
  const servers=[1,2,3].map(()=>operationalForm(env,p=>p===peer?p.address:undefined,checked));
  async function attempt(i,remote){
    const request=new Request(env.WEBSITE_ORIGIN+"/api/contact",{method:"POST",
      headers:{Origin:env.WEBSITE_ORIGIN,"content-type":"application/json","X-Forwarded-For":"203.0.113."+i},
      body:JSON.stringify({name:"Example",topic:"visit",message:"Fictional check only",email:"visitor@example.test",token:"synthetic-"+i})});
    return (await servers[i%3](request,remote)).status;
  }
  stage="admission";
  assert.equal(await attempt(0,{}),403);
  stage="concurrent";
  const codes=await Promise.all(Array.from({length:12},(_,n)=>attempt(n,peer)));
  const accepted=codes.filter(c=>c===200).length,limited=codes.filter(c=>c===429).length;
  console.log(JSON.stringify({stage,accepted,limited,assessments,simulated:sent}));
  assert.deepEqual([accepted,limited,sent,assessments],[5,7,5,5]);
  async function sample(count){
    const response=await get(lastCounter);
    assert.equal(response.status,200);
    const {fields}=await response.json();
    assert.deepEqual(Object.keys(fields).sort(),["attempts","expiresAt"]);
    assert.equal(Number(fields.attempts.integerValue),count);
    return Date.parse(fields.expiresAt.timestampValue);
  }
  stage="reset";
  const expires=await sample(5);
  const wait=expires-Date.now()+1000;
  assert.ok(wait>0 && wait<=62000);
  await delay(wait);
  assert.equal(await attempt(13,peer),200);
  assert.ok((await sample(1))>expires);
  assert.equal(sent,6);
  console.log(JSON.stringify({stage:"passed",accepted,limited,reset:true,mailSent:0,isolated:true,secretValuesRead:0}));
}
try { await check(); }
catch {console.error(JSON.stringify({stage,status:"failed"}));process.exitCode=1;}
