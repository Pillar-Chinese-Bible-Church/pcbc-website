import assert from "node:assert/strict";
export { verificationHeaders as documentHeaders, contactPolicy, directEndpoint, deliveryPolicy } from "../lib/security-headers.js";

export const apex="https://pillarcbc.org";
export const publicKey=/^[a-zA-Z0-9_-]{1,128}$/;
export function productionConfig(env) {
  assert.equal(env.CONTACT_MODE,"production");
  assert.equal(env.WEBSITE_ORIGIN,apex);
  assert.match(env.RECAPTCHA_SITE_KEY||"",publicKey);
  for(const name of ["RESEND_API_KEY","LIMITER_SALT","TURNSTILE_SECRET_KEY","RELEASE_DIR","RELEASE_ID","FIRESTORE_EMULATOR_HOST"])
    assert.ok(!env[name],"Unexpected active reader or mirror configuration");
}

// Only the archived reader uses these rehearsal modes.
export function reviewDelivery(env) {
  if(env.CONTACT_MODE===undefined || env.CONTACT_MODE==="verify-only") return false;
  if(env.CONTACT_MODE!=="review-delivery" || typeof env.RECAPTCHA_SITE_KEY!=="string" ||
      !publicKey.test(env.RECAPTCHA_SITE_KEY)) throw new Error("Invalid review delivery configuration");
  return true;
}
