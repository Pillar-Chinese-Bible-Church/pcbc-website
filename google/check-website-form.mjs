// Explicit emulator rehearsal. Only loopback Firestore calls ever leave this
// process. No cloud credentials, visitor data, live assessments or deliveries.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { operationalForm } from "./website-form.mjs";
import { limiter, websiteCounters } from "./contact.mjs";

const emu="http://127.0.0.1:18927/v1/projects/demo-pcbc-form/databases/pcbc-website-form-limits/documents/contactAttempts";
const base="https://firestore.googleapis.com/v1/projects/pcbc-production/databases/pcbc-website-form-limits/documents/contactAttempts/";
const salt=randomBytes(32).toString("hex");
const env={K_SERVICE:"pcbc-website-form", CONTACT_MODE:"production", WEBSITE_ORIGIN:"https://pillarcbc.org",
  LIMITER_SALT:salt,RECAPTCHA_SITE_KEY:"fixture-site-key",RESEND_API_KEY:"fixture-only"};
const testPeer=Object.freeze({ip:"192.0.2.89"});
const trusted=peer=>peer===testPeer ? peer.ip : undefined;
const calls={verify:0,deliver:0};
async function storage(url,options={}) {
  let target, body;
  const method=options.method??"GET";
  if(method==="GET"){
    assert.ok(url.startsWith(base));
    const id=url.slice(base.length);
    assert.match(id,/^[a-f0-9]{64}$/);
    target=emu+"/"+id;
  }else{
    const root=base.split("/contactAttempts/")[0];
    assert.equal(url,root+":commit");
    assert.equal(method,"POST");
    const data=JSON.parse(options.body);
    assert.equal(data.writes.length,1);
    const doc=data.writes[0].update;
    const prefix=base.split("/v1/")[1];
    assert.ok(doc.name.startsWith(prefix));
    const id=doc.name.slice(prefix.length);
    assert.match(id,/^[a-f0-9]{64}$/);
    assert.deepEqual(Object.keys(doc.fields).sort(),["attempts","expiresAt"]);
    doc.name=emu.split("/v1/")[1]+"/"+id;
    target=emu.split("/contactAttempts")[0]+":commit";
    body=JSON.stringify(data);
  }
  return fetch(target,{method,body,headers:{"Content-Type":"application/json"},
    redirect:"error",signal:AbortSignal.timeout(5000)});
}
async function isolated(url,options) {
  const headers=new Headers(options.headers);
  if(url==="http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token")
    return Response.json({access_token:"fake-google",expires_in:3600},{headers:{"Metadata-Flavor":"Google"}});
  if(url==="https://api.resend.com/emails") {
    assert.equal(headers.get("authorization"),"Bearer fixture-only");
    assert.equal(options.redirect,"error");
    const mail=JSON.parse(options.body);
    assert.deepEqual(mail.to,["info@pillarcbc.org"]);
    assert.equal(mail.from,"website@pillarcbc.org");
    assert.equal(mail.reply_to,"visitor@example.test");
    calls.deliver++;
    return Response.json({id:"simulated"});
  }
  assert.equal(headers.get("authorization"),"Bearer fake-google");
  if(url==="https://recaptchaenterprise.googleapis.com/v1/projects/pcbc-production/assessments"){
    calls.verify++;
    return Response.json({tokenProperties:{valid:true,action:"contact",hostname:"pillarcbc.org"},riskAnalysis:{score:0.9}});
  }
  return storage(url,options);
}
const servers=[0,1,2].map(()=>operationalForm(env,trusted,isolated));
function submit(n,peer) {
  const req=new Request(env.WEBSITE_ORIGIN+"/api/contact",{method:"POST",
    headers:{origin:env.WEBSITE_ORIGIN,"Content-Type":"application/json","X-Forwarded-For":"203.0.113."+n},
    body:JSON.stringify({token:"sample-"+n,name:"Example",email:"visitor@example.test",topic:"visit",message:"Fictional message only."})});
  return servers[n%servers.length](req,peer).then(r=>r.status);
}
assert.equal(await submit(0,{}),403);
const status=await Promise.all(Array.from({length:12},(_,n)=>submit(n,testPeer)));
const count=code=>status.filter(s=>s===code).length;
console.log({accepted:count(200),limited:count(429),unavailable:count(503),...calls});
assert.equal(count(200),5);
assert.equal(count(429),7);
assert.deepEqual(calls,{verify:5,deliver:5});
let now=Date.now()+61000;
const next=limiter(websiteCounters(storage),salt,()=>now);
assert.equal(await next(testPeer.ip),true);
console.log("Three simulated form instances shared one Firestore limit. Expired counter reset. No external delivery.");
