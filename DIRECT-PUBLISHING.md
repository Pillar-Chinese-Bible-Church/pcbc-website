# Private website publisher contract

See [published collections, storage migration and recovery](google/COLLECTIONS.md) for storage format 3. The private API and approval process remain unchanged.

Server-to-server HTTPS only. Use a Google identity token for the exact Cloud Run service URL as audience, in Authorization Bearer. Disable unauthenticated invocation. Keep Cloud Run IAM checks enabled. Do not forward browser tokens, expose these routes in Firebase or log bodies. Dashboard validates the user, scope, draft version and approval. Server responses are private, no-store JSON.

| Private Cloud Run resource | PUBLISHER_MODE | Runtime | Only invoker |
|---|---|---|---|
| pcbc-website-publisher service | portal | run-publisher | run-portal |
| pcbc-website-history service | history | run-website | run-subscriber |
| pcbc-website-expiry service | expire | run-publisher | dedicated scheduler identity |
| website-mirror job repurposed for re-render only | rebuild | run-publisher | website-releaser |

Each service uses the same publisher image. The history mode rejects all writes. Expiry mode accepts only the fixed expiry operation. None invoke the subscriber worker. The dedicated scheduler invokes expiry. Check the active service identity and delivery mode after each deployment. Do not grant any other identity portal invocation. Cloud Run IAM is the authentication boundary.

## JSON API

- GET `/v1/active` returns `{releaseId, sourceSha, previousSha, approvalId, expiredAt, contentRevision, content}`. In Portal mode it also returns `build`, the 64-character lowercase hex website fingerprint on the active pointer. Active content is `{version:2,sourceSha,events,sermons,lessons}`. The renderer combines these records with the [eight Git settings files and artwork](README.md#static-content-in-git). Each collection is `{version:1,items:[...]}` in website order. No drafts, samples or YAML.
- GET `/v1/revision/{sha}` returns the published snapshot for that 40 lowercase hex sourceSha, including `{sourceSha,previousSha,approvalId,expiredAt,content}`. approvalId is the exact UUID for a Portal publication or null. expiredAt is the server epoch in milliseconds only on expiry revisions and null otherwise. The handoff root is the last verified live SHA. Its previousSha is null. A code rebuild preserves the editorial sourceSha. Historical reads retain their original content version, which can differ from the active representation for the same revision. Compact v1 records store a `settingsRef` digest. The history reader verifies and expands that reference from [legacy-settings.json](google/legacy-settings.json). Keep this fixture immutable and separate from the current static settings.
- GET `/v1/media/{basename}?revision={sha}` returns `{content:"base64"}` for an image referenced in that exact snapshot. Use a plain file basename without directory components.
- POST `/v1/preview` accepts `{baseReleaseId,collection,key,row,media}` and returns `{previewDigest,sourceSha,baseReleaseId,build,pages?}`. baseReleaseId is the 64 lowercase hex active release. Collection is events, sermons or lessons. Key is the exact slug, date or lesson id. Row is the complete public row with published true or null for removal. Only one row can change. Media is optional, an object keyed by basename with plain padded base64 values. Only attach the approved record's new images. JPEG bulletin files use bulletin-{64hex}.jpg. Event files use event-{slug}-{16hex}.{jpg,jpeg,png,webp}. Limit each bulletin JPEG to 250,000 bytes and each event image to 5 MiB, HTTP JSON body to 24 MiB and each stored document to under 900,000 bytes. Legacy inline releases apply the limit to the entire archive.
- POST `/v1/render` takes the same body plus `path` and optional `previewDigest`. It performs a fresh verified render of one permitted page and returns `{html,previewDigest,sourceSha,baseReleaseId}`. Pass the original digest when reviewing an existing preview. Do not send `pages` or `build` as request fields.
- POST `/v1/publish` requires the exact preview body plus `previewDigest` (64 lowercase hex) and `approvalId` (UUID). Returns `{sourceSha,releaseId,contentRevision,previousSha,approvalId,expiredAt}`. On a lost response, send the identical body with the same approvalId. A retry returns the original receipt without activating again, even if a later publish won. Verify the current public marker before any notification. Do not notify for a retry of a superseded approval.
- POST `/v1/expire` on the expiry service takes `{}` only. Removes public events ended at least seven days before server time. Preserves expired poster URLs and all sermons. No mail.
- POST must use application/json. Errors use `{error:string}` with 400 invalid, 404 missing, 409 stale or conflicting, 413 too large, 503 unavailable. For an unapproved stale draft, refresh active and obtain a fresh preview. Reconcile any existing approval before requesting another. Budget 600 seconds for a full render, verified staging and activation. GETs never publish.

## Data-only approvals

The Portal identifies an enabled data writer by `previewVersion: 2` and `previewEpoch` on the private active response. A pause reports `publishingPaused: true`. An approved preview must still match the base release, build and epoch, and its exclusive `validUntil` deadline in milliseconds must be in the future. Keep these fields with the private review. The POST body stays unchanged.

A successful publisher response must match the requested approval ID, previous revision and target revision. A matching receipt proves a commit. Only the subscriber worker needs to confirm public visibility for delivery. A stale receipt from an older edit never authorizes mail about the current site.

## Private preview pages

The optional `pages` object maps exact resolved paths to inert HTML from the same verified preview build. Use the root locale or the `/en` and `/zh-hant` prefixes. Include trailing slashes. An event uses `/events/{slug}/` or the locale homepage on deletion. A lesson uses `/sunday-school/{id}/`. A sermon uses `/sermons/{date}/` and its `bulletin/` subpage when present, or `/sermons/` on removal. Missing pages are skipped. If the serialized map exceeds 2 MiB in UTF-8 it is omitted. Older publishers may omit both build and pages.

Keep the response with its immutable proposal in private Dashboard storage. Validate authorization, path, preview identity, active release ID and active build before reuse. If the map is absent or lacks the path, use the digest-bound render fallback. A changed build or base requires fresh review. The data publisher can reuse a server-generated preview proof from the existing private cache. It validates the proposed row against the current base, build, exact content and time window. It can use verified original image hashes for unchanged media. A miss repeats the preview verification and requires the same digest. A full publisher can reuse its private rendered build instead.

Both paths strip scripts, active links, frames, forms and remote resources. Render inside the protected sandbox with the checked inline CSS. Resolve `/images/{basename}` against the proposal or the approved private history. Lesson media slots contain only the fixed comments `<!--pcbc-preview-video-->` and `<!--pcbc-preview-slides-->` when the respective player exists. Only Dashboard may populate these slots from independently validated draft media with its restricted frame policy. Never expose the bundle through public hosting or a shared cache.

## Packaging

Select images and retention modules using the [reviewed release profile](DATA-PUBLISHING.md). For data publishing, the private target is `direct-v2` and the reader is `canonical-rendered`. The publisher needs read and create access under `published-assets/`. Keep variant deletion disabled until a separate retention review.

For the full profile, use Node 22. From the checked-out committed source run `node google/check-source.mjs --print > google/deployed-source.sha256`. Supply the existing four hash-checked retention files as in google/deploy.py. Build `docker build -f Dockerfile.google --target direct -t IMAGE .`. Use the website-mirror registry package, digest-pinned, without command overrides. Keep the canonical-active and delivery images as the public reader and form. Only the private services and job use direct.

Set PUBLISHER_MODE per table, CONTACT_MODE=production, WEBSITE_ORIGIN=https://pillarcbc.org, RECAPTCHA_SITE_KEY to the current public key, MIRROR_BUILD to the full sha256 image digest including prefix. Use the existing named Firestore database pcbc-website and published bucket pcbc-production-published-562809889891. Grant run-publisher read, create and compare-and-swap writes in that database, and read plus create-only under releases/ and publisher-media/ in that bucket. Retention uses existing guarded permissions. History requires read-only access to the same database and media prefix. The release workflow expects run-website on history, with read-only access. Scope service invocation to the principals in the table. No new secrets. Give each rendering instance 2 CPUs, 2 GiB or more, concurrency 1, and 900s timeout. Preserve existing RELEASE_CLEANUP and RELEASE_PINS only on the job or the approved expiry service.

## Historical bootstrap and ongoing recovery

The one-time handoff verified the original source, content revision and media against [direct-seed.json](google/direct-seed.json). It saved approved originals under `publisher-media/` by SHA-256. Preserve this historical evidence. Subsequent rebuilds use active Firestore records, verified media and Git-managed static content. Never reimport a Git collection or rerun bootstrap to repair production.

The [release runbook](AUTOMATIC-RELEASE.md#recovery) describes staged failures and image compatibility. A rollback image must support both current v2 editorial snapshots and reconstructed historical v1 records. Check the actual release-cleanup configuration on the rebuild job and expiry service. Daily removal of ended events and abandoned preview builds is independent of published file retention. Never apply a bucket-wide age rule to published releases or original media.

The release history, websiteRevisions/{sourceSha}, websiteApprovals/{approvalId} and active pointer update together with an exact update-time precondition. Existing history stays immutable. Approval retries are bound to the canonical request. Only the original receipt is returned after a lost reply. A job and a Portal approval racing on the same snapshot cannot both commit. Cleanup preserves the existing checked plan, rollback, pins, grace period and holds, now using the production marker with a release and build header. It does not depend on the review reader.

## Writer coordination and interrupted staging

Portal activation, expiry, code re-render and release cleanup share `website/publisherLease`. Previews and reads do not acquire the publisher lease or upload a public release. After rendering, a writer compares and swaps the idle or expired lease with its own random token and release ID. Cleanup uses the same lease with candidate `cleanup`. The writer re-reads the exact original active document under the lease before creating any media or release object. A conflicting writer stops before upload. Each batch checks the token and Firestore-assigned update time. The final commit fences that same lease generation and the original active update time while writing approval, history and the new pointer and releasing the lease.

A crashed owner stops blocking the next request after ten minutes from the Firestore lease update time. Uploads and activation stop starting one minute earlier to leave time for bounded calls to drain. There is no automatic extension, watcher or queued replay. A later invocation replaces an expired owner with a conditional write. An old writer cannot release a newer lease or activate after losing ownership. On ambiguous failures, compare `websiteApprovals/{approvalId}` and the public history first. The same request and UUID recover the original result even if activation raced a stale-base or changed-build check.

Each previously unseen full release gets a private `websiteStaging/{releaseId}` record with the expected marker and file count before the first release upload. This record is diagnostic only. It cannot authorize a read, delivery, rollback, promotion or deletion. The original Firestore role must permit reads and conditional updates of the lease and create/read of these staging records. No delete permission on those documents or change in the public reader is required.

The publisher budgets nine minutes from request arrival (or rebuild start)
for website writes. Rendering and retention work consume that budget before
the lease is acquired. The earlier of the request deadline and the lease's
write cutoff limits storage calls, backoff, lease checks and activation.
Receipt recovery and conditional lock release can still run after that cutoff.

Each create-only upload of original media or release files has up to 30 seconds.
Verification reads have up to five seconds. On a timeout, network interruption
or transient HTTP error, the publisher retries that object operation up to
twice, waiting 250 ms then 500 ms and checking the lease before each retry.
If the final upload response is uncertain and time remains, the publisher
rechecks the lease and reads the object. Only a matching SHA-256 digest allows
staging to continue. Missing, unreadable or mismatched objects stop publication.

Under `websiteStaging`, failed attempts include the operation, failure category,
HTTP status when available, duration, byte count, attempt and retry decision.
Successful uploads taking at least five seconds and successful retries also
log timing and size. A verified recovery after an ambiguous failure emits
`verifiedAfterFailure`. Logs omit object paths and content.
Storage retries never repeat activation or request subscriber delivery.

### Handling a retention hold

1. Pause cleanup. Confirm no legacy mirror or independent cleanup runner is active. Inspect the lease, active, rollback, pins, `website/retention.pending`, history, approval and staging record. Leave a live lease alone. Record the object names, sizes, generations and digests of the affected release before intervention.
2. If activation succeeded, reconcile the original receipt and current marker. Never replay a notification or force a pointer change. If staging was interrupted with an unchanged base and the approval is still valid, retry the same approved input and UUID after release or expiry. Rebuilds must use the same approved image and content. Matching objects are re-read and verified without overwrite. Missing objects are filled in and the manifest is written last. Stop if the target digest differs, the approval was withdrawn or the base changed.
3. An abandoned partial upload or complete release without publication history remains a hold. A new request can acquire the free lease and publish a different valid candidate, but it cannot turn old staged bytes into approved history. Do not create synthetic receipts or bypass invalid inventory checks. If a retry cannot safely complete it, freeze writers, verify backup and protection status, and have an authorized operator independently review a generation-specific reconciliation plan for only the unreferenced prefix. Never delete an active, rollback, pinned, previously served or held generation. If retirement itself was interrupted, reconcile the exact pending fingerprint and retained manifest with the infrastructure runbook before clearing the hold.
4. Verify the protected releases, public marker and retained media again. Resume cleanup only after a clean dry run. Keep the staging evidence. Never run the old independent cleanup entry point beside a direct writer.

The event image limit is 5,242,880 decoded bytes. Padded base64 is 6,990,508 characters at the limit. The 7,000,000-character preliminary bound is followed by an exact decoded-size and canonical base64 check. Bulletin JPEGs retain their smaller 250,000-byte limit.
