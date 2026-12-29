import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { publisher } from "../../google/direct.mjs";
import { seed,mediaIndex } from "../../google/direct-content.mjs";
import { importPublic, snapshot, editorial } from "../../google/workspace.mjs";
import { googleStore } from "../../google/release-store.mjs";
import { canonical,digest,marker } from "../../google/release.mjs";

const at=Date.parse("2026-12-28T10:00:00Z");
const body=()=>{
  const input=importPublic(seed.sourceSha,at,readFileSync);
  return snapshot(editorial(input.content),name=>input.media[name]);
};
const key="offline",build="b".repeat(64),approvalId="57affda5-55e6-4dee-9645-949225e457b4";
const config={CONTACT_MODE:"production",WEBSITE_ORIGIN:"https://pillarcbc.org",RECAPTCHA_SITE_KEY:key};
const uuid2="adaa6f65-5588-4321-9140-c6edabaabc27";
function lesson(data,baseReleaseId="d".repeat(64)){
  const row=structuredClone(data.content.lessons.items.at(-1));
  row.title.en="Offline lesson";
  return {row,key:row.id,collection:"lessons",baseReleaseId};
}
function event(data,baseReleaseId="d".repeat(64)){
  const row=structuredClone(data.content.events.items[0]);
  const bytes=data.media[row.image.slice(8)];
  const name="event-test-event-"+digest(bytes).slice(0,16)+".jpg";
  Object.assign(row,{slug:"test-event",image:"/images/"+name,start:"2027-01-02T17:00:00-08:00",end:"2027-01-02T20:00:00-08:00"});
  return {row,key:row.slug,collection:"events",baseReleaseId,media:{[name]:bytes.toString("base64")}};
}
function fake(){
  const db="projects/pcbc-production/databases/pcbc-website/documents";
  const docs=new Map(),objects=new Map(),commits=[];
  let tick=0;
  const flags={wall:at,uploads:[],leases:[]};
  function set(path,fields){docs.set(path,{name:db+"/"+path,updateTime:new Date(flags.wall+(++tick)).toISOString(),fields});}
  async function request(url,opts){
    const u=new URL(url);
    if(u.hostname==="metadata.google.internal")return Response.json({access_token:"local",expires_in:3600},{headers:{"metadata-flavor":"Google"}});
    assert.equal(opts.headers.Authorization,"Bearer local");
    if(u.hostname==="storage.googleapis.com"){
      if(opts.method==="POST"){
        assert.equal(u.searchParams.get("ifGenerationMatch"),"0");
        const name=u.searchParams.get("name");
        flags.uploads.push(name);
        if(name.startsWith("publisher-media/")&&flags.mediaTimeout){
          flags.mediaTimeout=false;
          throw new DOMException("Upload timed out","TimeoutError");
        }
        if(name.startsWith("releases/")&&flags.failure&&!--flags.failure)flags.failedObject=name;
        if(name===flags.failedObject)return new Response(null,{status:500});
        if(objects.has(name))return new Response(null,{status:412});
        objects.set(name,Buffer.from(opts.body));
        return Response.json({});
      }
      const data=objects.get(decodeURIComponent(u.pathname.split("/o/")[1]));
      return data?new Response(data):new Response(null,{status:404});
    }
    assert.equal(u.hostname,"firestore.googleapis.com");
    if(opts.method==="POST"){
      assert.ok(url.endsWith(":commit"));
      const writes=JSON.parse(opts.body).writes;
      const path=w=>(w.delete??w.update.name).slice(db.length+1);
      const activation=writes.some(w=>path(w)==="website/active");
      if(flags.onCommit)await flags.onCommit(writes);
      if(activation&&flags.conflict){flags.conflict=false;set("website/active",docs.get("website/active").fields);}
      if(!writes.every(w=>w.currentDocument.exists===false?!docs.has(path(w)):docs.get(path(w))?.updateTime===w.currentDocument.updateTime))
        return new Response(null,{status:409});
      if(activation)commits.push(writes.map(path));
      else flags.leases.push(writes.map(path));
      for(const w of writes)w.delete?docs.delete(path(w)):set(path(w),w.update.fields);
      if(activation&&flags.lost){flags.lost=false;throw Error("lost reply");}
      return Response.json({writeResults:writes.map(w=>({updateTime:docs.get(path(w))?.updateTime}))});
    }
    const data=docs.get(url.split(db+"/")[1]);
    return data?Response.json(data):new Response(null,{status:404});
  }
  const store=googleStore(request,undefined,()=>flags.wall);
  function app(mode,options={}){
    return publisher({store,env:{...config,PUBLISHER_MODE:mode},clock:()=>flags.wall,build,...options});
  }
  return {set,docs,objects,flags,commits,store,app};
}
async function call(app,path,data,status=200,headers={}){
  const res=await app.handle(new Request("https://private.test/v1/"+path,
    data===undefined?{headers}:{method:"POST",headers:{"Content-Type":"application/json",...headers},body:JSON.stringify(data)}));
  const result=await res.json();
  assert.equal(res.status,status,JSON.stringify(result).slice(0,180));
  assert.match(res.headers.get("cache-control"),/no-store/);
  return result;
}
function init(f,data,manifest,media=mediaIndex(data)) {
  const fields=Object.fromEntries(Object.entries(marker(manifest)).filter(([k])=>k!=="version").map(([k,v])=>[k,{stringValue:v}]));
  // Begin with an already approved revision. Static releases cannot bootstrap a missing history.
  f.set("website/active",{...fields,directVersion:{integerValue:"1"},websiteBuild:{stringValue:"0".repeat(64)}});
  const {sourceSha,releaseId,contentRevision}=manifest;
  const record={sourceSha,releaseId,contentRevision,previousSha:null,approvalId:null,expiredAt:null,media};
  if(data.content.version===2)record.contentVersion=2;
  f.set("websiteRevisions/"+sourceSha,{record:{stringValue:canonical(record)}});
  for(const [name,hash] of Object.entries(mediaIndex(data))) f.objects.set("publisher-media/"+hash,data.media[name]);
  f.set("websiteReleases/"+manifest.releaseId,{...fields,contentJson:{stringValue:canonical(data.content)}});
  f.objects.set("releases/"+manifest.releaseId+"/manifest.json",Buffer.from(canonical(manifest)));
}
function simple(data){
  const hash=digest(data.content.sourceSha);
  const files=Object.fromEntries(["index.html","en/index.html","zh-hant/index.html","sitemap.xml","assets/bulletins.json","assets/sermon-weeks.json","images/giving-zelle.webp"].map(k=>[k,{sha256:hash,size:1}]));
  const body={version:2,files,rendererDigest:hash,contentRevision:data.contentRevision,sourceSha:data.content.sourceSha};
  return {manifest:{...body,releaseId:digest(canonical(body))}};
}
// Give each file its own committed release and keep all later writes local.
export async function renderedFixture(){
  const f=fake(),data=body();
  init(f,data,simple(data).manifest);
  const active=await f.app("rebuild").rebuild();
  return {...f,data,active};
}

export function copy(f,now=at+120000){
  const g=fake();
  for(const [k,v] of f.docs)g.docs.set(k,structuredClone(v));
  for(const [k,v] of f.objects)g.objects.set(k,v);
  g.flags.wall=now;
  return g;
}

async function fixture(){
  const f=fake(),data=body();
  init(f,data,simple(data).manifest);
  const options={renderer:simple,retention:async(_s,_p,_d,m)=>m};
  f.store.stage=async()=>{};
  await f.app("rebuild",options).rebuild();
  return {...f,data,options,portal:f.app("portal",options)};
}

const cachedDocs=f=>[...f.docs].filter(([name])=>name.startsWith("websitePreviewBuilds/"));
function unpack(doc){
  return JSON.parse(gunzipSync(Buffer.from(doc.fields.packed.bytesValue,"base64")));
}

export { at, key, build, approvalId, uuid2, body, lesson, event, fake, call, init, simple, fixture, cachedDocs, unpack };
