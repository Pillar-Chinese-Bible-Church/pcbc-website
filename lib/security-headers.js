// The HTML meta policy is part of the rolling reader contract. Old and new
// clients must both pass the same exact key, origin and script checks.
export const directEndpoint = "https://pcbc-website-form-562809889891.us-west1.run.app";
const videoFrames = "https://www.youtube-nocookie.com https://docs.google.com";
const verification = [
  "script-src 'self' https://www.google.com/recaptcha/ https://www.gstatic.com/recaptcha/",
  "frame-src https://www.google.com/recaptcha/ https://recaptcha.google.com/recaptcha/ " + videoFrames,
  "connect-src 'self' https://www.google.com/recaptcha/",
];
export const contactPolicy = verification.join("; ");

function headers(permissions, form = false) {
  const rules = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "frame-ancestors 'self'",
    "form-action " + (form ? "'none'" : "'self'"),
    "style-src 'self' https://fonts.googleapis.com",
    "style-src-attr 'unsafe-inline'",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' https://i.ytimg.com",
    ...permissions,
  ];
  // The verification badge can inject its own styling. Keep the stricter
  // reporting rule there, while always enforcing script and request origins.
  const enforced = form ? rules.map(rule => rule.startsWith("style-src ") ? rule+" 'unsafe-inline'" : rule) : rules;
  return {
    "Content-Security-Policy": enforced.join("; "),
    ...(form && { "Content-Security-Policy-Report-Only": rules.join("; ") }),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "SAMEORIGIN",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };
}

export const documentHeaders = headers(["script-src 'self'", "frame-src "+videoFrames, "connect-src 'self'"]);
export const verificationHeaders = headers(verification, true);

export function deliveryPolicy(origin) {
  if (origin !== directEndpoint) throw new Error("Wrong contact endpoint");
  const permissions = verification.map(rule => rule.startsWith("connect-src ") ? rule+" "+origin : rule);
  return {
    contactPolicy: permissions.join("; ")+"; form-action 'none'",
    documentHeaders: headers(permissions, true),
  };
}
// Pages Functions do not inherit the static _headers file.
export async function pagesAliasPolicy(request, pending) {
  const response = await pending;
  if (new URL(request.url).hostname !== "pillarcbc.pages.dev") return response;
  const headers = new Headers(response.headers);
  headers.set("X-Robots-Tag", "noindex");
  return new Response(response.body, { status: response.status, headers });
}
