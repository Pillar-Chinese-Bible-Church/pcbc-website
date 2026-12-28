// Run against a full checkout. Compare the entire unpublished range, including
// earlier merges, so a code push can never carry an unapproved Portal edit.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {appendFileSync,realpathSync} from "node:fs";
import {buildFingerprint,mutable} from "./mirror-source.mjs";
import {committedSource} from "./check-source.mjs";
import {digest,sha} from "./release.mjs";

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
  const live=git("rev-parse","refs/remotes/origin/live");
  const main=git("rev-parse","refs/remotes/origin/main");
  assert.match(live,sha);
  // A rerun after successful promotion may finish the copy, never republish.
  const base=live===target?prior:live;
  assert.match(base,sha);
  const before=committedSource(base),after=committedSource(target);
  const changed=git("diff","--no-renames","--name-only","-z",base,target).split("\0").filter(Boolean);
  let action="skip";
  if(main===target) {
    git("merge-base","--is-ancestor",base,target);
    action=plan(before,after,changed);
    if(live===target && ["build","reuse"].includes(action))action="verify";
  }
  const fingerprint=buildFingerprint(after);
  const previous=digest(before.get("google/review-contact.js"));
  console.log({action,live,target,fingerprint});
  appendFileSync(output,Object.entries({action,live,fingerprint,previous}).map(([k,v])=>k+"="+v+"\n").join(""));
}
