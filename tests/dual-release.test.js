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
