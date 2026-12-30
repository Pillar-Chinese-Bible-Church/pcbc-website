import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {parse} from "yaml";
import deployment from "../src/_data/deployment.js";
import {plan} from "../google/release-plan.mjs";
import {activeBuild,verifyBuild} from "../google/check-source.mjs";

test("only code builds, pure editorial work keeps its approval flow, and mixed changes fail",()=>{
  const before=new Map();
  const action=(...files)=>plan(before,new Map(files.map(p=>[p,Buffer.from("add")])),files);
  for(const p of ["src/index.njk","src/_data/homepage.yml","src/_data/site.yml","src/images/new.jpg","google/reader.mjs","src/assets/contact.js","google/contact-message.mjs","Dockerfile.google","lib/sermons.js"])
    assert.equal(action(p),"build");
  for(const p of ["content/events.yml","content/sermons.yml","content/sunday-school.yml","src/images/event-new.jpg","src/images/bulletin-new.jpg"]){
    assert.equal(action(p),"content");
    assert.equal(action("README.md",p),"content");
    assert.throws(()=>action(p,"google/reader.mjs"),/unapproved content/);
  }
  assert.throws(()=>action("schemas/event-v1.schema.json"),/Coordinate schema/);
  for(const doc of ["google/README.md","google/DUAL-PUBLISH.md","google/operations.md"]){
    assert.equal(action(doc),"reuse");
    assert.equal(action(doc,"google/deploy.py"),"build");
    assert.equal(action(doc,"content/events.yml"),"content");
  }
  for(const path of ["google/website_release/registry.py","google/README.md.js","google/nested/file.md","src/pages.md"])
    assert.equal(action(path),"build");
  assert.equal(action(),"skip");
  assert.equal(action("README.md","tests/check.test.js"),"reuse");
});

test("GitHub only checks pull requests or manual runs without deployment permissions",()=>{
  const data=parse(readFileSync(".github/workflows/check.yml","utf8"));
  assert.deepEqual(data.on,{pull_request:null,workflow_dispatch:null});
  assert.deepEqual(data.permissions,{contents:"read"});
  for(const job of Object.values(data.jobs)){
    assert.deepEqual(job.permissions??{}, {});
    assert.equal(job.environment,undefined);
  }
  assert.doesNotMatch(JSON.stringify(data),/id-token|google-github-actions|secrets\.|deploy\.py release/);
  const deploy=readFileSync("google/deploy.py","utf8")+readdirSync("google/website_release")
    .filter(file=>file.endsWith(".py")).map(file=>readFileSync("google/website_release/"+file,"utf8")).join("\n");
  assert.doesNotMatch(deploy+JSON.stringify(data),/subscriber-worker|subscriber-wake|resend\.com|--force|--allow-unauthenticated/);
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

test("the public release marker uses build-provided revision and branch, never preview success", () => {
  const target="c".repeat(40);
  const oldSha = process.env.CF_PAGES_COMMIT_SHA, oldBranch = process.env.CF_PAGES_BRANCH;
  try {
    process.env.CF_PAGES_COMMIT_SHA = target; process.env.CF_PAGES_BRANCH = "live";
    assert.deepEqual(deployment().release, { version: 1, revision: target, branch: "live" });
    process.env.CF_PAGES_BRANCH = "main";
    assert.equal(deployment().release.branch, "main");
    process.env.CF_PAGES_COMMIT_SHA = "invalid";
    assert.equal(deployment().release.revision, null);
  } finally {
    for (const [key, value] of [["CF_PAGES_COMMIT_SHA", oldSha], ["CF_PAGES_BRANCH", oldBranch]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test("the required check covers both jobs and runs each release check once",()=>{
  const {jobs}=parse(readFileSync(".github/workflows/check.yml","utf8"));
  assert.deepEqual(jobs.check.needs,["site","publisher"]);
  assert.equal(jobs.check.if,"always()");
  const [gate]=jobs.check.steps;
  for(const job of jobs.check.needs){
    const variable=job.toUpperCase();
    assert.equal(gate.env[variable],"${{ needs."+job+".result }}");
    assert.ok(gate.run.split("\n").includes('test "$'+variable+'" = success'));
  }

  const commands=steps=>steps.flatMap(step=>step.run?.trim().split("\n")??[]);
  const expected=["npm run check:contract","npm run check","npx --no-install playwright install --with-deps chromium",
    "npm run test:browser","python3 -I -B tests/test_website_deploy.py","python3 -I -B tests/publisher-v2/deployment.py",
    "node --test tests/publisher-v2/*.test.mjs"];
  const actual=jobs.check.needs.flatMap(job=>commands(jobs[job].steps)).filter(command=>command!=="npm ci");
  assert.deepEqual(actual.sort(),expected.sort());
});
