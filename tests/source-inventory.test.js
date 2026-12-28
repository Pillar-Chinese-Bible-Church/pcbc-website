import test from "node:test";
import assert from "node:assert/strict";
import { archive } from "./fixtures/source-archive.mjs";
import { verifyBuild } from "../google/check-source.mjs";
import { buildFingerprint,readArchive,sourceInventory } from "../google/source-inventory.mjs";

const baseline="b".repeat(40);
test("public archive is data only, commit bound, with no duplicate, parent or link members",()=>{
  const bytes=archive([["content/events.yml"],["src/_data/site.yml"]],baseline);
  assert.equal(readArchive(bytes,baseline).get("content/events.yml").toString(),"sample");
  assert.throws(()=>readArchive(bytes,"f".repeat(40)),/commit mismatch/);
  for (const entries of [[["a"],["a"]],[["../a"]],[["src/../a"]],[["abs","2"]],[["a","1"]],[["data","x"]]]) {
    assert.throws(()=>readArchive(archive(entries,baseline),baseline));
  }
  assert.throws(()=>readArchive(bytes.subarray(0,-3),baseline));
});

test("the reviewed code inventory allows content changes but catches new templates, logos and executable files",()=>{
  const files=new Map(["content/events.yml","content/sermons.yml","content/sunday-school.yml","src/images/bulletin-cover.jpg",
    "src/images/event-poster.webp"].map(path=>[path,Buffer.from("fixture")]));
  assert.deepEqual(sourceInventory(files),{});
  for (const name of ["src/_data/photos.yml","src/images/new.jpg","src/assets/site.js","src/_data/site.js","src/_data/unknown.yml","src/images/church-logo-white.png",
    "src/index.njk","src/images/logo-pillar.svg","lib/events.js","eleventy.config.js","package-lock.json",
    "src/images/content.mjs","src/assets/contact.js","google/contact-message.mjs","schemas/sermon-v1.schema.json"]) {
    assert.equal(sourceInventory(new Map([[name,Buffer.from("fixture")]]))[name].length,64);
  }
});

test("content remains publishable, code and mixed builds fail closed",()=>{
  const files=new Map([["lib/reader.mjs",Buffer.from("approved")]]);
  const approved=buildFingerprint(files);
  for(const key of ["content/events.yml","src/images/event-poster.jpg","content/sermons.yml","content/sunday-school.yml"]){
    files.set(key,Buffer.from("content"));
    verifyBuild(buildFingerprint(files),approved);
  }
  for(const key of ["src/images/poster.jpg","src/_data/giving.yml","google/reader.mjs","src/index.njk","src/assets/contact.js","google/contact-message.mjs","Dockerfile.google","package-lock.json","google/deployed-source.sha256"]){
    files.set(key,Buffer.from("new"));
    assert.throws(()=>verifyBuild(buildFingerprint(files),approved));
    files.delete(key);
  }
  for(const invalid of ["",null,undefined,"main","a".repeat(64)])assert.throws(()=>verifyBuild(approved,invalid));
});
