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
head and check the reconstructed digest. Existing revisions keep their
original snapshot references across the switch.

## Inspect a deployment

Use Node 22, locked dependencies and an authenticated Google Cloud CLI.
The inspector issues GET requests only in the production website database.
It cannot publish, send mail or delete history. It checks current records
against the approved digest and reverses every recorded change back to
the last revision before dual writes. It verifies each ordered editorial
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

**Deletion is disabled.** Do not add a TTL to these documents. Before
enabling pruning, require 90 days of verified coverage, a successful
isolated restore at the window boundary, compatible historical clients,
a fresh inventory of all holds and a separately reviewed deletion plan.
Protect existing snapshots, media, receipts, revisions and approval
evidence throughout. Restore individual content through a new reviewed
Portal edit. Never move the active pointer backwards.
