import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseHTML } from "linkedom";
import { lessonData } from "../lib/sunday-school.js";
import { prepare } from "./render-process.mjs";
import { inspect } from "./canonical.mjs";
import { batch } from "./release-store.mjs";
import { writeInput } from "./workspace.mjs";
import { digest,canonical,verifyManifest,imageOverlap,overlapIndex,overlapLimit,overlapMs,variant } from "./release.mjs";
import { requireInput, Rejection } from "./direct-content.mjs";

// These are the resolved paths accepted by Dashboard reviewPath. Never
// enumerate the entire site, or use a requested URL to select bundle entries.
export function reviewPaths({collection,key,row}) {
  const paths=collection==="events" ? [row ? "/events/"+key+"/" : "/"]
    : collection==="lessons" ? ["/sunday-school/"+key+"/"]
    : row ? ["/sermons/"+key+"/","/sermons/"+key+"/bulletin/"] : ["/sermons/"];
  return ["","/en","/zh-hant"].flatMap(prefix=>paths.map(path=>prefix+path));
}

function lessonSlots(d,content,path) {
  const id=path.match(/^\/(?:(?:en|zh-hant)\/)?sunday-school\/([a-z0-9-]+)\/$/)?.[1];
  const row=id && content.lessons.items.find(item=>item.id===id);
  if(!row)return;
  const media=d.querySelectorAll("body > main.school#main > div.lesson-detail > div.lesson-media");
  if(media.length!==1)return;
  const root=media[0];
  for(const link of root.querySelectorAll(".lesson-tools a"))link.remove();
  const video=root.querySelectorAll(":scope > section#recording > div.sermon-video[data-sermon-video]");
  if(row.youtube_id && video.length===1 && video[0].getAttribute("data-video-id")===row.youtube_id &&
     video[0].querySelector(":scope > button[data-video-load][hidden]")){
    video[0].replaceChildren(d.createComment("pcbc-preview-video"));
  }
  const slides=root.querySelectorAll(":scope > section#slides > iframe");
  if(row.slides_url && slides.length===1){
    const {lesson}=lessonData({version:1,items:[row]}).pages.find(page=>page.lesson);
    if(slides[0].getAttribute("src")===lesson.slides.embed)
      slides[0].replaceWith(d.createComment("pcbc-preview-slides"));
  }
}

// Only trusted styles are included. No raw markup, scripts, navigation,
// external fetches, form fields or arbitrary attributes cross this boundary.
export function inert(html,css,content,path) {
  const {document:d}=parseHTML(html);
  // Only the two template positions above may produce substitution tokens.
  // Remove existing comments before introducing them, including document siblings.
  for(const parent of [d,...d.querySelectorAll("*")])
    for(const child of [...parent.childNodes])if(child.nodeType===8)child.remove();
  lessonSlots(d,content,path);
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
    // linkedom serializes title text verbatim, unlike ordinary text nodes.
    // Keep escaped draft titles from becoming markup or substitution slots.
    if(n.localName==="title")
      n.textContent=n.textContent.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
    for(const {name,value} of [...n.attributes]){
      if(value.includes("<!--pcbc-preview-")){n.removeAttribute(name);continue;}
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

export function previewPages(paths,read) {
  const pages={};
  for(const path of paths){
    const page=read(path);
    if(page===undefined)continue; // e.g. a sermon without a public bulletin
    pages[path]=page;
    if(Buffer.byteLength(JSON.stringify(pages))>2*1024*1024)return undefined;
  }
  return Object.keys(pages).length ? pages : undefined;
}

export function render(data,dir,now,key,path,paths,calendarAt=now) {
  const input=join(dir,"input"),out=join(dir,"output");
  writeInput(input,data);
  let raw;
  try{
    raw=prepare("render","--git-settings","--input",input,"--out",out,"--at",new Date(now).toISOString(),
      "--calendar-at",new Date(calendarAt).toISOString(),"--contact-mode","production","--contact-key",key);
  } catch { throw new Rejection(400,"render"); }
  const {manifest}=inspect(out,raw.releaseId,"production",key);
  assert.equal(manifest.contentRevision,data.contentRevision);
  assert.equal(manifest.sourceSha,data.content.sourceSha);
  if(path===undefined && !paths)return {manifest};
  const css=readFileSync(join(out,"files/assets/site.css"),"utf8");
  const read=route=>{
    requireInput(typeof route==="string"&&route.length<300&&/^\/(?:[a-z0-9_-]+\/)*$/.test(route));
    const page=route.slice(1)+"index.html";
    if(!Object.hasOwn(manifest.files,page))return undefined;
    return inert(readFileSync(join(out,"files",page),"utf8"),css,data.content,route);
  };
  if(paths)return {manifest,pages:previewPages(paths,read)};
  const html=read(path);
  requireInput(html!==undefined,404,"path");
  return {manifest,html};
}

// Recover only previously activated immutable media, and verify against the
// exact manifest pinned by the initial active read. No unlisted object survives.
export async function retain(store,pin,dir,manifest,key,now=Date.now()) {
  const prefix="releases/"+pin+"/";
  const prior=verifyManifest(JSON.parse(await store.read(prefix+"manifest.json")),pin);
  return retainMedia(prior.files,name=>store.read(prefix+"files/"+name),dir,manifest,key,now);
}

export async function retainMedia(files,read,dir,manifest,key,now) {
  const {releaseId,...body}=structuredClone(manifest);
  const out=join(dir,"output");
  const missing=[];
  const previous=await imageOverlap(files,read);
  const variants=[];
  assert(!Object.hasOwn(body.files,overlapIndex));
  for(const [name,entry] of Object.entries(files)){
    if(variant.test(name)) {
      if(body.files[name]) {
        assert.deepEqual(body.files[name],entry,"Generated image collision");
        continue;
      }
      const until=previous[name]??now+overlapMs;
      if(until>now)variants.push({name,entry,until});
      continue;
    }
    if(!/^images\/(?:bulletin-[a-f0-9]{64}\.jpg|event-[a-z0-9-]+-[a-f0-9]{16}\.(?:jpe?g|png|webp))$/.test(name))continue;
    if(body.files[name]){assert.deepEqual(body.files[name],entry);continue;}
    missing.push([name,entry]);
  }
  // Preserve the original deadline across rapid edits. Fail before staging
  // rather than dropping still-valid URLs if a rotation exceeds the budget.
  assert(variants.length<=overlapLimit.count &&
    variants.reduce((sum,v)=>sum+v.entry.size,0)<=overlapLimit.bytes,"Image overlap exceeds budget");
  for(const {name,entry} of variants)missing.push([name,entry]);
  await batch(missing, async ([name,entry])=>{
    const bytes=await read(name);
    assert.equal(bytes.length,entry.size);
    assert.equal(digest(bytes),entry.sha256);
    writeFileSync(join(out,"files",name),bytes,{flag:"wx"});
  });
  for(const [name,entry] of missing) body.files[name]=entry;
  if(variants.length){
    const file=join(out,"files",overlapIndex);
    const bytes=Buffer.from(canonical(Object.fromEntries(variants.map(v=>[v.name,v.until]))));
    mkdirSync(dirname(file),{recursive:true});
    writeFileSync(file,bytes,{flag:"wx"});
    body.files[overlapIndex]={size:bytes.length,sha256:digest(bytes)};
  }
  const next=digest(canonical(body));
  if(next!==releaseId)writeFileSync(join(out,"manifest.json"),canonical({...body,releaseId:next}));
  const verified=inspect(out,next,"production",key).manifest;
  assert.equal(prepare("verify","--input",out).releaseId,next);
  return verified;
}
