import assert from "node:assert/strict";
import test from "node:test";
import { reviewAssessment } from "../google/assessment.mjs";
import { contact } from "../google/contact.mjs";

const host="pcbc-web-review-562809889891.web.app";
const key="mock-key";
const properties={valid:true,action:"contact",hostname:host};
function setup() {
  let result, checks=0, deliveries=0;
  const assessment=reviewAssessment(key,async (url,options)=>{
    checks++;
    assert.equal(url,"https://recaptchaenterprise.googleapis.com/v1/projects/pcbc-production/assessments");
    assert.deepEqual(JSON.parse(options.body),{event:{token:"test",siteKey:key,expectedAction:"contact"}});
    return result;
  });
  const handle=contact({host,assessment,apiKey:"fixture",trustedAddress:()=>"192.0.2.10",reserve:async()=>true,
    send:async (url,options)=>{
      assert.equal(url,"https://api.resend.com/emails");
      assert.deepEqual(JSON.parse(options.body).to,["info@pillarcbc.org"]);
      deliveries++;
      return Response.json({id:"captured"});
    }});
  const origin="https://"+host;
  return {
    check:()=>handle(new Request(origin+"/api/contact")),
    async submit(props=properties,score=0.9,status=200) {
      result=Response.json({tokenProperties:props,riskAnalysis:{score}},{status});
      return handle(new Request(origin+"/api/contact",{method:"POST",headers:{origin,"content-type":"application/json"},
        body:JSON.stringify({token:"test",name:"Fixture",email:"fixture@example.test",message:"A test message",topic:"other"})}));
    },
    count:()=>[checks,deliveries],
  };
}
test("only submissions cause assessments and only verified review tokens reach the simulated sender",async()=>{
  const form=setup();
  assert.deepEqual(await (await form.check()).json(),{code:"ready",siteKey:key});
  assert.deepEqual(form.count(),[0,0]);
  for(const bad of [{valid:false},{hostname:"pillarcbc.org"},{action:"unrelated"}])
    assert.equal((await form.submit({...properties,...bad})).status,403);
  for(const score of [0,0.4,"0.9",1.5,null]) assert.equal((await form.submit(properties,score)).status,403);
  assert.equal((await form.submit(properties,0.9,429)).status,503);
  assert.deepEqual(form.count(),[9,0]);
  assert.equal((await form.submit(properties,0.5)).status,200);
  assert.deepEqual(form.count(),[10,1]);
});

import { verifyOnly } from "../google/review-assessment.mjs";
test("verification-only service rejects visitor fields and forged origins and has no delivery response",async()=>{
  let n=0;
  const service=verifyOnly({siteKey:key,verify:async()=>{n++;return Response.json({success:true});}});
  const url="https://test.run.app/api/contact";
  assert.equal((await (await service(new Request(url))).json()).mode,"verify-only");
  const post=(body,origin="https://"+host)=>service(new Request(url,{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(body)}));
  assert.equal((await post({token:"test",message:"unexpected"})).status,400);
  assert.equal((await post({token:"test"},"https://example.test")).status,403);
  assert.equal(n,0);
  for(let i=0;i<5;i++) assert.equal((await (await post({token:"test"})).json()).code,"verified");
  assert.equal((await post({token:"test"})).status,429);
  assert.equal(n,5);
});
