import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,dirname } from "node:path";
import { parseHTML } from "linkedom";
import { canonical,changes,describe,digest,verifyManifest } from "../google/release.mjs";
import { documentHeaders as live } from "../lib/security-headers.js";
import { documentHeaders,contactPolicy } from "../google/review-headers.mjs";
import { contactFingerprint } from "../google/contact-render.mjs";
import { directEndpoint, deliveryPolicy } from "../google/review-headers.mjs";
import { website } from "../google/reader.mjs";
import { localSource } from "../google/storage.mjs";
import { hosting } from "../google/hosting.mjs";

const languages=[["","zh-Hans"],["en/","en"],["zh-hant/","zh-Hant"]];
function fixture(t,key,mode="review-delivery") {
  const script=readFileSync("src/assets/contact.js");
  const policy=mode==="verify-only" ? contactPolicy : deliveryPolicy(directEndpoint).contactPolicy;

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
      <meta http-equiv="Content-Security-Policy" content="${policy}"></head>
      <body><form action="/api/contact" data-language="${lang}" data-contact-mode="${mode}" data-recaptcha-site-key="${key}"></form>
      <script src="/assets/contact.js?v=${digest(script).slice(0,16)}" defer></script></body></html>`);
  }
  put("assets/contact.js",script);
  for(const path of ["assets/bulletins.json","assets/sermon-weeks.json","images/giving-zelle.webp","sitemap.xml"]) put(path,"fixture");
  const files=describe(join(dir,"files"));
  const body={version:2,files,contentRevision:digest("public"),sourceSha:"a".repeat(40),rendererDigest:contactFingerprint(digest("code"),mode,key),eventEnds:{}};
  const releaseId=digest(canonical(body));
  writeFileSync(join(dir,"manifest.json"),canonical({...body,releaseId}));
  return {dir,releaseId,body};
}

test("renderer identity binds both mode and public key and rejects malformed settings",()=>{
  const fingerprint=(mode,key)=>contactFingerprint(digest("code"),mode,key);
  const prod=fingerprint("production","key");
  for(const key of ["",'" onload="bad','<script>',"wrong/key",undefined]) assert.throws(()=>fingerprint("production",key));
  assert.throws(()=>fingerprint("unknown","key"));
  assert.notEqual(fingerprint("production","other"),prod);
  assert.notEqual(fingerprint("verify-only","key"),prod);
  assert.notEqual(fingerprint("review-delivery","key"),prod);
});

test("only the form policy permits narrowly scoped Enterprise origins",()=>{
  const key="Content-Security-Policy";
  assert.doesNotMatch(live[key],/recaptcha|cloudflare|run\.app/);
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

test("direct review mode needs an explicit key and only changes the contact markup",async t=>{
  const key="test-site-key",env={CONTACT_MODE:"review-delivery",RECAPTCHA_SITE_KEY:key};
  const {dir,releaseId:next,body}=fixture(t,key);
  const direct=deliveryPolicy(directEndpoint),header="Content-Security-Policy";
  const manifest=verifyManifest(JSON.parse(readFileSync(join(dir,"manifest.json"))),next);
  assert.deepEqual(describe(join(dir,"files")),manifest.files);
  const previous=fixture(t,key,"verify-only");
  assert.deepEqual(changes(previous.body.files,body.files),{added:[],removed:[],
    changed:["contact/index.html","en/contact/index.html","zh-hant/contact/index.html"]});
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
  assert.equal((await get(env,"/")).headers.get(header),live[header]);
  assert.equal((await get(env,"/assets/contact.js?v=test")).headers.get("cache-control"),"no-store");
  const config={site:"pcbc-web-review-562809889891",reader:"phase7-site",contact:"phase7-form",env};
  assert.equal(hosting(config).headers[0].headers.find(h=>h.key===header).value,direct.documentHeaders[header]);
  assert.deepEqual(hosting(config).rewrites,hosting({...config,env:{RECAPTCHA_SITE_KEY:key}}).rewrites);
  assert.throws(()=>hosting({...config,env:{CONTACT_MODE:"review-delivery"}}));
  assert.throws(()=>website(localSource(dir),Date.now,{...env,CONTACT_MODE:"production"}));
  for(const mode of ["verify-only","production"]){
    const other=fixture(t,key,mode);
    assert.notEqual(other.releaseId,next);
    const html=readFileSync(join(other.dir,"files/contact/index.html"),"utf8");
    assert.equal(parseHTML(html).document.querySelector("form").dataset.contactMode,mode);
    if(mode==="verify-only"){
      const stillReadable=await website(localSource(other.dir),Date.now,env)(new Request("https://review.test/contact/"));
      assert.equal(stillReadable.status,200);
    }
  }
});
