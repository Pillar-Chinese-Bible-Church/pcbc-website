// Constructed explicitly by the separate production entry point.
// The ingress adapter must independently establish the originating address.
// Never substitute a raw client-provided header or the immediate proxy address.
import assert from "node:assert/strict";
import { reviewAssessment, websiteAssessment } from "./assessment.mjs";
import { deliveryOrigin } from "./form-ingress.mjs";
import { contact, limiter, websiteCounters } from "./contact.mjs";
import { authorizedRequest } from "./credentials.mjs";

export function websiteForm({mode="production", siteKey, apiKey, salt, counters, trustedAddress, google, deliver}) {
  assert.ok(typeof apiKey==="string" && apiKey.trim().length>0);
  assert.ok(typeof salt==="string" && salt.trim().length>=32 && salt!==apiKey);
  for (const fn of [counters?.read,counters?.replace,trustedAddress,google,deliver])
    assert.equal(typeof fn,"function");
  const host=new URL(deliveryOrigin(mode)).hostname;
  const assessment=(mode==="review-delivery" ? reviewAssessment : websiteAssessment)(siteKey,google);
  const handle=contact({
    host, assessment, apiKey, trustedAddress,
    reserve:limiter(counters,salt),
    send(url,options) {
      assert.equal(url,"https://api.resend.com/emails");
      assert.equal(options.method,"POST");
      return deliver(url,{...options,redirect:"error"});
    },
  });
  return async (request, transport)=>{
    const result=await handle(request,transport);
    if(request.method!=="GET" || !result.ok) return result;
    return Response.json({...await result.json(),mode},{headers:result.headers});
  };
}

// Explicit construction only. The verification-only service never imports this.
// Trusted transport is supplied separately, never selected by an environment
// variable or by a visitor. Use separate transports for Google and Resend.
export function operationalForm(env, trustedAddress, request=fetch) {
  assert.equal(env.CONTACT_MODE,"production");
  const origin=deliveryOrigin(env.CONTACT_MODE);
  assert.equal(env.K_SERVICE,"pcbc-website-form");
  assert.equal(env.WEBSITE_ORIGIN,origin);
  assert.ok(!env.FIRESTORE_EMULATOR_HOST && !env.TURNSTILE_SECRET_KEY);
  const google=authorizedRequest(request);
  return websiteForm({mode:env.CONTACT_MODE,siteKey:env.RECAPTCHA_SITE_KEY, apiKey:env.RESEND_API_KEY,
    salt:env.LIMITER_SALT, counters:websiteCounters(google),trustedAddress,google,deliver:request});
}
