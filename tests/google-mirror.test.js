import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { baseline, checkSource, confirmLive, githubSource, readArchive, sourceInventory } from "../google/mirror-source.mjs";
import { mirror } from "../google/mirror-input.mjs";

// No Git, browser, network, production file or credential dependency.
const now="2026-12-27T03:14:49Z";
function record(name,type,value) {
  const bytes=Buffer.from(value);
  const header=Buffer.alloc(512);
  header.write(name);
  header.write(bytes.length.toString(8).padStart(11,"0"),124);
  header.fill(32,148,156);
  header.write(type,156);
  header.write("ustar\x0000",257);
  const sum=header.reduce((s,v)=>s+v,0);
  header.write(sum.toString(8).padStart(6,"0"),148);
  return Buffer.concat([header,bytes,Buffer.alloc((512-bytes.length%512)%512)]);
}
function archive(entries,source=baseline) {
  return gzipSync(Buffer.concat([
    record("pax_global_header","g","52 comment="+source+"\n"),
    ...entries.map(([name,type="0",bytes="sample"])=>record("pcbc-website-"+source+"/"+name,type,bytes)),
    Buffer.alloc(1024),
  ]));
}
test("public archive is data only, commit bound, with no duplicate, parent or link members",()=>{
  const bytes=archive([["content/events.yml"],["src/_data/site.yml"]]);
  assert.equal(readArchive(bytes,baseline).get("content/events.yml").toString(),"sample");
  assert.throws(()=>readArchive(bytes,"f".repeat(40)),/commit mismatch/);
  for (const entries of [[["a"],["a"]],[["../a"]],[["src/../a"]],[["abs","2"]],[["a","1"]],[["data","x"]]]) {
    assert.throws(()=>readArchive(archive(entries),baseline));
  }
  assert.throws(()=>readArchive(bytes.subarray(0,-3),baseline));
});

test("the reviewed code inventory allows content changes but catches new templates, logos and executable files",()=>{
  const files=new Map(["content/events.yml","content/sermons.yml","content/sunday-school.yml","src/images/bulletin-cover.jpg",
    "src/images/event-poster.webp"].map(path=>[path,Buffer.from("fixture")]));
  assert.deepEqual(sourceInventory(files),{});
  for (const name of ["src/_data/photos.yml","src/images/new.jpg","src/assets/site.js","src/_data/site.js","src/_data/unknown.yml","src/images/church-logo-white.png",
    "src/index.njk","src/images/logo-pillar.svg","lib/events.js","eleventy.config.js","package-lock.json",
    "src/images/content.mjs","functions/api/contact.js","schemas/sermon-v1.schema.json"]) {
    assert.equal(sourceInventory(new Map([[name,Buffer.from("fixture")]]))[name].length,64);
  }
  assert.throws(()=>checkSource(files),/Unreviewed public source drift/);
});

test("use only anonymous HTTPS GETs with no redirects and fail closed on stale, cached or incomplete inputs",async()=>{
  const marker={version:1,revision:baseline,branch:"live"};
  const reply=(data,cache="no-store")=>Response.json(data,{headers:{"Cache-Control":cache}});
  const request=async(url,options)=>{
    assert.equal(options.credentials,"omit");
    assert.equal(options.cache,"no-store");
    assert.equal(options.redirect,"error");
    assert.equal(options.headers.authorization,undefined);
    assert.equal(options.method??"GET","GET");
    if (url==="https://pillarcbc.pages.dev/assets/release.json") return reply(marker);
    assert.equal(url,"https://codeload.github.com/Pillar-Chinese-Bible-Church/pcbc-website/tar.gz/"+baseline);
    return new Response(archive([["src/_data/extra.js","0","throw new Error('never executed')"]]));
  };
  await confirmLive(baseline,request);
  await assert.rejects(githubSource(baseline,request),/Unreviewed public source drift/);
  for (const changes of [{version:2},{branch:"other"},{revision:"0".repeat(40)}]) {
    await assert.rejects(confirmLive(baseline,async()=>reply({...marker,...changes})),/revision mismatch/);
  }
  await assert.rejects(confirmLive(baseline,async()=>reply(marker,"public")));
  await assert.rejects(confirmLive(baseline,async()=>new Response("x".repeat(2049))),/exceeds limit/);
  await assert.rejects(confirmLive(baseline,async()=>new Response("",{status:302})),/unavailable/);
});

test("invalid arguments, occupied destinations and unverified releases create no output",async t=>{
  const dir=mkdtempSync(join(tmpdir(),"pcbc-mirror-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const out=join(dir,"mirror");
  let calls=0;
  const request=async()=>{ calls++; return new Response("",{status:503}); };
  const values={source:baseline,out,at:now};
  for (const changes of [{source:"live"},{out:dir},{at:"2026-02-30T00:00:00Z"},{at:"yesterday"}]) {
    await assert.rejects(mirror({...values,...changes},request));
  }
  assert.equal(calls,0);
  await assert.rejects(mirror(values,request),/unavailable/);
  assert.equal(calls,1);
  assert.equal(existsSync(out),false);
  assert.deepEqual(readdirSync(dir),[]);
});

test("previously issued covers survive at their immutable public URLs without restoring old dated pages",async t=>{
  const {mkdirSync,readFileSync,writeFileSync}=await import("node:fs");
  const {canonical,digest,verifyManifest}=await import("../google/release.mjs");
  const {retainBulletins}=await import("../google/mirror-input.mjs");
  const dir=mkdtempSync(join(tmpdir(),"pcbc-archive-test-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,"files/images"),{recursive:true});
  const entry={size:1,sha256:digest("x")};
  const files=Object.fromEntries(["index.html","en/index.html","zh-hant/index.html","sitemap.xml",
    "assets/bulletins.json","assets/sermon-weeks.json","images/giving-zelle.webp",
    "images/bulletins/2026-12-27/cover.jpg"].map(k=>[k,entry]));
  const body={version:2,files,sourceSha:baseline,contentRevision:digest("current"),rendererDigest:digest("reviewed"),eventEnds:{}};
  const releaseId=digest(canonical(body));
  const path=join(dir,"manifest.json");
  writeFileSync(path,canonical({...body,releaseId}));
  const name="images/bulletin-5d03aec5beaf6b0d405941cdc74a03d98e9cf4615dfec2a63eb524d0be64523d.jpg";
  const cover=readFileSync("src/"+name);
  const source=new Map([["src/"+name,cover],["src/images/unrelated.jpg",cover]]);
  assert.throws(()=>retainBulletins(dir,[],new Map([["src/"+name,Buffer.from("wrong")]])));
  const next=retainBulletins(dir,[],source);
  assert.notEqual(next,releaseId);
  const result=verifyManifest(JSON.parse(readFileSync(path)),next);
  assert.deepEqual(result.files["images/bulletins/2026-12-27/cover.jpg"],entry);
  assert.equal(result.files[name].sha256,digest(cover));
  assert.deepEqual(readFileSync(join(dir,"files",name)),cover);
  assert.equal(result.files["images/unrelated.jpg"],undefined);
  assert.equal(retainBulletins(dir,[],source),next);
});
