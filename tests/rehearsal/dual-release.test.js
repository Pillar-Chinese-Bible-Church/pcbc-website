import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { verifyBuild } from "../../google/check-source.mjs";
import { buildFingerprint,checkSource } from "../../google/mirror-source.mjs";

test("content remains publishable, code and mixed builds fail closed",()=>{
  const files=new Map([["lib/reader.mjs",Buffer.from("approved")]]);
  const approved=buildFingerprint(files);
  for(const key of ["content/events.yml","src/images/event-poster.jpg","content/sermons.yml","content/sunday-school.yml"]){
    files.set(key,Buffer.from("content"));
    verifyBuild(buildFingerprint(files),approved);
    checkSource(files,approved);
  }
  for(const key of ["src/images/poster.jpg","src/_data/giving.yml","google/reader.mjs","src/index.njk","src/assets/contact.js","google/contact-message.mjs","Dockerfile.google","package-lock.json","google/deployed-source.sha256"]){
    files.set(key,Buffer.from("new"));
    assert.throws(()=>verifyBuild(buildFingerprint(files),approved));
    assert.throws(()=>checkSource(files,approved));
    files.delete(key);
  }
  for(const invalid of ["",null,undefined,"main","a".repeat(64)])assert.throws(()=>verifyBuild(approved,invalid));
});

test("only the fallback Pages hostname gets the alias indexing restriction",async()=>{
  assert.match(readFileSync("src/headers.njk","utf8"),/^https:\/\/pillarcbc\.pages\.dev\/\*\n  X-Robots-Tag: noindex$/m);
  for(const [route,func] of [["sermons","weeklySermons"],["bulletin","weeklyBulletin"]]){
    const module=await import(route==="sermons"?"../../lib/sermon-archive.js":"../../lib/weekly-bulletin.js");
    for(const host of ["pillarcbc.pages.dev","pillarcbc.org"]){
      const request=new Request("https://"+host+"/"+route+"/",{method:"POST"});
      const result=await module[func]({request,env:{}});
      assert.equal(result.status,405);
      assert.equal(result.headers.get("x-robots-tag"),host.endsWith("pages.dev")?"noindex":null);
    }
  }
});
