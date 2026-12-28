import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { setImmediate } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { verifyOnly } from "../google/review-assessment.mjs";
import { websiteForm } from "../google/website-form.mjs";
import { directForm,formOrigin } from "../google/form-ingress.mjs";

const script=readFileSync(new URL("../google/review-contact.js",import.meta.url),"utf8");
const review="https://pcbc-web-review-562809889891.web.app";
const live="https://pillarcbc.org";
const siteKey="test-key";

// Execute the staged frontend against the actual handlers. No network transport.
async function page(origin, language, handle, mode=origin===live?"production":"verify-only") {
  const {document,window:{Event}}=parseHTML(`<html><body>
    <form id="contact-form" action="/api/contact" data-language="${language}" data-contact-mode="${mode}" data-recaptcha-site-key="${siteKey}"
       data-success="success" data-unavailable="unavailable" data-verification="ready">
      <select id="contact-topic"><option value="visit">Visit</option></select>
      <textarea id="contact-message"></textarea><span id="message-count"></span>
      <button type="submit" disabled>Send</button>
    </form><button id="contact-retry"></button><div id="contact-status"></div>
  </body></html>`);
  const form=document.querySelector("form"), button=form.querySelector("button");
  const posts=[];
  let reads=0, resets=0, tokens=0;
  form.reportValidity=()=>true;
  form.reset=()=>resets++;
  const window={location:{origin,search:""},setTimeout,clearTimeout,
    grecaptcha:{enterprise:{ready:fn=>fn(),execute:async()=>{ tokens++;return "fixture-token"; }}}};
  runInNewContext(script,{
    window,document,URL,URLSearchParams,AbortSignal,
    FormData:class {
      constructor(){reads++;}
      get(key){return {name:"Example",email:"example@example.test",topic:"visit",message:"Fictional example only.",website:""}[key];}
    },
    fetch:async(path,init)=>{
      assert.equal(path,mode!=="verify-only" ? formOrigin+"/api/contact" : "/api/contact");
      assert.equal(init.credentials,"omit");
      assert.equal(init.redirect,"error");
      assert.equal(init.cache,"no-store");
      if(init.method==="POST") posts.push(JSON.parse(init.body));
      const edge=mode!=="verify-only" ? {"x-forwarded-for":"192.0.2.1","x-forwarded-proto":"https",forwarded:"for=192.0.2.1;proto=https"} : {};
      return handle(new Request(new URL(path,origin),{...init,headers:{...init.headers,...edge,origin}}));
    },
  });
  await setImmediate();
  const enabled=!button.disabled;
  form.dispatchEvent(new Event("submit",{cancelable:true}));
  await setImmediate();
  return {enabled,reads,resets,tokens,posts,status:document.querySelector("#contact-status").textContent};
}

test("a missing or mismatched host, mode or key cannot enable submission",async()=>{
  for(const [origin,mode,key] of [
    [review,"production",siteKey],[live,"verify-only",siteKey],[review,undefined,siteKey],
    [live,undefined,siteKey],[live,"production","wrong"],[live,"production",undefined],
    ["https://other.test","production",siteKey],
  ]) {
    const result=await page(origin,"en",()=>Response.json({code:"ready",mode,siteKey:key}));
    assert.deepEqual(result,{enabled:false,reads:0,resets:0,tokens:0,posts:[],status:"unavailable"});
  }
});

for(const language of ["en","zh-Hans","zh-Hant"]) {
  test(language+" review passes only the token without reading visitor fields",async()=>{
    const handler=verifyOnly({siteKey,verify:async token=>Response.json({success:token==="fixture-token"})});
    const result=await page(review,language,handler);
    assert.equal(result.enabled,true);
    assert.equal(result.reads,0);
    assert.deepEqual(result.posts,[{token:"fixture-token"}]);
    assert.match(result.status,/No message was sent|未发送留言|未傳送留言/);
  });
  for (const [origin,mode] of [[live,"production"],[review,"review-delivery"]])
  test(language+" "+mode+" frontend reaches the fixed recipient through a simulated transport",async()=>{
    const captured=[];
    const handler=websiteForm({mode,siteKey,salt:"mock".repeat(10),apiKey:"test-only",
      trustedAddress:ip=>ip,counters:{read:async()=>undefined,replace:async()=>true},
      google:async()=>Response.json({tokenProperties:{hostname:new URL(origin).hostname,valid:true,action:"contact"},riskAnalysis:{score:0.9}}),
      deliver:async(url,options)=>{captured.push(JSON.parse(options.body));return Response.json({id:"mock"});},
    });
    const result=await page(origin,language,directForm(handler,mode),mode);
    assert.equal(result.reads,1);
    assert.deepEqual(result.posts,[{name:"Example",email:"example@example.test",topic:"visit",message:"Fictional example only.",
      website:"",regarding:"",language,token:"fixture-token"}]);
    assert.equal(result.status,"success");
    assert.equal(result.resets,1);
    assert.equal(captured.length,1);
    assert.deepEqual(captured[0].to,["info@pillarcbc.org"]);
    assert.ok(captured[0].text.includes("Language: "+language));
  });
}

test("direct pages never collect fields with stale verification-only config or a wrong delivery origin",async()=>{
  for(const [origin,mode,ready,key] of [
    [review,"review-delivery","verify-only",siteKey],[review,"review-delivery","production",siteKey],
    [review,"review-delivery","review-delivery","other"],[live,"review-delivery","review-delivery",siteKey],
    [review,"production","production",siteKey],[review,"","review-delivery",siteKey],
    [review,"verify-only","review-delivery",siteKey],["https://other.test","review-delivery","review-delivery",siteKey],
  ]){
    const result=await page(origin,"en",()=>Response.json({code:"ready",siteKey:key,mode:ready}),mode);
    assert.deepEqual(result,{enabled:false,reads:0,resets:0,tokens:0,posts:[],status:"unavailable"});
  }
});

test("topic follows language links and pending delivery locks only the submitted controls",async()=>{
  const {document,window:{Event}}=parseHTML(`<html><body>
    <a data-lang href="/en/contact/?lang=en">EN</a>
    <form id="contact-form" action="/api/contact" data-language="en" data-contact-mode="production"
        data-recaptcha-site-key="${siteKey}" data-success="sent" data-error="try later">
      <select id="contact-topic"><option value="">Choose</option>
        <option value="visit" selected>Visit</option><option value="other">Other</option></select>
      <textarea id="contact-message">An example message.</textarea><input disabled>
      <span id="message-count"></span><button type="submit" disabled>Send</button>
    </form><button id="contact-retry"></button><div id="contact-status"></div>
  </body></html>`);
  const link=document.querySelector("a"),form=document.querySelector("form"),topic=form.querySelector("select");
  const message=form.querySelector("textarea"),button=form.querySelector("button");
  link.href=live+link.href;
  form.reportValidity=()=>true;
  form.reset=()=>{message.value="";topic.options[0].selected=true;};
  const submit=()=>form.dispatchEvent(new Event("submit",{cancelable:true}));
  let finish,posts=0;
  const window={location:{origin:live,search:"?regarding=Sunday"},setTimeout,clearTimeout,
    grecaptcha:{enterprise:{ready:fn=>fn(),execute:()=>new Promise(resolve=>{finish=resolve;})}}};
  const context=document.createElement("div");
  context.className="contact-context";
  context.id="contact-context";
  document.body.appendChild(context);
  runInNewContext(script,{window,document,URL,URLSearchParams,AbortSignal,
    FormData:class {
      constructor(){assert.ok(!topic.disabled && !message.disabled);}
      get(name){return name==="message"?message.value:topic.value;}
    },
    fetch:async(_,options)=>{
      if(options.method!=="POST")return Response.json({siteKey,mode:"production",code:"ready"});
      assert.ok(topic.disabled && message.disabled);
      assert.equal(JSON.parse(options.body).topic,"other");
      return (++posts===1 ? Response.json({code:"unavailable"},{status:503}):Response.json({code:"accepted"}));
    },
  });
  await setImmediate();
  topic.options[2].selected=true;
  topic.dispatchEvent(new Event("change"));
  assert.equal(link.href,live+"/en/contact/?lang=en&topic=other&regarding=Sunday");
  submit();submit();
  assert.ok(button.disabled && message.disabled && topic.disabled);
  finish("token");
  await setImmediate();
  assert.equal(posts,1);
  assert.equal(message.value,"An example message.");
  assert.ok(!button.disabled && !message.disabled && !topic.disabled);
  submit();
  finish("fresh-token");
  await setImmediate();
  assert.equal(posts,2);
  assert.equal(message.value,"");
  assert.ok(!button.disabled && !message.disabled && !topic.disabled);
  assert.ok(form.querySelector("input").disabled);
  assert.equal(document.querySelector("#contact-status").textContent,"sent");
  assert.equal(link.href,live+"/en/contact/?lang=en&regarding=Sunday");
});
