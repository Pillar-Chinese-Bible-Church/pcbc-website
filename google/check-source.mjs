// Compare only the immutable inputs. Content edits use the approved renderer.
// Never import modules from the candidate archive or execute any of its files.
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readArchive, buildFingerprint } from "./mirror-source.mjs";

export function committedSource(ref="HEAD") {
  const git=(...args)=>execFileSync("git",args,{maxBuffer:64<<20,
    env:{PATH:process.env.PATH,GIT_NO_LAZY_FETCH:"1",GIT_ALLOW_PROTOCOL:""}});
  const revision=git("rev-parse","--verify",ref+"^{commit}").toString().trim();
  assert.match(revision,/^[a-f0-9]{40}$/);
  const archive=git("archive","--format=tar.gz","--prefix=pcbc-website-"+revision+"/",revision);
  return readArchive(archive,revision);
}

export function verifyBuild(actual,expected) {
  assert.ok(/^[a-f0-9]{64}$/.test(expected||"") && actual===expected,
    "No matching Google website build. Hold promotion until the matching images are verified.");
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const value=buildFingerprint(committedSource());
  if(process.argv[2]!=="--print") verifyBuild(value,process.env.PCBC_GOOGLE_BUILD);
  console.log(value);
}
