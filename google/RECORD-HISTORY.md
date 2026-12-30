# Record history comparison and 90-day retention

The publisher writes one immutable before-image per changed record under
`websiteContentHistory/{changeId}`. A change ID derives from the new editorial
revision and record path. Each body contains a canonical row or an explicit
`null` for a previous absence. The private API response stays the same.

The separate `history` field on `websiteRevisions/{sourceSha}` holds the parent
revision, changed paths, content hashes, previous ordering, prior publication
stamps and media hash changes. Reused keys retain the prior removal stamp.
Keep the original media in protected storage. Review [collection
limits](COLLECTIONS.md#exact-versions-and-capacity) before a large expiry.

The conditional publication commit includes the history bodies, revision,
current records, approval receipt if any, active pointer and lease release.
An existing body blocks publication instead of overwriting a prior change.
A rebuild with the same editorial revision creates no change set. The
[ordinary recovery procedure](../DATA-PUBLISHING.md#failure-handling) still
rebuilds the latest approved release from verified records after the
[record-only switch](COLLECTIONS.md#record-only-publishing). New revisions
carry `recordVersion: 1`. Historical reads reverse changes from the current
head and check the reconstructed digest. After page retirement, paged original revisions use the same reconstruction
path and verify the original tree digest. Earlier inline revisions remain
readable through their own original releases.

## Inspect a deployment

Use Node 22, locked dependencies and an authenticated Google Cloud CLI.
The inspector issues GET requests only in the production website database.
It cannot publish, send mail or delete history. It checks current records
against the approved digest and reverses every recorded change back to
the last revision before dual writes or the verified pruning boundary. It verifies each ordered editorial
digest, including the media inventory, then compares the baseline and
retention boundary to original snapshots where available. A missing body,
unverified timestamp, unknown hold or changed pointer stops the report.

```sh
node google/inspect-record-history.mjs report
```

The default report holds everything. Its `baseline` is the oldest revision
verified by this contiguous sequence of changes. When `changeSets` is zero,
the head itself is the baseline. Keep the recorded baseline from the start
of dual writes. Investigate any unexpected advance of the baseline before
relying on this comparison, including any intervening older writer.

## Compare protected revisions

For a dry run, prepare a local JSON file outside the checkout. Use the
verified `releaseId` and `updateTime` from a fresh report. Fill each hold
with an editorial source SHA, never an approval or release ID.

| Key | Evidence |
| --- | --- |
| `releaseId`, `updateTime` | Exact release and pointer generation under review |
| `subscriber` | Last confirmed Dashboard subscriber checkpoint |
| `pending` | Array of base and target revisions for all unresolved approvals and deliveries |
| `recovery` | Array of revisions held by recovery plans and protected release pins |
| `jobs` | Array of revisions needed by active or uncertain operations |

Use an empty array only after verifying that category has no holds.
Leave out the file if the evidence is incomplete. The inspector includes
the live rollback pointer automatically. It cannot independently establish
that the supplied Dashboard and job evidence is complete.

```sh
node google/inspect-record-history.mjs report /path/to/verified-holds.json
```

The report counts whole change sets older than 90 × 24 hours from the
superseding revision's Firestore creation time. It preserves every change
needed to reach protected states. A record published years ago and edited
today starts its 90-day history window today. The currently approved
record remains available. The report uses the operator's clock and
produces counts and a digest of the candidates in oldest-first order.

## Scheduled pruning

The existing `pcbc-website-expiry` service runs daily at 11:23 UTC.
After event expiry and release cleanup, the same writer lease protects
history pruning. Activation requires the operator migration below, active
release cleanup, an armed, unpaused `website/retention` control with no
unfinished operation, and `website/historyPolicy.enabled`. Neither a
code rebuild nor a Portal request prunes history.

After editor activity, the Portal checks its subscriber cursor, draft
queues, operations, preview holds and delivery decisions. When settled it
sends the current release and source SHA to the private publisher. The
publisher checks that exact head and stores `website/historyClearance`.
The worker preserves the entire chain back to that revision, the current
rollback target, release pins from both configuration and Firestore, and
explicit SHA holds in `website/historyPolicy.holds` (a JSON array).
Only a new attestation advances clearance. A delayed subscriber or no
subsequent editor activity can extend retention. Never use Firestore TTL.

Each run removes at most 12 complete eligible change sets, oldest first.
The 90-day minimum starts when the replacement was committed. Each
transaction verifies the policy, lease, active release, clearance, pins and
immutable revision, then conditionally removes exactly the old bodies and
advances `website/historyBoundary`. A lost response is safe to inspect
and resume on the next pass. The boundary revision remains reconstructible.
For older pruned revisions the private API returns HTTP 410
(`historyExpired`). Stop for review. Corruption and missing evidence
remain errors. Receipts, audit metadata, approved media, current records
and independently stored inline originals remain intact.

To stop history pruning, set the policy's `enabled` boolean to false
through a reviewed, generation-checked operator change. For a recovery
hold, add the earliest needed source SHA to `holds` before it expires.
Verify the policy generation after the change. A paused or pending release
cleanup also prevents pruning. Inspect the expiry service's
`historyCleanup` counts and the read-only report. Once pruning starts,
`prunedThrough` identifies the latest superseding revision whose prior
bodies were removed. Keep the boundary, revision chain and media protected.

## One-time page retirement

Use a clean checkout of the deployed main commit. Deploy the paired Portal
and subscriber first or keep deletion disabled until they are compatible.
Confirm a ready backup, no busy approvals, preview holds, pending deliveries
or jobs, and a subscriber checkpoint equal to the active SHA. Confirm both
origins, runtime images, deployment pins and recovery inventory. Require
both active and rollback releases to support record storage. Rehearse
recovery and a compensating publication on the emulator.

```sh
node google/page-retirement.mjs plan
node google/page-retirement.mjs apply REVIEWED_PLAN_SHA VERIFIED_SUBSCRIBER_SHA
node google/page-retirement.mjs verify
node google/inspect-collections.mjs records-verify
node google/inspect-record-history.mjs report
```

Review the exact inventory and digest before applying. Repeat the queue
checks immediately before execution. Under the writer lease the operator
recomputes the plan, including the frozen generations and every revision's
recovery result. One conditional commit replaces legacy tree references
with their digests, removes the proven page documents and establishes the
initial clearance and 90-day policy. No pointer, revision, receipt, original
media or current row is rewritten. On uncertain completion inspect the
policy receipt and verify first. Never replay a stale plan.

Record the first page-retirement-compatible reader, form and publisher
digests. Older rollback tags that require pages or lack boundary handling
are unsafe. Recover the latest approved head using that compatible group
or a newer verified build. Correct content with a reviewed Portal edit.
