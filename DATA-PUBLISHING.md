# Website publishing and rollback

See [published collections, storage migration and recovery](google/COLLECTIONS.md) for storage format 3. The private API and approval process remain unchanged.

The website has three [release profiles](google/website_release/__init__.py). The checked-in value is part of the source fingerprint. A reviewer can tell which reader and publisher a merge will deploy. Neither Portal input nor a runtime feature flag selects the profile.

| PROFILE | Public reader | Private writer | Use |
| --- | --- | --- | --- |
| full | canonical-active | direct | Existing site and publication |
| reader | canonical-rendered | direct | Verify on-demand HTML while maintaining full releases |
| data | canonical-rendered | direct-v2 | Edit approved data without building an entire site |

## Publishing a change

A successful [data approval](DIRECT-PUBLISHING.md#data-only-approvals) confirms a Firestore commit. The Portal can finish while the public site is slow. A request reaching the reader sees the new version and uses a fresh page cache. Shared HTML may take up to 30 seconds to refresh. The subscriber worker checks the public site separately before sending. A delayed page should never prompt a second publication.

## Before enabling data edits

1. Review and release the Portal's preview, retry and subscriber changes independently. Check the active approval queue and reconcile pending publications. Keep the original receipt and delivery decision when a request times out.
2. From the same infrastructure commit, verify the four retention module hashes and OCI manifest in [the reviewed pin](google/website_release/retention-data.json). The private source image must be available by digest in the website-mirror package, protected by the tag `pcbc-retention-source-v2`. Keep the legacy retention source protected as well. Never copy the module source into this public repository.
3. Apply only the reviewed scoped read and create grants on `published-assets/` for the publisher. Verify the public reader has object read access. Check the bucket, three private services, expiry schedule, rebuild job, subscriber worker, backup, release pins and independent rollback digest. Start with deletion of data-only media disabled.
4. Release the reader profile first. Verify the same revision on the apex and Hosting origin and the header `X-PCBC-Direct-Version: 1`. Compare every public path, including original and resized images, redirects, search, contact, calendar and weekly pages. A good marker alone cannot demonstrate all deferred storage reads. Verify loading performance through Hosting and check that anonymous private calls fail.
5. After approval, stop accepting new editorial decisions for the handoff, let active writers and expiry drain and check there is no pending preview approval. Change only the reviewed profile to data. The release driver requires the compatible reader. It stages the service group by digest and builds a full base from the latest approval. Before reopening editing, require version 1, writer version 2, no frozen header, matching build and unchanged editorial revision. Check that none of the old revisions receives traffic.
6. Verify a reviewed edit and a repeat of its receipt. Expect direct version 2 and writer version 2. Check public pages and the subscriber checkpoint separately. Confirm the first normal expiry run and inspect the retention plan. Grant variant deletion only after a separate review of candidate generations and protected references.

## Later code releases

Ordinary editorial approvals have no deploy step. A code release needs a compatible full base. When the current writer is enabled, the release driver checks both origins and the exact current job. It temporarily sets the prior job to recover mode with the current release ID, runs it once, waits for that execution and restores the normal job settings. The recovered page remains public. Publishing and expiry writes wait until activation. A new approval, an incomplete restore or an uncertain execution stops deployment.

The recovered version must be a full release with the same revision and build, and the header `X-PCBC-Publication-Frozen: 1`. Only then can the new images be installed. The new rebuild replaces the static base, clears the hold and marks the writer enabled. Approval IDs, editorial history and delivery receipts must not be regenerated to deploy code.

## Failure handling

- Before the switch to data edits, restore the previous serving images only if the proof and recorded generations are unchanged. See [automatic release recovery](AUTOMATIC-RELEASE.md#recovery).
- Once data edits exist, an older full release can lose changes. Keep the compatible reader live. Recover with the exact current private image, mode `recover` and `RECOVERY_RELEASE_ID` pinned to the approved release. Verify the frozen page, revision, media, calendars and subscriber checkpoint. Never run a legacy publisher against version 2.
- For uncertain job submission, check the exact execution, generation and both live markers before acting. If the job still has temporary settings, verify it is idle, verify its image and release pin, then restore mode `rebuild` and remove `RECOVERY_RELEASE_ID`. Changing the mode alone does not unfreeze editing. If the job committed but cleanup failed, reconcile the committed result before retrying cleanup.
- To abandon a code upgrade while frozen, restore the recorded matching data-capable image group. After confirming the latest full release, run that build's normal rebuild once and check the enabled version 1 marker. Recovery never reenables publishing. Do not use an old static site, resend a campaign, clear a receipt or edit the Firestore pointer by hand.

## Local verification

Use the [standard deployment checks](AUTOMATIC-RELEASE.md#before-merging) and the following offline suites from a clean checkout after installing the lockfile dependencies.

```sh
python3 -I -B tests/publisher-v2/deployment.py
node --test tests/publisher-v2/*.test.mjs
npm run check
```

Use an isolated project or local emulator for the paired Portal and subscriber exercise. Include an upload failure, delayed or missing public proof, competing decisions, expired preview, replay after a lost reply, old poster links, seven-day event expiry and full recovery with delivery intercepted.

## Operational alerts

The existing homepage probe reaches the public reader every five minutes. After 15 minutes on a frozen pointer, the next verified read logs `pcbcPublishing=frozen` using the Firestore update time. Each instance repeats the warning at most every five minutes. Inspect the exact deployment and both public markers before taking action. A freeze warning never unlocks writes. An unavailable reader has its own uptime check.

Format 3 measures the largest stored page or current record. Legacy inline releases measure the whole UTF-8 editorial JSON. Both use a budget below 900,000 bytes. Daily expiry checks the approved snapshot even when no event is due. At 630,000 bytes (`capacity70`), plan partitioning. At 765,000 bytes (`capacity85`), prioritize it before large additions. Logs include the level and byte count only. Keep published history intact. A successful expiry HTTP response includes the configured cleanup step. A rebuild cannot substitute for a missed expiry.

## Reader performance and failure handling

Concurrent requests on one instance can share an active-document lookup only
before the GET starts. Every response still checks the current release and
time window after rendering. A transient reader GET can retry once within
5.5 seconds of starting that lookup. An explicit retry delay, missing data,
wrong digest or failed authorization does not qualify. Persistent failure
returns an uncached 503. This does not resubmit approvals or mail.

At image build time, the reader runs the normal image plugin on the home
and About templates in every language with empty editorial collections.
It saves only the Git photos’ responsive markup inside the reader image,
bound to the build by checksum. A page can reuse an entry only for the
same path and exact image attributes. Other images take the normal path.
Displayed text, events, links and visibility windows still use the current
approval. Image bytes still come from verified release storage.

The reader takes poster URLs from the verified full-release event page or
the current data release’s media index. It checks the original bytes and
reads image dimensions without a worker or resize. Drafts still use isolated
image workers. After a data-only edit the same reader can reuse up to 16 MiB
of immutable media by digest and 2 MiB of poster page transforms by exact
template output, path and image metadata. Every request still needs a valid
route and approved inventory. Response headers, aliases and expiry decisions
are never reused across releases.

Run `npm run check` from a committed checkout and
`node --test tests/publisher-v2/*.test.mjs` to exercise pointer changes,
read retries, poster parity, cache invalidation and recovery.
