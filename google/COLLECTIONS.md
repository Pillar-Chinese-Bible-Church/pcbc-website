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

## Exact versions and capacity

Resolve `website/active` to `websiteReleases/{releaseId}`. For storage format 3,
`contentRoots` contains four hashes for ordered events, sermons, lessons and
media. Follow these immutable trees in `websiteContentPages`. Payloads are
canonical JSON pages, usually up to 128 KiB. The reader validates their hashes,
order, inventory and editorial revision. History resolves the original release
through `websiteRevisions/{sourceSha}`. Code rebuilds can reuse that revision.
Original media remains in protected storage. Existing inline releases and
receipts stay readable. Protect all pages from deletion, including during
cleanup and recovery. Never rebuild history by querying today's collections.

Each native record and immutable page must fit below 900,000 bytes. Capacity
warnings at 70% and 85% use the largest document on format 3. The aggregate
byte count remains a separate diagnostic. Monitor cold reads, history response
size, the 4 MiB asset index, full rebuild time and memory as the archive grows.
Publication still reconstructs the complete approved archive. Expiry and seeding
fail closed above 495 changed rows or the atomic commit budget. Investigate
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
