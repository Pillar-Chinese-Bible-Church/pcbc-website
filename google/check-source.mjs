// Compare only the immutable inputs. Content edits use the approved renderer.
// Never import modules from the candidate archive or execute any of its files.
import { realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readArchive, buildFingerprint, packaged } from "./mirror-source.mjs";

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

// Content releases require proof from the active Google production reader.
// The custom domain can still resolve to Pages before the DNS switch.
export async function activeBuild(request=fetch) {
  const reply=await request("https://pcbc-web-live-562809889891.web.app/assets/release.json?check="+Date.now(),{
    redirect:"error",credentials:"omit",cache:"no-store",signal:AbortSignal.timeout(20000)});
  const proof=await reply.json();
  assert.ok(reply.status===200 && !reply.redirected && /\bno-store\b/i.test(reply.headers.get("cache-control")||""));
  assert.ok(proof.version===1 && proof.branch==="live" && /^[a-f0-9]{40}$/.test(proof.revision));
  assert.match(reply.headers.get("x-pcbc-release")||"",/^[a-f0-9]{64}$/);
  const pin=reply.headers.get("x-pcbc-build");
  assert.match(pin||"",/^[a-f0-9]{64}$/);
  return pin;
}

if(process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const value=buildFingerprint(committedSource());
  if(process.argv[2]!=="--print") {
    // The isolated infrastructure replay runs from an independently pinned
    // package with all Git protocols disabled. CI always verifies the reader.
    const offline=!process.env.GITHUB_ACTIONS && process.env.GIT_ALLOW_PROTOCOL==="" &&
      packaged && packaged===process.env.PCBC_GOOGLE_BUILD;
    verifyBuild(value,offline?packaged:await activeBuild());
  }
  console.log(value);
}
