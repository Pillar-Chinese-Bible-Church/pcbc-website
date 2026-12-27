import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,dirname } from "node:path";
import { parseHTML } from "linkedom";
import { canonical,changes,describe,digest,verifyManifest } from "../google/release.mjs";
import { documentHeaders as live } from "../lib/security-headers.js";
import { documentHeaders,contactPolicy } from "../google/review-headers.mjs";
import { reviewDeliveryContact, productionContact, reviewContact } from "../google/review-contact.mjs";
import { directEndpoint, deliveryPolicy } from "../google/review-headers.mjs";
import { website } from "../google/reader.mjs";
import { localSource } from "../google/storage.mjs";
import { hosting } from "../google/hosting.mjs";

const languages=[["","zh-Hans"],["en/","en"],["zh-hant/","zh-Hant"]];
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),"pcbc-review-form-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const put=(name,value)=>{
    const path=join(dir,"files",name);
    mkdirSync(dirname(path),{recursive:true});
    writeFileSync(path,value);
  };
  for (const [prefix,lang] of languages) {
    put(prefix+"index.html","<p>Home</p>");
    put(prefix+"contact/index.html",`<!doctype html><html><head><meta charset="utf-8">
      <link rel="preconnect" href="https://challenges.cloudflare.com"></head>
      <body><form action="/api/contact" data-language="${lang}" data-verification="Cloudflare">
      <div id="contact-verification"></div></form>
      <script src="/assets/contact.js?v=0000000000000000" defer></script></body></html>`);
  }
  for(const path of ["assets/contact.js","assets/bulletins.json","assets/sermon-weeks.json","images/giving-zelle.webp","sitemap.xml"]) put(path,"fixture");
  const files=describe(join(dir,"files"));
  const body={version:2,files,contentRevision:digest("public"),sourceSha:"a".repeat(40),rendererDigest:digest("code"),eventEnds:{}};
  const releaseId=digest(canonical(body));
  writeFileSync(join(dir,"manifest.json"),canonical({...body,releaseId}));
  return {dir,releaseId,body};
}

test("Enterprise config changes only the Google contact pages, script and release identity",t=>{
  const {dir,releaseId,body}=fixture(t);
  const key="public-fixture-score-key";
  const next=reviewContact(dir,releaseId,key);
  const result=verifyManifest(JSON.parse(readFileSync(join(dir,"manifest.json"))),next);
  assert.notEqual(result.rendererDigest,body.rendererDigest);
  assert.notEqual(next,releaseId);
  assert.equal(result.contentRevision,body.contentRevision);
  assert.deepEqual(describe(join(dir,"files")),result.files);
  const diff=changes(body.files,result.files);
  assert.deepEqual(diff,{added:[],removed:[],changed:["assets/contact.js","contact/index.html","en/contact/index.html","zh-hant/contact/index.html"]});
  for (const [prefix] of languages) {
    const html=readFileSync(join(dir,"files",prefix+"contact/index.html"),"utf8");
    const {document}=parseHTML(html);
    assert.equal(document.querySelector("form").dataset.recaptchaSiteKey,key);
    assert.equal(document.querySelector("meta[http-equiv]").getAttribute("content"),contactPolicy);
    assert.equal(document.querySelector("script").getAttribute("src"),"/assets/contact.js?v="+result.files["assets/contact.js"].sha256.slice(0,16));
    assert.doesNotMatch(html,/turnstile|cloudflare/i);
  }
  assert.match(readFileSync("src/assets/contact.js","utf8"),/challenges\.cloudflare\.com\/turnstile/);
  assert.doesNotMatch(readFileSync(join(dir,"files/assets/contact.js"),"utf8"),/turnstile|cloudflare/i);
  const other=fixture(t);
  assert.notEqual(reviewContact(other.dir,other.releaseId,"other-public-key"),next);
});

test("invalid configuration, unverified pins and tampered files are rejected",t=>{
  const {dir,releaseId}=fixture(t);
  for(const key of ["",'" onload="bad','<script>',"wrong/key",undefined]) assert.throws(()=>reviewContact(dir,releaseId,key));
  assert.throws(()=>reviewContact(dir,"b".repeat(64),"public"));
  writeFileSync(join(dir,"files/contact/index.html"),"wrong");
  assert.throws(()=>reviewContact(dir,releaseId,"public"));
});

test("review Hosting and contact meta allow scoped Enterprise origins while live retains Turnstile",()=>{
  const key="Content-Security-Policy-Report-Only";
  assert.match(live[key],/challenges\.cloudflare\.com/);
  assert.doesNotMatch(live[key],/recaptcha/);
  for (const rules of [documentHeaders[key],contactPolicy]) {
    assert.match(rules,/script-src 'self' https:\/\/www.google.com\/recaptcha\/ https:\/\/www.gstatic.com\/recaptcha\//);
    assert.match(rules,/frame-src https:\/\/www.google.com\/recaptcha\/ https:\/\/recaptcha.google.com\/recaptcha\//);
    assert.match(rules,/connect-src 'self' https:\/\/www.google.com\/recaptcha\//);
    assert.doesNotMatch(rules,/cloudflare|unsafe-eval|\*\.google/);
  }
  const config=recaptcha=>hosting({site:"pcbc-web-review-562809889891",reader:"phase7-site",contact:"phase7-form",recaptcha});
  const policy=config=>config.headers[0].headers.find(h=>h.key===key).value;
  assert.equal(policy(config(true)),documentHeaders[key]);
  assert.equal(policy(config(false)),live[key]);
  assert.deepEqual(config(true).rewrites,config(false).rewrites);
});

test("direct review mode needs an explicit key and only changes the contact markup and script",async t=>{
  const key="test-site-key",env={CONTACT_MODE:"review-delivery",RECAPTCHA_SITE_KEY:key};
  const {dir,releaseId,body}=fixture(t);
  const next=reviewDeliveryContact(dir,releaseId,key);
  const direct=deliveryPolicy(directEndpoint),header="Content-Security-Policy-Report-Only";
  const manifest=verifyManifest(JSON.parse(readFileSync(join(dir,"manifest.json"))),next);
  assert.deepEqual(describe(join(dir,"files")),manifest.files);
  assert.deepEqual(changes(body.files,manifest.files),{added:[],removed:[],
    changed:["assets/contact.js","contact/index.html","en/contact/index.html","zh-hant/contact/index.html"]});
  const get=(config,path)=>website(localSource(dir),Date.now,config)(new Request("https://review.test"+path));
  for(const [prefix,lang] of languages){
    const path="/"+prefix+"contact/";
    const res=await get(env,path);
    assert.equal(res.status,200);
    assert.equal(res.headers.get("cache-control"),"no-store");
    assert.equal(res.headers.get("x-pcbc-release"),next);
    assert.equal(res.headers.get(header),direct.documentHeaders[header]);
    assert.match(res.headers.get("x-robots-tag"),/noindex/);
    const {document}=parseHTML(await res.text());
    const form=document.querySelector("form");
    assert.equal(form.dataset.language,lang);
    assert.equal(form.dataset.contactMode,"review-delivery");
    assert.equal(form.dataset.recaptchaSiteKey,key);
    assert.equal(document.querySelector("meta[http-equiv]").getAttribute("content"),direct.contactPolicy);
    assert.ok(direct.contactPolicy.includes("form-action 'none'"));
    for(const stale of [{},{RECAPTCHA_SITE_KEY:key},{...env,RECAPTCHA_SITE_KEY:"wrong"}]){
      const closed=await get(stale,path);
      assert.equal(closed.status,503);
      assert.equal(closed.headers.get("cache-control"),"no-store");
    }
  }
  assert.equal((await get(env,"/")).headers.get(header),documentHeaders[header]);
  assert.equal((await get(env,"/assets/contact.js?v=test")).headers.get("cache-control"),"no-store");
  const config={site:"pcbc-web-review-562809889891",reader:"phase7-site",contact:"phase7-form",env};
  assert.equal(hosting(config).headers[0].headers.find(h=>h.key===header).value,direct.documentHeaders[header]);
  assert.deepEqual(hosting(config).rewrites,hosting({...config,env:{RECAPTCHA_SITE_KEY:key}}).rewrites);
  assert.throws(()=>hosting({...config,env:{CONTACT_MODE:"review-delivery"}}));
  assert.throws(()=>website(localSource(dir),Date.now,{...env,CONTACT_MODE:"production"}));
  for(const [render,mode] of [[reviewContact,"verify-only"],[productionContact,"production"]]){
    const other=fixture(t);
    assert.notEqual(render(other.dir,other.releaseId,key),next);
    const html=readFileSync(join(other.dir,"files/contact/index.html"),"utf8");
    assert.equal(parseHTML(html).document.querySelector("form").dataset.contactMode,mode);
    if(mode==="verify-only"){
      const stillReadable=await website(localSource(other.dir),Date.now,env)(new Request("https://review.test/contact/"));
      assert.equal(stillReadable.status,200);
    }
  }
});
