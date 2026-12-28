// Historical isolated test image only. Operational delivery does not import it.
import assert from "node:assert/strict";
import { contact, limiter, firestoreCounters } from "./contact.mjs";
import { serve } from "./server.mjs";

const closed = () => Response.json({ code: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });

export function capture({ host, reserve, receive, trustedAddress, verify = token => token === "pcbc-fixture" }) {
  assert.ok(!/(^|\.)pillarcbc\.org$/.test(host));
  return contact({ host, trustedAddress, reserve, apiKey: "fixture",
    assessment: { siteKey: "fixture", verify: async token =>
      Response.json({ success: verify(token), action: "contact", hostname: host }) },
    async send(url, options) {
      const body = JSON.parse(options.body);
      assert.equal(url, "https://api.resend.com/emails");
      return receive(body);
    } });
}

// Phase 7.5 is a hard stop. The public benchmark may not accept real forms.
// Private rehearsal uses fixed fictional identity and never captures content.
export function candidate(env, store) {
  if (env.CONTACT_MODE !== "capture") return closed;
  assert.ok(!env.RESEND_API_KEY && !env.TURNSTILE_SECRET_KEY);
  assert.match(env.CAPTURE_HOST, /^[a-z0-9.-]+\.(run\.app|test)$/);
  return capture({ host: env.CAPTURE_HOST, reserve: limiter(store, env.LIMITER_SALT),
    trustedAddress: () => "192.0.2.1", receive: () => Response.json({ id: "simulated" }) });
}

if (import.meta.main) {
  if (process.env.CONTACT_MODE === "capture") {
    const { authorizedRequest } = await import("./credentials.mjs");
    serve(candidate(process.env, firestoreCounters(process.env.LIMITER_DATABASE, authorizedRequest(fetch))));
  } else serve(closed);
}
