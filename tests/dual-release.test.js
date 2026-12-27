import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { verifyBuild } from "../google/check-source.mjs";
import { buildFingerprint,checkSource } from "../google/mirror-source.mjs";

test("manual, Portal and expiry require the reviewed code before any promotion",()=>{
  for(const name of ["publish","portal-publish","expire-published-content"]){
    const {jobs}=parse(readFileSync(".github/workflows/"+name+".yml","utf8"));
    const steps=(jobs.validate??jobs.expire).steps;
    const i=steps.findIndex(s=>s.run==="node google/check-source.mjs");
    assert.ok(i>0 && i<steps.findIndex(s=>s.run?.startsWith("npm ci")));
    assert.equal(steps[i].env.PCBC_GOOGLE_BUILD,"${{ vars.PCBC_GOOGLE_BUILD }}");
    assert.equal(steps[i].if,undefined);
    assert.equal(steps[i]["continue-on-error"],undefined);
    if(jobs.publish)assert.equal(jobs.publish.needs,"validate");
  }
});

test("content remains publishable, code and mixed builds fail closed",()=>{
  const files=new Map([["lib/reader.mjs",Buffer.from("approved")]]);
  const approved=buildFingerprint(files);
  for(const key of ["content/events.yml","src/images/poster.jpg","content/sermons.yml","content/sunday-school.yml"]){
    files.set(key,Buffer.from("content"));
    verifyBuild(buildFingerprint(files),approved);
    checkSource(files,approved);
  }
  for(const key of ["google/reader.mjs","src/index.njk","functions/api/contact.js","Dockerfile.google","package-lock.json","google/deployed-source.sha256"]){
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
    const module=await import(route==="sermons"?"../lib/sermon-archive.js":"../lib/weekly-bulletin.js");
    for(const host of ["pillarcbc.pages.dev","pillarcbc.org"]){
      const request=new Request("https://"+host+"/"+route+"/",{method:"POST"});
      const result=await module[func]({request,env:{}});
      assert.equal(result.status,405);
      assert.equal(result.headers.get("x-robots-tag"),host.endsWith("pages.dev")?"noindex":null);
    }
  }
});
