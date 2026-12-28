export { verificationHeaders as documentHeaders, contactPolicy, directEndpoint, deliveryPolicy } from "../lib/security-headers.js";

// Only the archived reader uses these rehearsal modes.
export function reviewDelivery(env) {
  if(env.CONTACT_MODE===undefined || env.CONTACT_MODE==="verify-only") return false;
  if(env.CONTACT_MODE!=="review-delivery" || typeof env.RECAPTCHA_SITE_KEY!=="string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(env.RECAPTCHA_SITE_KEY)) throw new Error("Invalid review delivery configuration");
  return true;
}
