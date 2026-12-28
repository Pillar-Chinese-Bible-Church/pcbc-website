import test from "node:test";
import assert from "node:assert/strict";
import {directAddress,directForm,formOrigin} from "../google/form-ingress.mjs";
import {deliveryPolicy,contactPolicy} from "../google/review-headers.mjs";

const site="https://pillarcbc.org";
const endpoint=formOrigin+"/api/contact";
const ip="192.0.2.4";
const base={origin:site,"x-forwarded-for":ip,forwarded:'for="'+ip+'";proto=https',"x-forwarded-proto":"https"};
const call=(method,headers={},url=endpoint)=>new Request(url,{method,headers:{...base,...headers}});

test("direct Cloud Run transport needs a single matching address and no proxy chain",()=>{
  assert.equal(directAddress(new Headers(base)),ip);
  for(const value of ["2001:db8::3","::ffff:192.0.2.1"]){
    const headers=new Headers({...base,"x-forwarded-for":value,forwarded:'for="['+value+']";proto=https'});
    assert.equal(directAddress(headers),value);
  }
  for(const patch of [
    {"x-forwarded-for":"192.0.2.9, "+ip},{"x-forwarded-for":ip+", 192.0.2.9"},
    {forwarded:"for=192.0.2.9, for="+ip},{forwarded:"for="+ip+";for="+ip},
    {forwarded:"for=192.0.2.9"},{"x-real-ip":ip},{"fastly-client-ip":ip},
    {"x-forwarded-proto":"http"},{"x-forwarded-host":"pillarcbc.org"},{"x-firebase-hosting-channel":"live"},
    {"x-forwarded-for":""},{forwarded:""},{"x-forwarded-for":"bad",forwarded:"for=bad"},
  ]) assert.equal(directAddress(new Headers({...base,...patch})),undefined);
});

test("only canonical website JSON preflight passes, no credentials or backend call",async()=>{
  const guard=directForm(()=>assert.fail("preflight or rejected traffic reached handler"));
  const cors={"access-control-request-method":"POST","access-control-request-headers":"content-type"};
  const ok=await guard(call("OPTIONS",cors));
  assert.equal(ok.status,204);
  assert.equal(ok.headers.get("access-control-allow-origin"),site);
  assert.equal(ok.headers.get("access-control-allow-credentials"),null);
  assert.equal(ok.headers.get("access-control-allow-headers"),"Content-Type");
  for(const request of [call("OPTIONS"),call("OPTIONS",{...cors,"access-control-request-headers":"content-type,authorization"}),
    call("OPTIONS",{...cors,"access-control-request-method":"PUT"}),call("DELETE"),call("GET",{},endpoint+"?query"),
    call("POST",{},site+"/api/contact"),call("POST",{"x-forwarded-for":ip+", 192.0.2.12"})])
    assert.equal((await guard(request)).status,403);
  for(const origin of ["","null","https://www.pillarcbc.org",site+".example.test"]){
    const denied=await guard(call("POST",{origin}));
    assert.equal(denied.status,403);
    assert.equal(denied.headers.has("access-control-allow-origin"),false);
  }
});

test("validated POST preserves body and retry status, strips forwarding and cookie headers",async()=>{
  const guard=directForm(async(req,peer)=>{
    assert.equal(peer,ip);
    assert.equal(req.url,site+"/api/contact");
    assert.deepEqual([...req.headers.keys()],["content-type","origin"]);
    assert.deepEqual(await req.json(),{sample:true});
    return Response.json({code:"rate_limited"},{status:429,headers:{"Retry-After":"60"}});
  });
  const response=await guard(new Request(endpoint,{method:"POST",headers:{...base,cookie:"test","content-type":"application/json"},body:'{"sample":true}'}));
  assert.equal(response.status,429);
  assert.equal(response.headers.get("Retry-After"),"60");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"),site);
  assert.equal(response.headers.get("Cache-Control"),"no-store");
});

test("only production contact connect-src adds the exact delivery origin",()=>{
  assert.throws(()=>deliveryPolicy("https://other.run.app"));
  assert.ok(!contactPolicy.includes(formOrigin));
  const prod=deliveryPolicy(formOrigin);
  for(const value of [prod.contactPolicy,prod.documentHeaders["Content-Security-Policy"],prod.documentHeaders["Content-Security-Policy-Report-Only"]]){
    const changed=value.split("; ").filter(x=>x.includes(formOrigin));
    assert.equal(changed.length,1);
    assert.ok(changed[0].startsWith("connect-src ") && changed[0].endsWith(" "+formOrigin));
  }
});
