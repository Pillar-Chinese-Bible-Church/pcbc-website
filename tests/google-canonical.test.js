import test from "node:test";
import assert from "node:assert/strict";
import { join,dirname } from "node:path";
import { existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,symlinkSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { canonical,changes,describe,digest } from "../google/release.mjs";
import { apex,freeze,inspect,locales,publicRobots } from "../google/canonical.mjs";
import { canonicalReader } from "../google/canonical-reader.mjs";
import { canonicalHosting,writeCanonicalHosting } from "../google/canonical-hosting.mjs";
import { directEndpoint, deliveryPolicy } from "../google/review-headers.mjs";
import { website,captions } from "../google/reader.mjs";
import { localSource } from "../google/storage.mjs";

const site="pcbc-web-live-562809889891",reader="pcbc-website-live";
const key="fixture-canonical",reviewKey="fixture-review";
const browser=readFileSync("src/assets/contact.js");
const version=digest(browser).slice(0,16);
const meta=deliveryPolicy(directEndpoint).contactPolicy;
const source="a".repeat(40),content=digest("content");
const oldCover="images/bulletin-"+digest("cover")+".jpg";
const poster="images/event-example-"+digest("poster").slice(0,16)+".jpg";
const read=(dir,path)=>readFileSync(join(dir,path),"utf8");
const at=()=>Date.parse("2026-12-27T19:00:00Z");
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),"canonical-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const input=join(dir,"review"),out=join(dir,"canonical");
  const put=(name,value)=>{
    const file=join(input,"files",name);
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,value);
  };
  for(const [prefix,lang] of locales)for(const slug of ["","contact/","404.html","bulletin/","sermons/"]){
    const page=prefix+slug,url=apex+"/"+page;
    const links=locales.map(([p,k])=>'<link rel="alternate" hreflang="'+k+'" href="'+apex+'/'+p+slug+'">').join("");
    const form=slug==="contact/";
    put(page+(page.endsWith(".html")?"":"index.html"),`<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
      <link rel="canonical" href="${url}"><meta property="og:url" content="${url}">${links}
      ${form?`<meta http-equiv="Content-Security-Policy" content="${meta}">`:""}
      ${slug==="404.html"?'<meta name="robots" content="noindex">':""}</head>
      <body>${form?`<form id="contact-form" action="/api/contact" data-language="${lang}" data-contact-mode="review-delivery" data-recaptcha-site-key="${reviewKey}">
      </form><script src="/assets/contact.js?v=${version}" defer></script>
      <a href="mailto:info@pillarcbc.org">Email</a>`:"Page"}</body></html>`);
  }
  put("sitemap.xml",'<urlset><url><loc>'+apex+'/</loc></url></urlset>');
  put("robots.txt",publicRobots);
  put("assets/sermon-weeks.json",JSON.stringify({version:1,weeks:["2026-12-20"],dates:["2026-12-27"]}));
  put("assets/bulletins.json",JSON.stringify({version:1,preview:false,dates:["2026-12-27"]}));
  put("assets/contact.js",browser);
  for(const f of ["assets/site.css","images/giving-zelle.webp"])put(f,"fixture");
  put(oldCover,"cover"); put(poster,"poster");
  const body={version:2,sourceSha:source,contentRevision:content,rendererDigest:digest("renderer"),
    eventEnds:{},files:describe(join(input,"files"))};
  const initial=digest(canonical(body));
  writeFileSync(join(input,"manifest.json"),canonical({...body,releaseId:initial}));
  const pin=initial;
  return {dir,args:{input,out,pin,source,content}};
}
function prepared(t){
  const {dir,args}=fixture(t);
  const release=freeze(args,key);
  const env={RELEASE_DIR:args.out,RELEASE_ID:release.releaseId,RECAPTCHA_SITE_KEY:key};
  const handle=canonicalReader(env,at);
  const get=(path,origin=apex,init)=>handle(new Request(origin+path,init));
  return {dir,args,release,env,get};
}

test("immutable conversion binds source and content, changes only three forms and preserves issued media",async t=>{
  const {args,release,get}=prepared(t);
  const before=inspect(args.input,args.pin,"review-delivery").manifest;
  const after=inspect(args.out,release.releaseId,"production",key).manifest;
  assert.notEqual(after.releaseId,before.releaseId);
  assert.equal(after.contentRevision,before.contentRevision);
  assert.equal(after.sourceSha,before.sourceSha);
  assert.deepEqual(changes(before.files,after.files),{added:[],removed:[],changed:["contact/index.html","en/contact/index.html","zh-hant/contact/index.html"]});
  assert.equal(freeze({...args,out:args.out+"-again"},key).releaseId,release.releaseId);
  assert.equal(await (await get("/"+oldCover)).text(),"cover");
  assert.equal(await (await get("/"+poster)).text(),"poster");
  for(const [prefix] of locales){
    const response=await get("/"+prefix+"contact/");
    assert.equal(response.status,200);
    assert.equal(response.headers.get("x-robots-tag"),null);
    assert.equal(response.headers.get("cache-control"),"no-store");
    assert.ok(response.headers.get("content-security-policy").includes(directEndpoint));
    const html=await response.text();
    assert.ok(html.includes('data-contact-mode="production" data-recaptcha-site-key="'+key+'"'));
    assert.doesNotMatch(html,/fixture-review|review-delivery|cloudflare/i);
  }
  const review=website(localSource(args.input),at,{CONTACT_MODE:"review-delivery",RECAPTCHA_SITE_KEY:reviewKey});
  const old=await review(new Request("https://review.test/assets/release.json"));
  assert.equal((await old.json()).releaseId,args.pin);
  assert.ok(old.headers.has("x-robots-tag"));
});

test("apex v1 live marker, indexable SEO, weekly redirects, captions and query-preserving www redirect",async t=>{
  const {get,release}=prepared(t);
  const response=await get("/assets/release.json?check=123");
  assert.equal(response.status,200);
  assert.equal(response.headers.get("cache-control"),"no-store");
  assert.equal(response.headers.get("x-pcbc-release"),release.releaseId);
  assert.match(response.headers.get("content-type"),/^application\/json/);
  const proof=await response.text();
  assert.ok(Buffer.byteLength(proof)<2048);
  assert.deepEqual(JSON.parse(proof),{version:1,branch:"live",revision:source});
  assert.equal(await (await get("/assets/release.json",apex,{method:"HEAD"})).text(),"");
  assert.equal(await (await get("/robots.txt")).text(),publicRobots);
  for(const path of ["/","/zh-hant/","/en/","/sermons/","/sitemap.xml"]){
    const r=await get(path);
    assert.equal(r.status,200);
    assert.equal(r.headers.has("x-robots-tag"),false);
    assert.doesNotMatch(r.headers.get("content-security-policy"),/cloudflare|recaptcha|run\.app/i);
  }
  assert.equal((await get("/en/bulletin/")).headers.get("location"),"/en/sermons/2026-12-27/bulletin/");
  assert.equal((await get("/captions/")).headers.get("location"),captions);
  const www=await get("/en/contact/?topic=visit&regarding=A%20B","https://www.pillarcbc.org");
  assert.equal(www.status,301);
  assert.equal(www.headers.get("location"),apex+"/en/contact/?topic=visit&regarding=A%20B");
  assert.equal((await get("/missing/")).status,404);
  assert.match((await get("/404")).headers.get("x-robots-tag"),/noindex/);
  assert.equal((await get("/api/contact")).status,404);
  assert.equal((await get("/api/contact",apex,{method:"POST"})).status,405);
});

test("alternate Hosting domains are noindex, unknown hosts and forwarded authority are rejected",async t=>{
  const {get}=prepared(t);
  const headers={"x-forwarded-host":"pillarcbc.org",forwarded:"host=pillarcbc.org"};
  for(const domain of ["web.app","firebaseapp.com"]){
    const host="https://"+site+"."+domain;
    const response=await get("/",host,{headers});
    assert.equal(response.status,200);
    assert.match(response.headers.get("x-robots-tag"),/noindex/);
    assert.match(await (await get("/robots.txt",host)).text(),/Disallow: \//);
  }
  for(const host of ["https://reader.run.app","https://pillarcbc.org.example.org","https://pillarcbc.org:8081"]){
    const response=await get("/",host,{headers});
    assert.equal(response.status,404);
    assert.match(response.headers.get("x-robots-tag"),/noindex/);
  }
});

test("no snapshot drift, key reuse, mixed sources, mutable reader or unsafe paths",t=>{
  const {args,env}=prepared(t);
  const out=args.out+"-next";
  for(const changed of [{pin:"b".repeat(64)},{source:"b".repeat(40)},{content:digest("other")},{out:args.out},{out:join(args.input,"test")}]){
    assert.throws(()=>freeze({...args,out,...changed},key));
  }
  for(const bad of ["",reviewKey,"bad/key",undefined])assert.throws(()=>freeze({...args,out},bad));
  for(const change of [{RELEASE_ID:args.pin},{RECAPTCHA_SITE_KEY:reviewKey},{WEBSITE_DATABASE:"pcbc-website"},
    {WEBSITE_BUCKET:"fake"},{RESEND_API_KEY:"dummy"},{CONTACT_MODE:"review-delivery"}])
    assert.throws(()=>canonicalReader({...env,...change}));
  writeFileSync(join(args.input,"files",poster),"tamper");
  assert.throws(()=>freeze({...args,out},key));
  assert.ok(!existsSync(out));
  symlinkSync(join(args.input,"manifest.json"),join(args.out,"files/link"));
  assert.throws(()=>canonicalReader(env));
});

test("strict production target and independent emergency release omit form rewrites and credentials",t=>{
  const {dir,args,release}=prepared(t);
  const cfg={site,reader,out:join(dir,"hosting")};
  for(const wrong of [{site:"pcbc-web-review-562809889891"},{reader:"phase7-site"},{site:"contacts"}])
    assert.throws(()=>canonicalHosting({...cfg,...wrong}));
  writeCanonicalHosting(cfg);
  const config=JSON.parse(read(cfg.out,"firebase.json")).hosting[0];
  assert.equal(config.target,"pcbc-live");
  assert.deepEqual(config.rewrites,[{source:"**",run:{serviceId:reader,region:"us-west1"}}]);
  assert.doesNotMatch(JSON.stringify(config),/noindex|phase7-form|Content-Security-Policy/);
  assert.deepEqual(JSON.parse(read(cfg.out,".firebaserc")).targets["pcbc-production"].hosting["pcbc-live"],[site]);
  assert.deepEqual(readdirSync(join(cfg.out,"public")),[".gitkeep"]);
  const out=join(dir,"fallback");
  writeCanonicalHosting({...cfg,out,emergency:args.out,pin:release.releaseId},key);
  const emergency=JSON.parse(read(out,"firebase.json")).hosting[0];
  assert.deepEqual(emergency.rewrites,[]);
  assert.match(JSON.stringify(emergency),/noindex/);
  assert.match(JSON.stringify(emergency),/Content-Security-Policy/);
  assert.doesNotMatch(JSON.stringify(emergency),/recaptcha|run\.app/);
  for(const [prefix] of locales){
    const html=read(out,"public/"+prefix+"index.html");
    assert.doesNotMatch(html,/<form|<script|data-contact-mode/);
    assert.match(html,/mailto:/);
  }
});

test("canonical Docker target includes only the pinned manifest and public subtree from its cache",()=>{
  const rules=readFileSync("Dockerfile.google.dockerignore","utf8").split(/\r?\n/).filter(Boolean);
  assert.equal(rules[0],"**");
  assert.deepEqual(rules.filter(r=>r.startsWith("!.cache/")&&!r.startsWith("!.cache/benchmark/")),
    ["!.cache/canonical/manifest.json","!.cache/canonical/files/**"]);
  const docker=readFileSync("Dockerfile.google","utf8").split("FROM reader AS canonical\n")[1];
  assert.ok(docker.includes("COPY .cache/canonical/manifest.json /published/manifest.json"));
  assert.ok(docker.includes("COPY .cache/canonical/files/ /published/files/"));
  assert.ok(docker.includes("RUN node google/canonical-reader.mjs --verify-only"));
  assert.doesNotMatch(docker,/COPY (?:\. |\.cache\/canonical\/ )|RESEND|LIMITER_SALT/);
});

test("Hosting rewrite with Cloud Run authority uses fixed SEO destinations and denies ambiguous forwarding",async t=>{
  const {get}=prepared(t);
  const host="https://pcbc-website-live-562809889891.us-west1.run.app";
  const headers={"x-forwarded-host":"pillarcbc.org","x-forwarded-proto":"https","x-forwarded-for":"192.0.2.5, 192.0.2.6"};
  assert.equal((await get("/",host)).status,404);
  assert.equal((await get("/",host,{headers})).headers.has("x-robots-tag"),false);
  assert.equal(await (await get("/robots.txt",host,{headers})).text(),publicRobots);
  const www=await get("/en/?topic=visit",host,{headers:{...headers,"x-forwarded-host":"www.pillarcbc.org"}});
  assert.equal(www.headers.get("location"),apex+"/en/?topic=visit");
  const alias=await get("/",host,{headers:{...headers,"x-forwarded-host":site+".web.app"}});
  assert.equal(alias.status,200);
  assert.match(alias.headers.get("x-robots-tag"),/noindex/);
  for(const extra of [{"x-forwarded-host":"pcbc-web-live-562809889891.web.app, pillarcbc.org"},
    {"x-forwarded-host":"evil.test"},{"x-forwarded-for":"192.0.2.5"},{"x-forwarded-for":"a, b"},
    {"x-forwarded-for":"192.0.2.5,192.0.2.6,192.0.2.7"},{"x-forwarded-proto":"http"}])
    assert.equal((await get("/",host,{headers:{...headers,...extra}})).status,404);
});

const activeEnv={CONTACT_MODE:"production",WEBSITE_ORIGIN:apex,RECAPTCHA_SITE_KEY:key,
  WEBSITE_DATABASE:"pcbc-website",WEBSITE_BUCKET:"pcbc-production-published-562809889891"};

test("active reader takes a single pointer snapshot, verifies its metadata and refuses a review bundle",async t=>{
  const {activeReader}=await import("../google/canonical-active.mjs");
  const {args,release}=prepared(t);
  const values=new Map([args.input,args.out].map(dir=>{
    const manifest=JSON.parse(read(dir,"manifest.json"));
    return [manifest.releaseId,{dir,manifest}];
  }));
  let pin=release.releaseId,reads=0,mismatch=false,damage="",switchDuringRead=false;
  const mock=async (url,opts)=>{
    assert.equal(opts.method??"GET","GET");
    if(url.startsWith("http://metadata.google.internal/"))
      return Response.json({access_token:"test-only",expires_in:3600},{headers:{"Metadata-Flavor":"Google"}});
    assert.equal(opts.headers.Authorization,"Bearer test-only");
    if(url.endsWith("/documents/website/active")){
      reads++;
      if(!pin)return new Response(null,{status:503});
      const {manifest}=values.get(pin);
      const fields=Object.fromEntries(["sourceSha","releaseId","contentRevision","rendererDigest"].map(name=>
        [name,{stringValue:manifest[name]}]));
      if(mismatch)fields.sourceSha.stringValue="b".repeat(40);
      return Response.json({fields});
    }
    const [,id,path]=decodeURIComponent(url).match(/\/o\/releases\/([a-f0-9]{64})\/(.+)\?alt=media$/);
    if(switchDuringRead)pin=args.pin;
    return new Response(damage===path?"corrupt":readFileSync(join(values.get(id).dir,path)));
  };
  const request=(reader,path="/assets/release.json?check=active")=>reader(new Request(apex+path));
  const handle=activeReader(activeEnv,mock,at);
  switchDuringRead=true;
  const page=await request(handle,"/en/bulletin/");
  assert.equal(page.headers.get("location"),"/en/sermons/2026-12-27/bulletin/");
  assert.equal(reads,1);
  switchDuringRead=false;
  assert.equal(pin,args.pin);
  const unavailable=async reader=>{
    const response=await request(reader);
    assert.equal(response.status,503);
    assert.equal(response.headers.get("cache-control"),"no-store");
    assert.match(response.headers.get("x-robots-tag"),/noindex/);
    assert.equal(await response.text(),"");
  };
  await unavailable(handle);
  pin=release.releaseId;
  const proof=await request(handle);
  assert.deepEqual(await proof.json(),{version:1,revision:source,branch:"live"});
  assert.equal(proof.headers.get("x-pcbc-release"),pin);
  assert.equal(reads,3);
  mismatch=true;await unavailable(handle);
  mismatch=false;
  await unavailable(activeReader({...activeEnv,RECAPTCHA_SITE_KEY:reviewKey},mock,at));
  for(damage of ["manifest.json","files/assets/contact.js","files/zh-hant/contact/index.html"])
    await unavailable(activeReader(activeEnv,mock,at));
  damage="";
  pin=null;await unavailable(handle);
  pin=release.releaseId;
  assert.equal((await request(handle,"/en/")).status,200);
});

test("active image rejects mixed credentials and cannot load a bundled pin",async()=>{
  const {activeReader}=await import("../google/canonical-active.mjs");
  const docker=readFileSync("Dockerfile.google","utf8").split("FROM reader AS canonical-active\n")[1];
  assert.match(docker,/CMD \["node", "google\/canonical-active.mjs"\]/);
  assert.doesNotMatch(docker,/published|\.cache|ARG |RESEND|LIMITER_SALT|mirror-job/);
  for(const bad of [{WEBSITE_DATABASE:"pcbc-website-test"},{WEBSITE_BUCKET:"wrong"},
    {CONTACT_MODE:"review-delivery"},{WEBSITE_ORIGIN:"https://www.pillarcbc.org"},
    {RELEASE_ID:digest("pin")},{RELEASE_DIR:"out"},{LIMITER_SALT:"test"},{RESEND_API_KEY:"test"},
    {RECAPTCHA_SITE_KEY:""},{RECAPTCHA_SITE_KEY:"not/a/key"},{FIRESTORE_EMULATOR_HOST:"localhost"}])
    assert.throws(()=>activeReader({...activeEnv,...bad}));
});

test("rolling update admits only the prior exact client with consistent localized script URLs",async t=>{
  const {verifyActiveForm}=await import("../google/canonical.mjs");
  const {args}=prepared(t);
  const manifest=JSON.parse(read(args.out,"manifest.json"));
  const old=manifest.files["assets/contact.js"].sha256;
  const prior=digest("prior script");
  manifest.files["assets/contact.js"].sha256=prior;
  const fixture={manifest,bytes:async path=>path.endsWith(".js")?Buffer.from("prior script"):
    Buffer.from(read(args.out,"files/"+path).replace(old.slice(0,16),prior.slice(0,16)))};
  await assert.rejects(verifyActiveForm(fixture,key));
  await assert.rejects(verifyActiveForm(fixture,key,digest("other")));
  await assert.rejects(verifyActiveForm(fixture,reviewKey,prior));
  await verifyActiveForm(fixture,key,prior);
});
