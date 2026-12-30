# Published records in Firestore

Use project `pcbc-production`, database `pcbc-website`. The release marker at
`/assets/release.json` returns `X-PCBC-Storage-Capability: 3` on a compatible
reader. Only `X-PCBC-Storage-Format: 3` confirms collection storage is active.
A normal code release preserves the current storage format.

| Collection | Document key | Content |
| --- | --- | --- |
| `sermons` | Service date, YYYY-MM-DD | Sermon, bulletin and recording metadata |
| `sundaySchoolLessons` | Existing lesson ID | Lesson, speaker, series, slides and recording |
| `events` | Existing slug | Dated event and joining details |

Look for `_publication.state` equal to `active`. A removal leaves a marker
with state `removed`. Only the most recent change to a record advances its
`lastChangedSha`. Never edit these documents in the console. The approved
Portal workflow updates them in the same conditional commit as the release,
history, receipt and active pointer. Unchanged rows keep their prior stamp.
The Portal's private draft collections and all notification decisions stay
in the Dashboard database. The daily job verifies current records against the
published version, then expires events after seven complete days. Sermons
and lessons have no scheduled expiry.

## Direct public reads

On a compatible build, `website/active.readRoot` selects immutable
`websiteReadIndexes` documents. The public marker reports
`X-PCBC-Read-Mode: collections` when the collection reader is active.
Each new release loads compact routing metadata, media hashes and ordered
record checksums. The reader checks the complete inventory against the
editorial revision and resolves numbered archive pages in memory. A cache
miss loads only the requested native documents, validates their digests,
then checks that the active generation and time window still match.
No browser receives Firestore credentials.

The initial homepage and archive HTML use only routing metadata. The homepage
loads its first three event records after paint when the section approaches
the viewport or a visitor jumps to it. Event listings load their own batch
immediately. The archive heading, dates and placeholders render before the
browser asks for the featured record and up to six past records.

The browser requests the same localized archive or event listing with
`?view=full`, then inserts only the populated sections. The shell and full
HTML have separate cache keys, including for concurrent weekly requests.
Without JavaScript, archive pages redirect to full HTML and the events
section provides an ordinary link. Search projections load on demand. The weekly bulletin shortcut uses
the approved date list and the dated page reads one sermon. Old pointers
without the new index continue to use the approved snapshot reader.

## Record-only publishing

With `X-PCBC-Record-Version: 1` and storage format 3, the active release
has a read index and no `contentRoots` or `contentJson`. A publish stages
the new index and atomically switches the pointer with the changed rows,
history and approval evidence. The private publisher and recovery tools
read all approved rows six at a time, verify their ordered digest and
check that the pointer stayed fixed. A missing or corrupt row stops the
operation. Never fall back to older content.

### Switch from paged storage

Use a clean checkout of the deployed commit. Confirm a compatible reader,
form and private image group, both origins, subscriber checkpoint, healthy
backup and no active or pending work. Keep approvals, deployments and
expiry quiet through receipt verification. Run the following commands
one at a time. Use the current release for the freeze and the exact pins
from the subsequent plan for activation. Stop if the approved revision,
content digest, read root, record counts or runtime group change unexpectedly.

```sh
node google/inspect-collections.mjs verify
node google/inspect-record-history.mjs report
python3 -I -B google/deploy.py records-freeze BUILD RELEASE
node google/inspect-collections.mjs records-plan
python3 -I -B google/deploy.py records-activate BUILD FROZEN_RELEASE UPDATE_TIME PLAN_SHA
node google/inspect-collections.mjs records-verify
node google/inspect-record-history.mjs report
```

The job writes `website/recordMigration` once, without creating an approval
or changing the editorial revision. Compare the receipt, markers, routes,
native rows, approval records, subscriber checkpoint and job settings.
If still frozen with a verified hold and no outstanding execution, use
`python3 -I -B google/deploy.py records-abort BUILD FROZEN_RELEASE`.
If the switch committed and the pins remain, first verify the successful
execution. Use `python3 -I -B google/deploy.py records-reconcile BUILD FROZEN_RELEASE UPDATE_TIME PLAN_SHA EXACT_EXECUTION`.
Investigate ambiguous outcomes before retrying. Preserve the latest
approved head and restore only a record-compatible image group.

## Exact versions and capacity

New editorial revisions use [record history](RECORD-HISTORY.md). Reverse
verified changes from the current head for an exact version. Preserve
original media, removal markers, read indexes, revisions and receipts.
Correct an editorial mistake through a reviewed Portal publication.

For older format 3 releases without the record marker, `contentRoots`
identifies the ordered event, sermon, lesson and media trees stored in
`websiteContentPages`. The [retirement operator](RECORD-HISTORY.md#one-time-page-retirement)
verifies every replacement before removing those trees. A retired release
keeps the tree digest in `retiredPages`. Preserve original inline content
and all remaining dependencies during recovery. New record-only releases neither link nor write
content pages. Size checks still pack temporary pages in memory.

Each native record and immutable page must fit below 900,000 bytes. Capacity
warnings at 70% and 85% use the largest document on format 3. The aggregate
byte count remains a separate diagnostic. Monitor cold reads, history response
size, the 4 MiB asset index, full rebuild time and memory as the archive grows.
Publication still reconstructs the complete approved archive. A seed can
create up to 495 current records. During dual writes, each changed row
needs a second write for its previous state, so expiry accepts at most 247
changes. Both operations fail closed if they exceed the atomic commit
budget. Never split an approved publication. Investigate
`collectionCheckFailed` against a stable pointer before retrying expiry.
Use a reviewed conditional repair for drift. Never clear receipts or weaken
digest checks.

## Operator procedure

Use Node 22, Python 3.11+, authenticated Google Cloud CLI, and a clean checkout
of the deployed main commit with locked dependencies. No Cloud Shell is
required. These commands target production. Keep all pins from the same run.

1. Run the [release checks](../tests/README.md#run-the-full-checks). Rehearse
   conversion and recovery offline, including the paired Portal and retention
   suites. Verify the scoped index exemptions, current backups and recovery
   access. Record the exact compatible reader, form and private image group.
   The old rollback tags may still reference inline-only code.
2. Verify the read-only preflight and both public origins. Match the build to
   `node google/check-source.mjs --print`. Capture the current release, source
   SHA, content revision, counts, service generations and subscriber checkpoint.
   Hold editorial decisions and other deployments through final verification.
   Work outside scheduled expiry. Conversion and exact replay skip cleanup.
   Reconcile pending approvals
   and confirm no writer, expiry or cleanup is running.
3. Use the compatible deployed job to recover the current full release. Read
   its new frozen ID from the output. The public site stays available. An
   installed job hold prevents an ordinary deployment from racing the operator.
4. Check the plan against the recorded source SHA and content revision.
   Require empty target collections, correct counts, expected digest and
   unchanged frozen pointer. The activation command repeats verification under
   the writer lease. It commits the initial records and a receipt at
   `website/collectionMigration` without generating a new editorial revision.

```sh
node google/inspect-collections.mjs preflight
python3 -I -B google/deploy.py collections-freeze BUILD RELEASE
node google/inspect-collections.mjs plan
python3 -I -B google/deploy.py collections-activate BUILD FROZEN_RELEASE UPDATE_TIME PLAN_SHA
node google/inspect-collections.mjs verify
```

5. Compare both origins, the original and converted content revisions, active
   counts, exact history, media, calendars, bulletin links and all languages.
   Verify private denials, subscriber checkpoint, service traffic and normal job
   settings. Resume editing after parity. Observe the next genuine approval
   and scheduled expiry. Never publish synthetic content or send test mail live.

## Interruption and rollback

- Before conversion, with a verified unchanged hold, use
  `python3 -I -B google/deploy.py collections-abort BUILD FROZEN_RELEASE`.
  This runs the normal rebuild without conversion. If recovery completed before
  hold creation, inspect that execution and the frozen release before using
  `collections-freeze` with the verified frozen ID to establish the hold.
- If launch or commit is uncertain, first reconcile the exact execution,
  job settings, both markers, receipt and active pointer. A completed activation
  can be checked again with the same pins. For a verified successful execution
  with temporary conversion pins still present, use
  `python3 -I -B google/deploy.py collections-reconcile BUILD FROZEN_RELEASE UPDATE_TIME PLAN_SHA EXACT_EXECUTION`.
  A failed or cancelled execution with a committed receipt requires independent
  reconciliation of the execution, pins and data before restoring job settings.
  Do not replay an uncertain submission or manually unlock a lease.
- After conversion keep a format-aware build running. Follow the existing
  [recovery procedure](../DATA-PUBLISHING.md#failure-handling) with the exact
  current release and compatible image group. Verify the frozen full release
  before restoring a build. Restore the newest editorial content, including any
  intervening approvals. Never reset the active pointer or install an inline-only
  writer. Correct editorial errors through a new reviewed Portal change.
