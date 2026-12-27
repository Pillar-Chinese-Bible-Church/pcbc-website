# Google website rehearsal

For Phase 7.6, see [dual publishing](DUAL-PUBLISH.md) for the active production reader, mirror, release checks and local rehearsal. The earlier isolated preparation steps below remain available for testing. The mirror job can activate a release when run with its cloud identity.

## Prepare a private input

Use Node 22.24 or newer on an isolated worktree with locked dependencies. Verify remote main, remote live and the uncached deployed marker independently before choosing SOURCE. The importer reads a specific Git tree and refuses commits outside the local history. It cannot attest remote deployment.

```sh
npm ci
npm run check:contract
npm run check
node google/fields.mjs
node google/prepare.mjs import --source "$SOURCE"
node google/prepare.mjs import --source "$SOURCE" --out .cache/input
node google/prepare.mjs import --source "$SOURCE" --compare .cache/input
node google/prepare.mjs render --input .cache/input --out .cache/prepared
node google/prepare.mjs verify --input .cache/prepared
```

The input directory contains content.json, inventory.json and media/. Keep this directory private. It includes source photos used for resizing, the original payment QR, recently ended event records and JPEGs for reviewed emails. The current published data comes from eight settings groups and published events, lessons and sermons. The original schema files and validation apply. Preserve inline emphasis in the giving memo, including the two fields missing from Pages CMS. Review payee, email and QR together.

The Portal can supply the same JSON shape and media without a Git operation. The renderer runs from a temporary isolated directory and validates all links and production exclusions before exposing a completed output. It builds all localized pages when navigation, footer or other shared content changes. A failed run cannot overwrite an existing directory. Use --at with an ISO instant for repeatable clock tests and --renderer with the 64 hex digits of a verified build digest when available. Otherwise the code fingerprint reflects local inputs and the runtime. Compare prepared releases with --compare pointing to another prepared directory. Record the UTC capture time, source Git SHA, container digest and release marker in the private review record.

The public content revision hashes stable item IDs, order, data and media. The release ID also covers the source SHA, renderer, event boundaries and complete output file inventory. Restoring identical bytes may reuse a release ID. Keep subscriber delivery off during rehearsal. The private mirror job writes verified release history and the active pointer together. It has no subscriber job access.

## Subscriber event posters

A public, non-sample event whose end time is after the render instant can supply an already approved URL such as `/images/event-christmas-eve-2026-f7f8adf9b6099715.jpg`. The renderer preserves the exact row URL and raw file bytes. The slug must match the event, the next 16 lowercase hex characters must equal the beginning of the raw SHA256, and the full manifest hash must match the approved `media/<basename>` inventory entry. JPEG (.jpg or .jpeg), PNG and WebP are supported. The Portal's 5 MiB limit applies. Sanitize uploads before hashing and approval. The renderer decodes and checks the format and refuses EXIF, XMP and IPTC metadata. It does not rewrite images or guarantee removal of all possible metadata. A wrong slug or hash on a versioned poster aborts rendering. Other filenames continue to work as source artwork for page resizing and do not create an original public attachment. The subscriber verifier must reject attachments without an exact match.

New renders exclude expired and deleted event posters by default. An already public URL may need to keep working for old emails after a poster edit, expiry or rollback. To carry these forward, supply the exact previously published release ID from verified publication history and a local copy of its complete release. Repeat the option for multiple approved releases if needed.

```sh
node google/prepare.mjs render --input .cache/input --out .cache/next \
  --retain-posters "$PREVIOUS_PUBLIC_RELEASE_ID=.cache/previous-public"
```

Every referenced manifest and file inventory is checked against the provided pin. Copying is limited to valid versioned event poster URLs already present in those releases. An ordinary `--compare` never imports earlier content. Retention does not restore prior event pages, create new event records, or authorize delivery. The public release ID covers retained files. The current input content revision covers only the current records and media.

A release hash verifies integrity. Only the publisher's history can establish that a release was public and remains eligible for retention. Exclude drafts, private previews, withdrawn attachments and releases subject to deletion requests. Selection operates on all matching posters in each supplied release, including prior carry-forwards. Review that set before approval. A takedown requires a new publication without the affected sources and attention to caches and email copies. Previously emitted posters stay readable for the lifetime of the served release even when event pages expire. An older rollback bundle may lack newer poster paths. Prepare and verify a new recovery release with approved poster retention before switching. Keep the original public releases in protected storage. The mirror carries forward media from the previous approved release during publication. The reader performs no cross-release lookup. Copying large retained sets increases storage and renderer memory costs.

## Presentation and recovery

- Private preview must remain authenticated, including media. Never upload preview inputs to Firebase Hosting. Its public benchmark is restricted to a separately approved snapshot of existing public data.
- A prepared release consists of manifest.json and files/. Never serve the preparation root as a static directory. The reader serves only approved manifest entries and synthesizes the uncached /assets/release.json marker. The application uses America/Los_Angeles. The weekly bulletin stays on the latest eligible dated copy. The archive selects the correct week including rollover without a new deployment.
- The benchmark image requires RELEASE_ID at build time. Its RELEASE_DIR is /published. It verifies all bytes on startup and needs no GCP permissions. The separate reader accepts a local prepared RELEASE_DIR or a private WEBSITE_BUCKET with RELEASE_ID or WEBSITE_DATABASE. The active doc is website/active and the object prefix is releases/<releaseId>/. Configure a dedicated reader with read permissions confined to published website data. The staging project is fixed to pcbc-production. Restrict all access separately at IAM level.
- Public contact stays disabled in the isolated capture exercise. The private rehearsal accepts only CONTACT_MODE=capture, a fictional identity, CAPTURE_HOST, LIMITER_SALT and isolated LIMITER_DATABASE named pcbc-contact-limit-test or a suffixed test variant. The contactAttempts collection uses expiresAt for TTL and checks expiry at reservation. Real recipients, production storage grants and provider credentials are forbidden in a candidate. A trusted, tested transport binding for visitor addresses is a separate live prerequisite. Never trust arbitrary forwarded headers.
- To prepare a reverse overlay, use `node google/prepare.mjs export --input .cache/input --source "$SOURCE" --out .cache/reverse`. This writes only a private directory. Apply it to a separate recovery copy of that exact baseline after reconciliation. Preserve unmatched media, legacy Git references and unpublished/sample rows. Compare all edits and deletions, verify compatibility and simulate publication before any writer switch.
- `node google/rehearse.mjs` uses the approved migration commit already in local history. It exercises repeat imports, edits, removals, time changes, damage detection, rollback and the independent static fallback in temporary local storage.

## Owner review only

```sh
node google/hosting.mjs --site pcbc-web-review-562809889891 --reader phase7-site --contact phase7-form --out .cache/hosting-review
node google/hosting.mjs --site pcbc-web-review-562809889891 --reader phase7-site --contact phase7-form --out .cache/hosting-emergency --emergency .cache/benchmark --pin "$PIN"
node google/check-benchmark.mjs .cache/benchmark "$PIN"
sh google/package-review.sh "$PIN" .cache/review-source.tar.gz
```

These commands write local files only. The deployment operator must verify the separate project and Hosting target. The production-like reader handles every public page and does not serve raw source files. The alternative static emergency package provides service times, address, directions and email without scripts, forms, weekly selection, or Cloud Run. Never combine those Hosting directories. Rehearse the fallback independently before cutover.

## Anonymous measurement

Run only after the operator approves the specific benchmark deployment. The CLI and browser require the exact reviewed source, release, content and renderer. Use fresh evidence paths and never alter a pin to bypass a failed marker. The regional CLI uses only Node built-ins. Supply a non-identifying region and time window. One region at a time is sufficient. The browser uses installed Edge or Playwright Chromium and temporary anonymous profiles. It permits only first-party GETs and tests no form action.

```sh
node google/review/paired.mjs --region local --window weekend --rounds 15 --group html --evidence .cache/weekend.json
node google/review/paired.mjs --region local --window weekend --rounds 3 --group special --evidence .cache/special.json
node google/review/delivery.mjs .cache/delivery.json
node google/review/pages.mjs --out .cache/pages.json
node google/review/pages.mjs --assets --out .cache/images.json
node google/review/browser.mjs --region local --window weekend --rounds 10 --out .cache/browser
node google/review/report.mjs .cache/comparison.html .cache/delivery.json .cache/weekend.json .cache/special.json .cache/pages.json .cache/images.json .cache/browser/verified.json
```

Capture a separate weekday window. Compare only matching content, compression and redirect outcomes. Record any normalized-only differences, third-party exclusions and insufficient cohorts. Cloudflare can transform HTML in transit. Compare mail links using rendered browser results. Fresh contexts are not proof of cold starts. Correlate server logs before labeling a cold start. No baseline or synthetic event can substitute for an active live event.

Use a new local evidence directory for each deployed revision. The release pin covers content and renderer. It does not identify changes to the reader or CDN configuration. To label a report, pass a separate operator-confirmed JSON input containing `pin`, `sourceSha` and `deployment` with `revision` (Cloud Run service revision), `reader` (Git SHA) and `digest` (64 hex characters, without the sha256 prefix). Keep runtime revisions separate. Repeat with `--encoding gzip` for the HTTP comparison when checking transport performance. The delivery probe independently compares gzip and identity, localized aliases, proper redirects and uncached misses. It records selected response policy fields and never follows redirects.

## Staged production contact form

Keep the verification service and review renderer in place through review. The isolated hosting comparison found different proxy addresses for repeated Firebase requests. A direct Cloud Run call had one matching address in both forwarding headers. The staged production page therefore sends only its contact API calls directly to the regional URL. No additional load balancer or polling job is needed for this design.

- Build the separate `delivery` target from `Dockerfile.google` only for the dedicated `pcbc-website-form` service under `run-website-form`. Do not deploy it to the verification service. Confirm the actual regional URL against `formOrigin` before activation. Set `CONTACT_MODE=production`, `WEBSITE_ORIGIN=https://pillarcbc.org` and the canonical public `RECAPTCHA_SITE_KEY`. Supply `RESEND_API_KEY` and `LIMITER_SALT` from the two approved pinned Secret Manager versions. Do not log them.
- Only an approved production release should call `productionContact(output,release,key)` and use `deliveryPolicy(formOrigin).documentHeaders` for contact documents. Keep the preview on `reviewContact`. Check the canonical site, www redirect, matching public key and exact endpoint. The same-origin form action does not send messages. JavaScript uses the fixed HTTPS endpoint with credentials omitted and redirects disabled.
- The direct handler rejects unknown origins, extra forwarding hops, conflicting client addresses and Hosting proxy requests. Keep the default regional service URL available. CORS scopes browser access. A valid server-side reCAPTCHA assessment and the shared counter are still required. Origin checks alone cannot authenticate a visitor.
- The header behavior was measured on two IPv4 networks. Repeat the transport checks after changes to Google ingress and verify an IPv6 connection before general release. A missing or inconsistent forwarding chain disables submission. Do not loosen the check or trust the first address as a fallback.
- The synthetic inbox test was a private, one-use job with the approved recipient substituted outside the live handler. No delivery override exists in the production image. Do not submit to the normal inbox as a test. A failed cutover must disable the new sender and restore the previous Cloudflare page and form together.
