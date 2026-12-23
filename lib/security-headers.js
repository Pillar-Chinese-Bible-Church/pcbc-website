const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "form-action 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self' https://fonts.googleapis.com",
  "style-src-attr 'unsafe-inline'",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' https://i.ytimg.com",
  "frame-src https://challenges.cloudflare.com https://www.youtube-nocookie.com https://docs.google.com",
  "connect-src 'self' https://challenges.cloudflare.com",
].join("; ");

export const documentHeaders = {
  "Content-Security-Policy-Report-Only": contentSecurityPolicy,
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};
