// Authenticate using the form runtime's workload identity.
// No visitor name, email, message, IP or reCAPTCHA token in logs.
import assert from "node:assert/strict";

const review="pcbc-web-review-562809889891.web.app";
const endpoint="https://recaptchaenterprise.googleapis.com/v1/projects/pcbc-production/assessments";

// Never derive the expected token hostname from request headers.
export function reviewAssessment(siteKey, authorizedFetch) {
  return assessment(review, siteKey, authorizedFetch);
}

export function websiteAssessment(siteKey, authorizedFetch) {
  return assessment("pillarcbc.org", siteKey, authorizedFetch);
}

function assessment(host, siteKey, authorizedFetch) {
  assert.match(siteKey ?? "",/^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(typeof authorizedFetch,"function");
  return {
    siteKey,
    async verify(token) {
      const response=await authorizedFetch(endpoint,{
        method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({event:{token,siteKey,expectedAction:"contact"}}),
      });
      if(!response.ok) return new Response(null,{status:503});
      const {tokenProperties,riskAnalysis}=await response.json();
      const score=riskAnalysis?.score;
      const success=tokenProperties?.valid===true &&
        tokenProperties.hostname===host && tokenProperties.action==="contact" &&
        Number.isFinite(score) && score>=0.5 && score<=1;
      return Response.json({success,hostname:host,action:"contact"});
    },
  };
}
