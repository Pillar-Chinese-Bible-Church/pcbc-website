import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {parse} from "yaml";
import {plan} from "../google/release-plan.mjs";
import {activeBuild,verifyBuild} from "../google/check-source.mjs";

test("only code builds, pure editorial work keeps its approval flow, and mixed changes fail",()=>{
  const before=new Map();
  const action=(...files)=>plan(before,new Map(files.map(p=>[p,Buffer.from("add")])),files);
  for(const p of ["src/index.njk","src/_data/homepage.yml","src/_data/site.yml","src/images/new.jpg","google/reader.mjs","functions/api/contact.js","Dockerfile.google","lib/sermons.js"])
    assert.equal(action(p),"build");
  for(const p of ["content/events.yml","content/sermons.yml","content/sunday-school.yml","src/images/event-new.jpg","src/images/bulletin-new.jpg"]){
    assert.equal(action(p),"content");
    assert.equal(action("README.md",p),"content");
    assert.throws(()=>action(p,"google/reader.mjs"),/unapproved content/);
  }
  assert.throws(()=>action("schemas/event-v1.schema.json"),/Coordinate schema/);
  assert.equal(action(),"skip");
  assert.equal(action("README.md","tests/check.test.js"),"reuse");
});

test("the shared queue only deploys main pushes and the deploy identity cannot be used by PRs",()=>{
  const data=parse(readFileSync(".github/workflows/main-release.yml","utf8"));
  assert.deepEqual(data.on,{push:{branches:["main"]}});
  assert.deepEqual(data.concurrency,{group:"publish",queue:"max"});
  assert.deepEqual(data.permissions,{contents:"read"});
  assert.equal(data.jobs.release.needs,"validate");
  assert.equal(data.jobs.release.environment,"production-release");
  assert.match(data.jobs.validate.if,/!github.event.forced/);
  const auth=data.jobs.release.steps.find(s=>s.id==="auth").with;
  assert.match(auth.workload_identity_provider,/website-main\/providers\/github$/);
  assert.equal(auth.service_account,"website-releaser@pcbc-production.iam.gserviceaccount.com");
  const deploy=readFileSync("google/deploy.py","utf8");
  assert.doesNotMatch(deploy+JSON.stringify(data),/subscriber-worker|subscriber-wake|resend\.com|--force|--allow-unauthenticated/);
  assert.deepEqual(data.jobs.release.steps.filter(s=>s.run?.includes("deploy.py")).map(s=>s.run.split("deploy.py ")[1].split("\n")[0]),["stage","restore","verify"]);
});

test("only an uncached Google marker can attest the active build",async()=>{
  const pin="c".repeat(64);
  const response=(headers={},proof={})=>Response.json({version:1,branch:"live",revision:"a".repeat(40),...proof},
    {headers:{"cache-control":"no-store","x-pcbc-release":"b".repeat(64),"x-pcbc-build":pin,...headers}});
  verifyBuild(pin,await activeBuild(async(url,options)=>{
    assert.equal(new URL(url).origin,"https://pcbc-web-live-562809889891.web.app");
    assert.equal(options.redirect,"error");
    return response();
  }));
  for(const bad of [response({"cache-control":"public"}),response({"x-pcbc-release":""}),response({"x-pcbc-build":""}),
    response({},{branch:"main"}),response({},{version:2}),new Response("",{status:503})])
    await assert.rejects(activeBuild(async()=>bad));
});
