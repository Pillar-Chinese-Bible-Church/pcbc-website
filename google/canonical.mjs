// Offline conversion of the operator's independently pinned active review release.
// Never reads the public head, overwrites the source, or writes cloud storage.
import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,writeFileSync } from "node:fs";
import { dirname,join,resolve,sep } from "node:path";
import { parseHTML } from "linkedom";
import { canonical,describe,digest,id,marker,sha,verifyManifest } from "./release.mjs";
import { deliveryPolicy,directEndpoint } from "./review-headers.mjs";

export const apex="https://pillarcbc.org";
export const publicRobots="User-agent: *\nAllow: /\nSitemap: "+apex+"/sitemap.xml\n";
export const locales=[["","zh-Hans"],["en/","en"],["zh-hant/","zh-Hant"]];
const policy=deliveryPolicy(directEndpoint).contactPolicy;
const contact=/^(?:en\/|zh-hant\/)?contact\/index\.html$/;
const publicKey=/^[a-zA-Z0-9_-]{1,128}$/;
const scriptHash=digest(readFileSync(new URL("../src/assets/contact.js",import.meta.url)));

export function productionConfig(env) {
  assert.equal(env.CONTACT_MODE,"production");
  assert.equal(env.WEBSITE_ORIGIN,apex);
  assert.match(env.RECAPTCHA_SITE_KEY||"",publicKey);
  for(const name of ["RESEND_API_KEY","LIMITER_SALT","TURNSTILE_SECRET_KEY","RELEASE_DIR","RELEASE_ID","FIRESTORE_EMULATOR_HOST"])
    assert.ok(!env[name],"Unexpected active reader or mirror configuration");
}

export async function verifyActiveForm(release,key,previous) {
  // During a rolling release, accept the precise prior client under the same
  // origin, CSP, mode and key. The mirror still only produces the new client.
  const hash=release.manifest.files["assets/contact.js"]?.sha256;
  assert.match(hash,id);
  assert.ok(hash===scriptHash || hash===previous,"Unexpected active contact client");
  await release.bytes("assets/contact.js");
  await Promise.all(locales.map(async ([prefix])=>{
    const name=prefix+"contact/index.html";
    assert.equal(inspectPage(name,await release.bytes(name),"production",hash),key);
  }));
}

function inspectPage(name,bytes,mode,client=scriptHash) {
  const page=name.replace(/^assets\/sermon-weeks\/\d{4}-\d\d-\d\d\//,"");
  const path=page.replace(/index\.html$/,"");
  const raw=bytes.toString();
  assert.doesNotMatch(raw,/pcbc-web-review-|\.firebaseapp\.com|review\.test|challenges\.cloudflare\.com|turnstile/i);
  const {document:doc}=parseHTML(raw);
  function only(selector) {
    const elements=doc.querySelectorAll(selector);
    assert.equal(elements.length,1,name+" "+selector);
    return elements[0];
  }
  const url=apex+"/"+path;
  assert.equal(only('link[rel="canonical"]').getAttribute("href"),url,name);
  assert.equal(only('meta[property="og:url"]').getAttribute("content"),url,name);
  const suffix=path.replace(/^(?:en|zh-hant)\//,"");
  for(const [prefix,lang] of locales) {
    assert.equal(only('link[rel="alternate"][hreflang="'+lang+'"]').getAttribute("href"),apex+"/"+prefix+suffix,name);
  }
  const robots=doc.querySelector('meta[name="robots"]')?.getAttribute("content")||"";
  assert.equal(/noindex/i.test(robots),suffix==="404.html",name);
  if(!contact.test(name)) return;
  const form=only("form#contact-form");
  assert.equal(form.dataset.contactMode,mode);
  assert.equal(form.dataset.language,locales.find(([prefix])=>name===prefix+"contact/index.html")[1]);
  assert.equal(form.getAttribute("action"),"/api/contact");
  assert.equal(only('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"),policy);
  assert.equal(only('script[src^="/assets/contact.js"]').getAttribute("src"),"/assets/contact.js?v="+client.slice(0,16));
  assert.match(form.dataset.recaptchaSiteKey||"",publicKey);
  return form.dataset.recaptchaSiteKey;
}

export function inspect(dir,pin,mode,key) {
  assert.ok(mode==="review-delivery" || mode==="production");
  assert.match(pin||"",id);
  assert.ok(lstatSync(dir).isDirectory());
  assert.deepEqual(readdirSync(dir).sort(),["files","manifest.json"]);
  function walk(path) {
    for(const name of readdirSync(path)){
      const file=join(path,name),stat=lstatSync(file);
      if(stat.isDirectory()) walk(file);
      else assert.ok(stat.isFile(),"Link or special file in release");
    }
  }
  walk(dir);
  const manifest=verifyManifest(JSON.parse(readFileSync(join(dir,"manifest.json"))),pin);
  const files=join(dir,"files");
  assert.deepEqual(describe(files),manifest.files,"Published files do not match the pin");
  const read=name=>readFileSync(join(files,name),"utf8");
  assert.equal(read("robots.txt").trim(),publicRobots.trim());
  const sitemap=read("sitemap.xml");
  const locs=[...sitemap.matchAll(/<loc>([^<]*)<\/loc>/g)].map(m=>m[1]);
  assert.ok(locs.includes(apex+"/") && locs.every(url=>url.startsWith(apex+"/")));
  assert.equal(JSON.parse(read("assets/bulletins.json")).preview,false);
  assert.equal(manifest.files["assets/contact.js"]?.sha256,scriptHash,"Unexpected contact client");
  const keys=[];
  for(const [name,entry] of Object.entries(manifest.files)){
    assert.ok(!/(?:^|\/)_preview\/|^assets\/release\.json$/.test(name));
    if(name.startsWith("images/bulletin-")) assert.equal(name,"images/bulletin-"+entry.sha256+".jpg");
    if(name.startsWith("images/event-")) assert.ok(name.match(/-([a-f0-9]{16})\.(?:jpe?g|png|webp)$/)?.[1]===entry.sha256.slice(0,16));
    if(name.endsWith(".html")){
      const found=inspectPage(name,readFileSync(join(files,name)),mode);
      if(found) keys.push(found);
    }
  }
  assert.equal(keys.length,3);
  assert.equal(new Set(keys).size,1);
  if(mode==="production") assert.ok(key && keys[0]===key,"Canonical key mismatch");
  return {manifest,siteKey:keys[0]};
}

export function freeze({input,pin,source,content,out},key) {
  assert.match(source||"",sha);
  assert.match(content||"",id);
  assert.match(key||"",publicKey);
  assert.ok(out && !existsSync(out),"Output must be new");
  const original=realpathSync(input);
  const destination=resolve(out);
  assert.ok(!destination.startsWith(original+sep));
  const {manifest,siteKey}=inspect(input,pin,"review-delivery");
  assert.equal(manifest.sourceSha,source);
  assert.equal(manifest.contentRevision,content);
  assert.notEqual(key,siteKey,"Canonical key must differ from the review key");
  mkdirSync(dirname(destination),{recursive:true});
  assert.ok(!(realpathSync(dirname(destination))+sep).startsWith(original+sep));
  const temp=mkdtempSync(join(dirname(destination),".pcbc-canonical-"));
  try {
    const {releaseId,...body}=structuredClone(manifest);
    for(const [name,entry] of Object.entries(manifest.files)){
      const file=join(temp,"files",name);
      mkdirSync(dirname(file),{recursive:true});
      let bytes=readFileSync(join(input,"files",name));
      assert.equal(digest(bytes),entry.sha256,"Snapshot changed during copy");
      if(contact.test(name)){
        const tag='data-contact-mode="review-delivery" data-recaptcha-site-key="'+siteKey+'"';
        const html=bytes.toString();
        assert.equal(html.split(tag).length,2);
        bytes=Buffer.from(html.replace(tag,'data-contact-mode="production" data-recaptcha-site-key="'+key+'"'));
        body.files[name]={size:bytes.length,sha256:digest(bytes)};
      }
      writeFileSync(file,bytes,{flag:"wx"});
    }
    body.rendererDigest=digest(canonical({review:releaseId,origin:apex,key,policy,scriptHash,
      adapter:digest(readFileSync(new URL(import.meta.url)))}));
    const result={...body,releaseId:digest(canonical(body))};
    writeFileSync(join(temp,"manifest.json"),canonical(result),{flag:"wx"});
    inspect(temp,result.releaseId,"production",key);
    assert.ok(!existsSync(destination));
    renameSync(temp,destination);
    return {...marker(result),reviewRelease:pin,count:Object.keys(body.files).length};
  } finally {
    if(existsSync(temp)) rmSync(temp,{recursive:true,force:true});
  }
}

if(import.meta.main) {
  const {values}=parseArgs({options:Object.fromEntries(["input","pin","source","content","out"].map(k=>[k,{type:"string"}]))});
  console.log(JSON.stringify(freeze(values,process.env.RECAPTCHA_SITE_KEY)));
}
