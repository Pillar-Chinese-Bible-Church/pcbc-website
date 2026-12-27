// Production-only reader. Pinned images retain their own entry point.
import assert from "node:assert/strict";
import { canonicalHandler } from "./canonical-reader.mjs";
import { productionConfig,verifyActiveForm } from "./canonical.mjs";
import { googleSource,releaseReader } from "./storage.mjs";
import { websiteFromRelease } from "./reader.mjs";
import { serve } from "./server.mjs";

export function activeReader(env,request=fetch,clock=Date.now) {
  productionConfig(env);
  assert.equal(env.WEBSITE_DATABASE,"pcbc-website");
  assert.equal(env.WEBSITE_BUCKET,"pcbc-production-published-562809889891");
  const source=googleSource(env,request);
  const current=releaseReader(source);
  const key=env.RECAPTCHA_SITE_KEY;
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
    if(bound?.manifest===release.manifest) return bound;
    await verifyActiveForm(release,key);
    const render=websiteFromRelease(async()=>release,clock,{RECAPTCHA_SITE_KEY:key});
    bound={manifest:release.manifest,render};
    return bound;
  });
}

if(import.meta.main) serve(activeReader(process.env));
