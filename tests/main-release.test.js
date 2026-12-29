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
  const deploy=readFileSync("google/deploy.py","utf8")+readdirSync("google/website_release")
    .filter(file=>file.endsWith(".py")).map(file=>readFileSync("google/website_release/"+file,"utf8")).join("\n");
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

test("failures remain visible in GitHub without a credential or checkout",()=>{
  const workflow=parse(readFileSync(".github/workflows/main-release.yml","utf8"));
  const failure=workflow.jobs["release-failure"];
  assert.deepEqual(failure.needs,["validate","release"]);
  assert.deepEqual(failure.permissions,{});
  assert.equal(failure.if,"always() && (needs.validate.result == 'failure' || needs.release.result == 'failure')");
  assert.equal(failure.steps.length,1);
  assert.equal(failure.steps[0].uses,undefined);
  const {run}=failure.steps[0];
  assert.match(run,/::error title=Website release failed::/);
  assert.match(run,/GITHUB_STEP_SUMMARY/);
  assert.match(run,/AUTOMATIC-RELEASE.md#recovery/);
  assert.match(run,/exit 1\s*$/);
});

test("the required check covers both jobs and runs each release check once",()=>{
  const {jobs}=parse(readFileSync(".github/workflows/check.yml","utf8"));
  const release=parse(readFileSync(".github/workflows/main-release.yml","utf8"));
  assert.deepEqual(jobs.check.needs,["site","publisher"]);
  assert.equal(jobs.check.if,"always()");
  const [gate]=jobs.check.steps;
  for(const job of jobs.check.needs){
    const variable=job.toUpperCase();
    assert.equal(gate.env[variable],"${{ needs."+job+".result }}");
    assert.ok(gate.run.split("\n").includes('test "$'+variable+'" = success'));
  }

  const commands=steps=>steps.flatMap(step=>step.run?.trim().split("\n")??[]);
  const validation=release.jobs.validate.steps.filter(step=>step.if==="steps.plan.outputs.action == 'build'");
  const expected=commands(validation).filter(command=>command!=="npm ci");
  const actual=jobs.check.needs.flatMap(job=>commands(jobs[job].steps)).filter(command=>command!=="npm ci");
  assert.ok(expected.includes("python3 -I -B tests/test_website_deploy.py"));
  assert.ok(expected.includes("npm run check"));
  assert.ok(!expected.some(command=>command.includes("test:rehearsal")));
  assert.deepEqual(actual.sort(),expected.sort());
});
