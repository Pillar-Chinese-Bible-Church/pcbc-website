# Contact form delivery

Visitors use the localized [contact page](https://pillarcbc.org/contact/). Every topic goes to **info@pillarcbc.org**. The server sends through Resend from `website@pillarcbc.org` and uses the visitor’s validated email for Reply-To. Google Workspace receives the mail. Resend processes the message for delivery.

## Production boundary

Firebase Hosting and the website reader serve the page. The browser checks readiness and submits directly to the regional HTTPS endpoint defined in [form-ingress.mjs](google/form-ingress.mjs). Keep `/api/contact` on the dedicated `pcbc-website-form` service. A bare browser GET to that endpoint can return 403 because the request lacks the required origin.

| Setting | Expected value |
| --- | --- |
| Cloud Run identity and image target | `run-website-form`, `delivery` |
| `CONTACT_MODE`, `WEBSITE_ORIGIN` | `production`, `https://pillarcbc.org` |
| `RECAPTCHA_SITE_KEY` | Same public key in the website render, reader and form, restricted to the production hostname |
| `RESEND_API_KEY` | Pinned Secret Manager version of a sending-only key limited to the church domain |
| `LIMITER_SALT` | Separate pinned private secret of at least 32 characters |

Keep both secrets on the delivery service only. The form needs assessment permission and narrowly scoped counter access. Do not grant writes to website content, Contacts or Dashboard. Keep secret values and visitor data out of source, diagnostics and support requests.

- The [ingress check](google/form-ingress.mjs) requires the exact origin and consistent single-hop client address evidence. Do not proxy submissions through Hosting or relax address checks to compensate for routing changes.
- The [limiter](google/contact.mjs) reserves up to five attempts in a one-minute window using conditional writes. `pcbc-website-form-limits/contactAttempts` uses daily keyed hashes of normalized addresses as record IDs. Only counts and expiration times are stored. The application checks expiry immediately. Firestore TTL on `expiresAt` removes old counters later.
- [Google reCAPTCHA](google/assessment.mjs) must return a valid token for `pillarcbc.org`, action `contact` and score from 0.5 to 1. Verification, rate limits and the fixed recipient are server enforced.
- Keep the Resend sending domain verified and preserve its DNS records alongside Google mail records. The domain's DNS provider does not deliver form mail.

A 503 with `verification_unavailable` means a reservation or verification check failed before mail handoff. The form keeps the text and offers verification again. This checks readiness only. The visitor must press Send to obtain a fresh token and submit. A lost response, a legacy `unavailable` result or a provider error leaves delivery uncertain. Never automatically replay a submission.

## Rendering and rollout

Eleventy renders [the form](src/contact.njk) and [its browser script](src/assets/contact.js) directly. A local build uses the placeholder public key `offline`. The direct renderer passes the configured public key and includes it in the preview fingerprint. The secret keys stay on the form service.

The public reader enforces a page-specific Content Security Policy. Only the contact pages add the verification and delivery origins. The verification badge may use inline styling, so a stricter style rule there remains report-only. Keep the exact HTML meta policy compatible with the previous reader during rollout.

Stage the reader with `PREVIOUS_CONTACT_SHA` equal to the SHA-256 of the previously served browser script. The reader checks either that exact script or its bundled script alongside the key and localized pages. A mismatch makes the release unavailable. Do not use a generic pin or disable the check.

## Test and recover

1. Run `npm run check`, `node --test tests/google-form-flow.test.js tests/google-form-ingress.test.js` and `npm run test:browser` with simulated providers. Never put real credentials in a local build.
2. Follow the [release procedure](AUTOMATIC-RELEASE.md). Open each language on the canonical site. Check mobile layout, direct-email fallback, browser readiness and the loaded reCAPTCHA client without submitting. Confirm the reader and form use the same approved key. Check the redirect from www.
3. A live submission delivers real mail. Obtain explicit approval for a single labeled test and coordinate with the church inbox owner. Check the inbox, spam folder and Reply-To. Provider acceptance alone cannot prove arrival.
4. For a 403, check origin and forwarding evidence. For a 429, wait for the limit to expire. For an unavailable form, verify the current revision, service identity, key restrictions, counter database, secret version access and Resend domain status. Never log a message, address, token or secret. A timeout can occur after acceptance. Check delivery status before a retry.
5. Recover with a mutually compatible Google reader, rendered client and form service. Preserve the counter database and mail DNS. Verify readiness again before resuming use.

The former hosting provider’s form, widget and counter database have been retired. Historical rehearsal code cannot be used as a delivery fallback.

### Input errors

Blank names and messages shorter than ten characters after trimming stop before verification. On HTTP 400 the service can return `invalid` with the field `name`, `email`, `topic` or `message`. Use only the page’s localized instructions and focus the relevant control. A lost delivery response stays uncertain. Never resend automatically.
