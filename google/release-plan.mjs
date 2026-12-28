// Classify the main push. Editorial records are never deployed from Git.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {appendFileSync,realpathSync} from "node:fs";
import {buildFingerprint,mutable} from "./source-inventory.mjs";
import {committedSource,activeBuild} from "./check-source.mjs";
import {sha} from "./release.mjs";

export function plan(before,after,changed) {
  if(!changed.length)return "skip";
  const content=changed.filter(p=>mutable(p)||p.startsWith("content/"));
  const updated=buildFingerprint(before)!==buildFingerprint(after);
  if(content.length){
    assert.ok(!updated,"Separate code changes from unapproved content before automatic release");
    return "content";
  }
  if(changed.some(p=>p.startsWith("schemas/")))throw Error("Coordinate schema releases with the Portal");
  return updated?"build":"reuse";
}

if(process.argv[1] && realpathSync(process.argv[1])===import.meta.filename) {
  const git=(...args)=>execFileSync("git",args,{encoding:"utf8"}).trim();
  const {GITHUB_SHA:target,GITHUB_OUTPUT:output,PRIOR_PUSH:prior}=process.env;
  assert.match(target,sha);
  assert.equal(git("rev-parse","HEAD"),target);
  const main=git("rev-parse","refs/remotes/origin/main");
  assert.match(prior,sha);
  const before=committedSource(prior),after=committedSource(target);
  const changed=git("diff","--no-renames","--name-only","-z",prior,target).split("\0").filter(Boolean);
  const fingerprint=buildFingerprint(after);
  let action="skip";
  if(main===target){
    git("merge-base","--is-ancestor",prior,target);
    action=plan(before,after,changed);
    // A newer merge may have overtaken an earlier deployment. A docs-only
    // merge must pick up previously unshipped code if the build is behind.
    if(action==="reuse")action=await activeBuild()===fingerprint?"skip":"build";
  }
  console.log({action,target,fingerprint});
  appendFileSync(output,"action="+action+"\nfingerprint="+fingerprint+"\n");
}
