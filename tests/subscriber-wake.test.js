import assert from "node:assert/strict";
import { readFileSync,readdirSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";

test("GitHub has no editorial, expiry, notification or promotion path",()=>{
  const files=readdirSync(".github/workflows").filter(p=>/\.ya?ml$/.test(p));
  assert.deepEqual(files.sort(),["check.yml","main-release.yml"]);
  const scripts=readdirSync("scripts");
  for(const retired of ["publish.sh","portal-publish.mjs","publish-content-expiry.mjs"]) assert.ok(!scripts.includes(retired));
  const source=files.map(p=>readFileSync(".github/workflows/"+p,"utf8")).join("\n");
  const workflow=parse(readFileSync(".github/workflows/main-release.yml","utf8"));
  assert.deepEqual(workflow.jobs.release.permissions,{contents:"read","id-token":"write"});
  assert.match(workflow.jobs.release.if,/WEBSITE_DIRECT_RELEASE == 'enabled'/);
  for(const entry of [source,...["deploy.py","release-plan.mjs","source-inventory.mjs","check-source.mjs",
    ...readdirSync("google/website_release").filter(n=>n.endsWith(".py")).map(n=>"website_release/"+n)]
    .map(n=>readFileSync("google/"+n,"utf8"))])
    assert.doesNotMatch(entry,/refs\/(?:remotes\/origin|heads)\/live|publish\.sh|subscriber-worker|pages\.dev|pcbc-web-review|git push|create-github-app-token|repository_dispatch|workflow_call|pull-requests: write/);
});

test("direct publisher never invokes a network source adapter or mail worker",()=>{
  for(const name of ["direct.mjs","direct-activation.mjs","direct-content.mjs","direct-render.mjs"]){
    const src=readFileSync("google/"+name,"utf8");
    assert.doesNotMatch(src,/githubSource|importTree|importPublic|confirmLive|subscriber-worker|pages\.dev|api\.github|resend\.com/);
  }
  assert.match(readFileSync("Dockerfile.google","utf8"),/FROM retained-renderer AS direct[\s\S]*ENTRYPOINT \["node", "google\/direct.mjs"\]/);
});
