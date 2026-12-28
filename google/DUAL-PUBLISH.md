# Phase 7.6 dual publishing

For routine releases follow [main website release](../AUTOMATIC-RELEASE.md). These are historical setup and recovery notes. Google and Cloudflare share one approved GitHub live SHA. Keep the existing subscriber worker, receipts and Portal approval. The Google copy has no subscriber or mail client.

| Workload | Dockerfile.google target | Environment |
|---|---|---|
| pcbc-website-live | canonical-active | CONTACT_MODE=production, WEBSITE_ORIGIN=https://pillarcbc.org, RECAPTCHA_SITE_KEY set to the canonical public key, WEBSITE_DATABASE=pcbc-website, WEBSITE_BUCKET=pcbc-production-published-562809889891 |
| website-mirror | mirror-retention | CONTACT_MODE=production, WEBSITE_ORIGIN=https://pillarcbc.org, same canonical RECAPTCHA_SITE_KEY, MIRROR_BUILD set to the exact image sha256 digest, existing RELEASE_CLEANUP and RELEASE_PINS preserved |
| phase7-site | reader | Existing review configuration. Retain the noindex v2 review marker for comparisons and retention. |
| pcbc-website-form | delivery | At approved cutover only, production mode and origin with the matching key. Keep secrets on this service only. |

No release build arguments, RELEASE_DIR or RELEASE_ID for canonical-active. Use the existing canonical Hosting target. Keep the frozen canonical image separately for fallback. Include google/canonical-active.mjs, google/canonical-reader.mjs, google/canonical.mjs, google/review-contact.js and the existing reader dependencies. Package google/ in the mirror image as before with the approved infrastructure retention directory. No dependency additions. No scheduled polling or second publisher.

## Handoff

1. Integrate the approved combined website tree, inventory and workflow together. Package the reviewed commit with the infrastructure dual publishing script. The mirror image requires google/deployed-source.sha256 from that trusted package. Never commit that generated file. Local historical fixtures use the earlier inventory. The production marker now supplies the verified build fingerprint. The new workflow must wait for the promoted SHA on Pages, run the Google copy, and confirm both destinations before success. Keep subscriber approval, delivery and retry gating separate. A successful job invocation alone proves nothing about publication.
2. Hold edits, approvals, expiry and promotion. Drain all previous job executions. Preserve the previous active and rollback pins, validated immutable production fallback image, original review job configuration, form configuration and recoverable Pages site. Verify the Pages marker is reachable without redirect and forbid indexing of the Pages alias in the hosting configuration. Old mirror images still check the apex and could replace a production bundle. Use only the new image after the switch.
3. Give the active reader read-only access to the website database and published objects. Give the mirror its existing job identity. During the approved hold, first render the current live SHA with the production mirror. A mode change forces this even if the SHA is unchanged. Confirm the v2 review marker, Firestore pointer, retained URLs and active Google v1 marker before routing traffic. Keep the frozen image available until the active service passes. Move the dedicated form service to canonical mode and verify the matching site key and origin before opening traffic. Do not send a test message without approval.
4. The shared pointer holds one release. The canonical reader rejects a missing or inconsistent pointer, review bundle, wrong public key or invalid form with an uncached 503. Every page binds its reads to one verified release. The v1 marker at `/assets/release.json?check=...` is uncached, uses the served manifest's Git SHA and returns the release ID in `X-PCBC-Release`. Previously cached HTML can take up to 60 seconds to converge. Verify representative pages after cache expiry. Weekly selection and event expiry continue between publications.
5. The mirror checks `https://pillarcbc.pages.dev/assets/release.json` before downloading, after rendering, and again with the current GitHub live head after upload immediately before activation. It refuses redirects, cached policy, oversized responses and stale revisions. An approved copy creates immutable objects, reads them back, then commits history and the active pointer together under Firestore preconditions. There is no distributed lock across GitHub, Pages and Firestore. Recheck both markers and the live head externally after activation. On mismatch, hold further work and resolve the discrepancy. Retry the copy alone against the still-approved live head. A later head supersedes the earlier notification.
6. During rollback, hold jobs and mail approvals. Verify the target's manifest, compatibility, issued media and history first. Restore the full matching production pointer with a generation precondition and preserve the displaced release. An old bundle may lack newer email media. Use a previously verified recovery bundle carrying those links if needed. A review-only pointer cannot serve canonical traffic. For a full reversal, route visitors back to the verified fallback and restore its form before reverting the shared pointer, job and form settings. Keep delivery paused until both destinations and receipts reconcile.

## Compatibility

The existing review reader at `cc0a53b` needs no image update for retention. Tested its archived reader code locally against a production bundle for `7a6354de`. The v2 response was no-store and noindex. Its release ID, Git SHA, content revision and renderer digest matched the manifest. Cleanup checks the release ID and Git SHA at the review URL. All three review contact pages remained noindex. The production client only enables delivery on the exact apex. A shared production bundle therefore disables submissions from the review URL. Continuing real review submissions in parallel would require a separate review rendering arrangement.

Keep the reader and mirror contact client and key in sync. The active reader checks the contact client digest and all three localized forms on each newly observed manifest. Stage a compatible reader and fallback under a hold for any future client or key rotation.

## Local rehearsal, 2026-12-27

Run `node --test tests/*.test.js` and `node google/rehearse-dual.mjs` with installed dependencies, Node 22 and both historical Git objects on this revision. Replay depends on the matching historical inventory. Re-record fixtures for a changed approved source inventory without weakening drift checks. All network interfaces in the rehearsal use local fixtures. The archive parser, renderer, mirror, storage adapters, active reader and review reader use the normal code paths. Firestore and Storage responses, timestamps and one receipt observer are simulated. The observer only counts distinct eligible revisions. This does not exercise the subscriber worker, hosted caches, credentials, DNS, IAM or mail providers.

| Observation | Served source | Fixture release prefix | Simulated receipts |
|---|---|---|---|
| First publish, event visible in three locales | c6585dc4 | d9babf07abef | 1 |
| Event and calendar expire, Pages still stale | c6585dc4 | d9babf07abef | 1 |
| Object upload 20 returns 503 | c6585dc4 | d9babf07abef | 1 |
| Pages changes immediately before activation | c6585dc4 | d9babf07abef | 1 |
| Copy alone retried successfully | 7a6354de | 966feacd0c2e | 2 |
| Duplicate job, unchanged | 7a6354de | 966feacd0c2e | 2 |
| Pointer rollback with approvals held | c6585dc4 | d9babf07abef | 2 |
| Restore verified second release | 7a6354de | 966feacd0c2e | 2 |

Node 22.24.0 passed 186 tests. Local replay took 12.47 seconds including 3.24 seconds for the first publish and 3.09 seconds for the successful retry. It made 17 simulated Pages checks and zero mail calls. The dated cover changed from `5d03aec5` to `b032fdf0` while the old immutable cover and expired event poster retained their bytes. Both markers agreed after each switch. The retry read and verified 301 already staged objects across attempts. A render crossing a content or calendar boundary can produce a new release ID. Investigate any incomplete older prefix separately and never force retention past an inconsistent inventory. Timings and pins are local evidence only.
