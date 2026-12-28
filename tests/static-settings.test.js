import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { parseHTML } from "linkedom";
import { settings } from "../google/release.mjs";
import { plan } from "../google/release-plan.mjs";
import { handoffSettings, seed } from "../google/legacy-settings.mjs";
import { editorial, importPublic, packageStatic, snapshot, staticFiles, withRenderer, rendererFingerprint, writeInput } from "../google/workspace.mjs";
import { readYaml } from "../lib/content.js";

test("only Git settings and referenced static artwork enter the image and its render proof", t => {
  const root=mkdtempSync(join(tmpdir(),"weekly-static-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,"source"),app=join(root,"app");
  const asURL=dir=>pathToFileURL(dir+"/");
  packageStatic(source);
  const before=staticFiles();
  for(const path of before.keys()){
    const after=new Map(before);
    after.set(path,Buffer.from("new bytes"));
    assert.equal(plan(before,after,[path]),"build",path);
  }
  const dummy=path=>writeFileSync(join(source,"src",path),"not published");
  for(const name of ["images/event-test.jpg","images/bulletin-test.jpg","images/unused.jpg","_data/draft.yml","_data/draft.json"]) dummy(name);

  const path=join(source,"src/_data/homepage.yml"),home=readYaml(path);
  home.week.heading.en="Our weekly gatherings";
  home.week.gatherings[0].time="14:25";
  home.hero.image="/images/new-hero.jpg";
  const bytes=readFileSync(join(source,"src/images/building.jpg"));
  writeFileSync(join(source,"src/images/new-hero.jpg"),bytes);
  writeFileSync(path,JSON.stringify(home));
  packageStatic(app,asURL(source));
  const after=staticFiles(asURL(source));
  assert.deepEqual(readdirSync(join(app,"src/images")).sort(),
    [...after.keys()].filter(p=>p.startsWith("src/images/")).map(p=>p.slice(11)).sort());
  assert.deepEqual(readdirSync(join(app,"src/_data")).filter(p=>!p.endsWith(".js")).sort(),settings.map(s=>s+".yml"));
  assert.deepEqual(readFileSync(join(app,"src/images/new-hero.jpg")),bytes);
  assert(!existsSync(join(app,"content")));
  for(const file of ["google","lib","scripts","schemas",".pages.yml","eleventy.config.js","package.json","package-lock.json"])
    cpSync(file,join(app,file),{recursive:true});
  symlinkSync(resolve("node_modules"),join(app,"node_modules"),"dir");

  // Supply only handoff metadata and Portal media. The former static bytes
  // are deliberately unavailable to the isolated production renderer.
  const now=Date.parse("2026-12-28T10:00:00Z");
  const input=importPublic(seed.sourceSha,now,readFileSync);
  const data=snapshot({...editorial(input.content),version:1,settingsRef:handoffSettings},name=>input.media[name]);
  const digest=withRenderer(data,rendererFingerprint);
  writeInput(join(root,"input"),data);
  const {rendererDigest,contentRevision}=JSON.parse(execFileSync(process.execPath,[
    "google/prepare.mjs","render","--git-settings","--input",join(root,"input"),
    "--out",join(root,"output"),"--at",new Date(now).toISOString()
  ],{cwd:app,encoding:"utf8"}));
  assert.notEqual(rendererDigest,digest);
  assert.equal(contentRevision,data.contentRevision);
  const page=file=>parseHTML(readFileSync(join(root,"output/files",file),"utf8")).document;
  assert.equal(page("en/index.html").querySelector("#week-heading").textContent,home.week.heading.en);
  for(const prefix of ["","en/","zh-hant/"]){
    const document=page(prefix+"index.html");
    assert.ok(document.querySelector('#groups time[datetime="14:25"]'));
    assert.match(document.querySelector("footer").textContent,/2:25/);
  }
  home.hero.image="/images/event-test.jpg";
  writeFileSync(path,JSON.stringify(home));
  assert.throws(()=>staticFiles(asURL(source)),/Portal upload/);
});
