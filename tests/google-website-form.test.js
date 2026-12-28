import test from "node:test";
import assert from "node:assert/strict";
import { websiteForm, operationalForm } from "../google/website-form.mjs";
import { websiteCounters } from "../google/contact.mjs";

const host="pillarcbc.org";
const origin="https://"+host;
const review="pcbc-web-review-562809889891.web.app";
const visitor={name:"Example",email:"example@example.test",topic:"visit",language:"zh-Hant",
  message:"A fictional test message.",token:"fixture",to:"attacker@example.test"};
const transport={verified:"192.0.2.1"};
function request(body=visitor,from=origin,target=origin) {
  return new Request(target+"/api/contact",{method:"POST",
    headers:{origin:from,"content-type":"application/json","x-forwarded-for":"192.0.2.200","cf-connecting-ip":"192.0.2.200"},
    body:JSON.stringify(body)});
}
function fixture() {
  let db=new Map(),out=[],checks=0;
  const options={
    apiKey:"test-only",siteKey:"website-test",salt:"fictional".repeat(4),
    trustedAddress:peer=>peer?.verified,
    counters:{
      async read(key){return db.get(key);},
      async replace(key,version,row){
        if (db.get(key)?.version!==version) return false;
        db.set(key,{...row,version:(version??0)+1});
        return true;
      },
    },
    async google(url,opts){
      checks++;
      assert.equal(url,"https://recaptchaenterprise.googleapis.com/v1/projects/pcbc-production/assessments");
      const {event}=JSON.parse(opts.body);
      assert.deepEqual(Object.keys(event).sort(),["expectedAction","siteKey","token"]);
      assert.equal(event.expectedAction,"contact");
      return Response.json({tokenProperties:{valid:true,hostname:event.token==="review"?review:host,action:"contact"},
        riskAnalysis:{score:event.token==="spam"?0.1:0.9}});
    },
    async deliver(url,opts){
      assert.equal(url,"https://api.resend.com/emails");
      assert.equal(opts.redirect,"error");
      out.push(JSON.parse(opts.body));
      return Response.json({id:"offline-capture"});
    },
  };
  return {options,out,db,checks:()=>checks};
}

test("website form requires a trusted address and exact origin before assessment",async()=>{
  const {options,db,out,checks}=fixture();
  assert.throws(()=>websiteForm({...options,trustedAddress:undefined}));
  assert.throws(()=>websiteForm({...options,apiKey:""}));
  const send=websiteForm(options);
  assert.equal((await send(request())).status,403);
  assert.equal((await send(request(visitor,"https://"+review),transport)).status,403);
  assert.equal((await send(request(visitor,origin,"https://example.run.app"),transport)).status,503);
  assert.equal((await send(request({...visitor,token:"a".repeat(3501)}),transport)).status,400);
  assert.deepEqual([db.size,checks(),out.length],[0,0,0]);
});

test("production hostname rejects review tokens and low scores and fixes sender and recipient",async()=>{
  const {options,out,db}=fixture();
  const submit=websiteForm(options);
  for(const token of ["review","spam"])
    assert.equal((await submit(request({...visitor,token}),transport)).status,403);
  assert.equal(out.length,0);
  for(const language of ["en","zh-Hans","zh-Hant"]){
    const res=await submit(request({...visitor,language,token:"x".repeat(3500)}),transport);
    assert.deepEqual(await res.json(),{code:"accepted"});
    const mail=out.at(-1);
    assert.equal(mail.from,"website@pillarcbc.org");
    assert.deepEqual(mail.to,["info@pillarcbc.org"]);
    assert.equal(mail.reply_to,visitor.email);
    assert.ok(mail.text.includes("Language: "+language));
  }
  assert.doesNotMatch(JSON.stringify([...db]),/192\.0|@|fictional/);
});

test("multiple instances share five attempts and provider timeouts never replay mail",async()=>{
  const {options,out,checks}=fixture();
  const services=[websiteForm(options),websiteForm(options)];
  const responses=await Promise.all(Array.from({length:7},(_,i)=>services[i%2](request(),transport)));
  assert.deepEqual([responses.filter(x=>x.status===429).length,checks(),out.length],[2,5,5]);
  let calls=0;
  const timed=websiteForm({...options,deliver:async()=>{calls++;throw Error("timed out");}});
  assert.equal((await timed(request(),{verified:"192.0.2.2"})).status,503);
  assert.equal(calls,1);
});

test("production wiring cannot start on a review service or without an independent transport",async()=>{
  const env={CONTACT_MODE:"production",K_SERVICE:"pcbc-website-form",WEBSITE_ORIGIN:origin,
    LIMITER_SALT:"synthetic".repeat(5),RESEND_API_KEY:"fake",RECAPTCHA_SITE_KEY:"public-test"};
  const deny=()=>{throw Error("unexpected external request");};
  const address=peer=>peer?.verified;
  for(const extra of [{K_SERVICE:"phase7-form"},{WEBSITE_ORIGIN:"https://"+review},
    {CONTACT_MODE:"capture"},{FIRESTORE_EMULATOR_HOST:"localhost"},{LIMITER_SALT:""},{RESEND_API_KEY:""}])
    assert.throws(()=>operationalForm({...env,...extra},address,deny));
  assert.throws(()=>operationalForm(env,undefined,deny));
  const handler=operationalForm(env,address,deny);
  const readiness=await handler(new Request(origin+"/api/contact"));
  assert.deepEqual(await readiness.json(),{code:"ready",siteKey:env.RECAPTCHA_SITE_KEY,mode:"production"});
  assert.equal((await handler(request())).status,403);
});

test("rate limit commits preserve the complete Firestore version and reject ambiguous responses",async()=>{
  const version="2026-12-27T05:00:00.921527Z";
  const target="projects/pcbc-production/databases/pcbc-website-form-limits/documents";
  let next;
  const store=websiteCounters(async(url,options)=>{
    assert.equal(url,"https://firestore.googleapis.com/v1/"+target+":commit");
    const {writes}=JSON.parse(options.body);
    assert.equal(writes.length,1);
    assert.deepEqual(writes[0].currentDocument,{updateTime:version});
    assert.equal(writes[0].update.name,target+"/contactAttempts/"+"a".repeat(64));
    return next;
  });
  const commit=()=>store.replace("a".repeat(64),version,{attempts:2,expiresAt:Date.now()+60000});
  next=Response.json({writeResults:[{updateTime:version}]});
  assert.ok(await commit());
  next=Response.json({error:{status:"ABORTED"}},{status:409});
  assert.equal(await commit(),false);
  next=Response.json({});
  await assert.rejects(commit());
  next=Response.json({error:{status:"PERMISSION_DENIED"}},{status:403});
  await assert.rejects(commit());
});

test("unavailable counters prevent both paid assessments and mail",async()=>{
  const {options,checks,out}=fixture();
  const send=websiteForm({...options,counters:{async read(){throw Error("unavailable");},async replace(){throw Error("unexpected");}}});
  assert.equal((await send(request(),transport)).status,503);
  assert.equal(checks(),0);
  assert.equal(out.length,0);
});

test("production service checks exact CORS, address, score and operational counters before fixed delivery",async()=>{
  const {delivery}=await import("../google/delivery.mjs");
  const {formOrigin}=await import("../google/form-ingress.mjs");
  const site=origin, mode="production";
  const env={CONTACT_MODE:mode,K_SERVICE:"pcbc-website-form",WEBSITE_ORIGIN:site,
    LIMITER_SALT:"synthetic".repeat(5),RESEND_API_KEY:"offline",RECAPTCHA_SITE_KEY:"public-fixture"};
  const db="projects/pcbc-production/databases/pcbc-website-form-limits/documents";
  const path="https://firestore.googleapis.com/v1/"+db;
  let counter,assessed=0;
  const sent=[];
  const mock=async(url,options)=>{
    assert.equal(options.redirect,"error");
    if(url==="http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token")
      return Response.json({access_token:"synthetic",expires_in:3600},{headers:{"metadata-flavor":"Google"}});
    if(url==="https://api.resend.com/emails"){
      assert.equal(options.headers.Authorization,"Bearer offline");
      sent.push(JSON.parse(options.body));
      return Response.json({id:"only-an-offline-fixture"});
    }
    assert.equal(options.headers.Authorization,"Bearer synthetic");
    if(url===path+":commit"){
      const {writes:[{update,currentDocument}]}=JSON.parse(options.body);
      assert.equal(update.name.startsWith(db+"/contactAttempts/"),true);
      assert.deepEqual(currentDocument,counter?{updateTime:counter.updateTime}:{exists:false});
      assert.deepEqual(Object.keys(update.fields).sort(),["attempts","expiresAt"]);
      counter={...update,updateTime:"rev"+update.fields.attempts.integerValue};
      return Response.json({writeResults:[{updateTime:counter.updateTime}]});
    }
    if(url.startsWith(path+"/contactAttempts/")){
      assert.match(url.slice((path+"/contactAttempts/").length),/^[0-9a-f]{64}$/);
      return counter?Response.json(counter):new Response(null,{status:404});
    }
    assert.equal(url,"https://recaptchaenterprise.googleapis.com/v1/projects/pcbc-production/assessments");
    const {event}=JSON.parse(options.body);
    assert.equal(event.siteKey,env.RECAPTCHA_SITE_KEY);
    assert.equal(event.expectedAction,"contact");
    assessed++;
    return Response.json({tokenProperties:{valid:event.token!=="expired",hostname:event.token==="obsolete"?review:host,
      action:event.token==="wrong-action"?"other":"contact"},riskAnalysis:{score:event.token==="spam"?0.1:0.88}});
  };
  for(const patch of [{K_SERVICE:"phase7-form"},{CONTACT_MODE:"review-delivery"},{WEBSITE_ORIGIN:"https://"+review},{CONTACT_MODE:"review-delivery",WEBSITE_ORIGIN:"https://"+review},
    {CONTACT_MODE:undefined},{RECAPTCHA_SITE_KEY:""},{WEBSITE_ORIGIN:site+"/"},{WEBSITE_ORIGIN:site+".example.org"}])
    assert.throws(()=>delivery({...env,...patch},mock));
  const handler=delivery(env,mock),ip="192.0.2.1";
  const call=(method,headers={},token="ok")=>handler(new Request(formOrigin+"/api/contact",{method,
    headers:{origin:site,forwarded:"for="+ip+";proto=https","x-forwarded-proto":"https","x-forwarded-for":ip,
      "content-type":"application/json",...headers},...(method==="POST"?{body:JSON.stringify({...visitor,token})}:{})}));
  const ready=await call("GET");
  assert.deepEqual(await ready.json(),{code:"ready",siteKey:env.RECAPTCHA_SITE_KEY,mode});
  assert.equal(ready.headers.get("access-control-allow-origin"),site);
  assert.equal(ready.headers.get("cache-control"),"no-store");
  const preflight={"access-control-request-method":"POST","access-control-request-headers":"content-type"};
  assert.equal((await call("OPTIONS",preflight)).status,204);
  for(const origin of ["null","https://"+review,site+".test",site+"/","https://pcbc-web-review-562809889891.firebaseapp.com"]){
    assert.equal((await call("OPTIONS",{...preflight,origin})).status,403);
    assert.equal((await call("POST",{origin})).status,403);
  }
  assert.equal((await call("POST",{"x-forwarded-for":ip+", 192.0.2.5"})).status,403);
  assert.equal(counter,undefined);
  for(const token of ["expired","wrong-action","obsolete","spam"])assert.equal((await call("POST",{},token)).status,403);
  assert.deepEqual(sent,[]);
  assert.deepEqual(await (await call("POST")).json(),{code:"accepted"});
  assert.deepEqual(sent[0].to,["info@pillarcbc.org"]);
  assert.equal(sent[0].from,"website@pillarcbc.org");
  assert.equal(sent[0].reply_to,visitor.email);
  assert.deepEqual(Object.keys(sent[0]).sort(),["from","reply_to","subject","text","to"]);
  assert.equal((await call("POST")).status,429);
  assert.deepEqual([assessed,sent.length,counter.fields.attempts.integerValue],[5,1,"5"]);
});
