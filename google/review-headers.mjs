// Only the Enterprise-enabled Google review deployment uses these origins.
// Preserve the same reporting mode and all other reviewed site protections.
import { documentHeaders as live } from "../lib/security-headers.js";
const key = "Content-Security-Policy-Report-Only";
const directives = {
  "script-src": "https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/",
  "frame-src": "https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/",
  "connect-src": "https://www.google.com/recaptcha/",
};
const rules = live[key].split("; ").map(rule=>{
  const name = rule.split(" ")[0];
  if (!Object.hasOwn(directives,name)) return rule;
  if (!rule.includes("https://challenges.cloudflare.com")) throw new Error("Recheck Google contact CSP");
  return rule.replace("https://challenges.cloudflare.com",directives[name]);
});
export const documentHeaders = { ...live, [key]:rules.join("; ") };
// Only the contact document additionally enforces the three affected browser
// directives. A meta policy cannot set frame-ancestors or report-only rules.
export const contactPolicy = rules.filter(rule=>Object.hasOwn(directives,rule.split(" ")[0])).join("; ");

// Cross-origin delivery uses fetch only. Native submission is never a fallback.
export function reviewDelivery(env) {
  if(env.CONTACT_MODE===undefined || env.CONTACT_MODE==="verify-only") return false;
  if(env.CONTACT_MODE!=="review-delivery" || typeof env.RECAPTCHA_SITE_KEY!=="string" ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(env.RECAPTCHA_SITE_KEY)) throw new Error("Invalid review delivery configuration");
  return true;
}
export const directEndpoint="https://pcbc-website-form-562809889891.us-west1.run.app";
export function deliveryPolicy(origin) {
  if(origin!==directEndpoint) throw new Error("Wrong contact endpoint");
  const allow=policy=>policy.split("; ").map(rule=>
    rule.startsWith("connect-src ") ? rule+" "+origin : rule).join("; ");
  return {contactPolicy:allow(contactPolicy)+"; form-action 'none'",documentHeaders:{...documentHeaders,[key]:allow(documentHeaders[key])}};
}
