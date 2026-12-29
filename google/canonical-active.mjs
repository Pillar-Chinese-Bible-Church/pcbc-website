// Production-only reader. Pinned images retain their own entry point.
import assert from "node:assert/strict";
import { canonicalHandler } from "./canonical-reader.mjs";
import { productionConfig,verifyActiveForm } from "./canonical.mjs";
import { googleSource,releaseReader } from "./storage.mjs";
import { websiteFromRelease } from "./reader.mjs";
import { serve } from "./server.mjs";

export const activeDatabase = "pcbc-website";
export const activeBucket = "pcbc-production-published-562809889891";
export function activeConfiguration(env) {
  productionConfig(env);
  assert.equal(env.WEBSITE_DATABASE,activeDatabase);
  assert.equal(env.WEBSITE_BUCKET,activeBucket);
}

export function activeReader(env,request=fetch,clock=Date.now) {
  activeConfiguration(env);
  return activeFromSource(googleSource(env,request),env,clock);
}

// Shared lazy v1 handler. The shadow benchmark supplies a strictly pinned
// GET-only adapter. The live executable retains its production guards above.
export function activeFromSource(source,env,clock=Date.now) {
  const current=releaseReader(source);
  const key=env.RECAPTCHA_SITE_KEY;
  if(env.PREVIOUS_CONTACT_SHA) assert.match(env.PREVIOUS_CONTACT_SHA,/^[a-f0-9]{64}$/);
  let bound;
  return canonicalHandler(async()=>{
    // Never derive the public Git proof from the notification or candidate.
    // Read once per request. A concurrent switch affects only later requests.
    const fields=await source.activeFields();
    const pin=fields.releaseId.stringValue;
    assert.ok(pin);
    const release=await current(pin);
    for(const name of ["sourceSha","contentRevision","rendererDigest"])
      assert.equal(fields[name].stringValue,release.manifest[name]);
    const build=fields.websiteBuild?.stringValue;
    if(build!==undefined) assert.match(build,/^[a-f0-9]{64}$/);
    if(bound?.manifest===release.manifest && bound.build===build) return bound;
    await verifyActiveForm(release,key,env.PREVIOUS_CONTACT_SHA);
    const render=websiteFromRelease(async()=>release,clock,{RECAPTCHA_SITE_KEY:key});
    bound={manifest:release.manifest,render,build};
    return bound;
  });
}

if(import.meta.main) serve(activeReader(process.env));
