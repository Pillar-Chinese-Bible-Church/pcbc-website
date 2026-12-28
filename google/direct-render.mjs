import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { prepare } from "./render-process.mjs";
import { productionContact } from "./review-contact.mjs";
import { inspect } from "./canonical.mjs";
import { writeInput } from "./workspace.mjs";
import { digest,canonical,verifyManifest } from "./release.mjs";
import { requireInput, Rejection } from "./direct-content.mjs";

// Only trusted styles are included. No raw markup, scripts, navigation,
// external fetches, form fields or arbitrary attributes cross this boundary.
export function inert(html,css,content,path) {
  const {document:d}=parseHTML(html);
  const slug=path.match(/\/events\/([a-z0-9-]+)\/$/)?.[1];
  for(const n of d.querySelectorAll("img")){
    const event=n.closest(".event-image")?.getAttribute("href")?.match(/\/events\/([a-z0-9-]+)\/$/)?.[1] ??
      (n.closest(".event-description")?slug:undefined);
    if(event){
      const src=content.events.items.find(row=>row.slug===event)?.image;
      if(src)n.setAttribute("src",src);
    }
    if(!/^\/images\/[A-Za-z0-9_-]+\.(?:jpe?g|webp|png)$/.test(n.getAttribute("src")||""))n.remove();
  }
  for(const n of d.querySelectorAll("script,style,link,meta,base,iframe,object,embed,svg,math,form,template,noscript,source"))
    n.remove();
  const tags=new Set(("html head title body header nav main article section aside footer div span p h1 h2 h3 h4 h5 h6 ol ul li dl dt dd b strong em i s small time mark sub sup blockquote code pre br hr figure figcaption picture img a table thead tbody tfoot tr th td details summary address button").split(" "));
  for(const n of d.querySelectorAll("*")){
    if(!tags.has(n.localName)){n.remove();continue;}
    for(const {name} of [...n.attributes]){
      if(["lang","dir","id","class","title","alt","width","height","role","hidden","datetime","colspan","rowspan"].includes(name)
          || (name==="src" && n.localName==="img"))continue;
      n.removeAttribute(name);
    }
  }
  const style=d.createElement("style");
  assert(!/<\/style/i.test(css));
  style.textContent=css.replace(/url\([^)]*\)/gi,"none");
  d.head.appendChild(style);
  return d.toString();
}

export function render(data,dir,now,key,path) {
  const input=join(dir,"input"),out=join(dir,"output");
  writeInput(input,data);
  let raw;
  try{
    raw=prepare("render","--input",input,"--out",out,"--at",new Date(now).toISOString());
  } catch { throw new Rejection(400,"render"); }
  const pin=productionContact(out,raw.releaseId,key);
  const {manifest}=inspect(out,pin,"production",key);
  assert.equal(manifest.contentRevision,data.contentRevision);
  assert.equal(manifest.sourceSha,data.content.sourceSha);
  let html;
  if(path!==undefined){
    requireInput(typeof path==="string"&&path.length<300&&/^\/(?:[a-z0-9_-]+\/)*$/.test(path));
    const page=path.slice(1)+"index.html";
    requireInput(Object.hasOwn(manifest.files,page),404,"path");
    html=inert(readFileSync(join(out,"files",page),"utf8"),readFileSync(join(out,"files/assets/site.css"),"utf8"),data.content,path);
  }
  return {manifest,html};
}

// Recover only previously activated immutable media, and verify against the
// exact manifest pinned by the initial active read. No unlisted object survives.
export async function retain(store,pin,dir,manifest,key) {
  const prefix="releases/"+pin+"/";
  const prior=verifyManifest(JSON.parse(await store.read(prefix+"manifest.json")),pin);
  const {releaseId,...body}=structuredClone(manifest);
  const out=join(dir,"output");
  for(const [name,entry] of Object.entries(prior.files)){
    if(!/^images\/(?:bulletin-[a-f0-9]{64}\.jpg|event-[a-z0-9-]+-[a-f0-9]{16}\.(?:jpe?g|png|webp))$/.test(name))continue;
    if(body.files[name]){assert.deepEqual(body.files[name],entry);continue;}
    const bytes=await store.read(prefix+"files/"+name);
    assert.equal(bytes.length,entry.size);
    assert.equal(digest(bytes),entry.sha256);
    writeFileSync(join(out,"files",name),bytes,{flag:"wx"});
    body.files[name]=entry;
  }
  const next=digest(canonical(body));
  if(next!==releaseId)writeFileSync(join(out,"manifest.json"),canonical({...body,releaseId:next}));
  const verified=inspect(out,next,"production",key).manifest;
  assert.equal(prepare("verify","--input",out).releaseId,next);
  return verified;
}
