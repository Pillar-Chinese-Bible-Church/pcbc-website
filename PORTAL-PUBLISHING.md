# Publishing portal content

The portal's explicit approval actions may merge and release reviewed
event, lesson or sermon content. Code and layout changes use [automatic releases](AUTOMATIC-RELEASE.md).
The manual content workflow, code releases, Portal and scheduled expiry share the `publish` concurrency group and use
the existing non-forced `scripts/publish.sh` promotion.

## Production branch controls

The **Protect production live** GitHub ruleset targets only `live` and blocks force
pushes and deletion. Keep that ruleset independent of the ruleset that limits
updates so the release identity remains subject to the safety rules.

To restrict updates to automation, use a private organization-owned GitHub App
installed on this website repository alone. Grant **Contents: Read and write** and
the mandatory **Metadata: Read** permission. The App needs no webhook, access to
the dashboard repository, or deployment credentials. Keep the existing portal
editor App separate.

In GitHub, restrict the website's `production-release` environment to `main`.
Save the release App's client ID as the environment variable
`WEBSITE_RELEASE_APP_ID` and its private key as the environment secret
`WEBSITE_RELEASE_APP_KEY`. The publishers then use short-lived App tokens
for the promotion. Scheduled expiry uses its job token to stage the cleanup,
read CI results and request the protected merge.

Verify one reviewed promotion with the App before activating a second ruleset
for `live` with **Restrict updates** and the release App as the sole always-bypass
actor. Keep the existing no-force and no-delete ruleset active without bypasses.
Verify the repository identifies the App as the publisher and the production
revision marker matches the approved SHA. Until those steps are complete, the
workflows can use their existing job token and normal updates to `live` remain
possible for users with repository write access.

## Scheduled expiry

Register a private **PCBC Website Expiry** GitHub App owned by the church, installed
only on `pcbc-website`. Grant **Pull requests** read and write plus mandatory metadata
read, with no webhook or protection bypass. In the main-only `production-release`
environment store its client ID as variable `EXPIRY_APP_ID` and private key as secret
`EXPIRY_APP_KEY`. Keep this identity separate from the portal editor and live publisher.
Only PR creation uses this token, so the normal pull request checks start unattended.
No Actions PR approval permission, human approval, or repository auto-merge setting
is needed under the current branch rules. A blocked merge fails safely.

The daily job queues with the other publishers. It verifies the served revision before
opening and merging a cleanup PR. A failed run removes its unchanged temporary branch.
If a merge succeeded but publication stopped, rerun on main with dry run off.
Recovery requires the expiry App's merged PR, the original live parent, an identical
checked tree and an exact reproduction of the cleanup. Separate any pending content release from code merges.

## Trust and release boundaries

`schemas/portal-publishing.json` is shared with the portal's
`src/features/publishing/contract.json`; its CI checks both copies. The trusted bot
ID/login were verified from existing portal PRs, including website PR #41.
Replacing the GitHub App requires deliberately updating both contracts.

The existing repository-scoped App can send `repository_dispatch` with Contents
write permission. No Actions write permission or Cloudflare credential is added to
the portal. Workflow job tokens independently read PRs/checks, report an exact-target
publication check, and promote the revision.

The website independently verifies the real GitHub sender, enabled content kind,
merged bot-owned PR, exact preview head and two-parent merge tree, passing GitHub
and Cloudflare preview checks, and target ancestry on main. Its full diff from the
approved base may contain only `content/events.yml` and at most one newly added
content-addressed event JPEG for event updates, or `content/sermons.yml` for
bulletins and recordings. A sermon update can add up to 31 distinct
`src/images/bulletin-<sha256>.jpg` files for up to 30 announcements and one
email cover. Each new file must appear in a published, non-sample bulletin.
Shared hashes count once and all references must agree on dimensions. Builds
verify the digest, 250,000-byte limit, dimensions and JPEG decoding before
copying referenced files. Live must still equal the approved base. Already-included
targets are no-ops, never backward moves. The policy runs again before promotion.

The portal checks main/live and the served production revision before merging.
Unreleased code or a previous deployment therefore blocks event publication. The
workflow independently catches races after approval. Do not replace these checks
with push-path filters or automatically publish every main change.

## Production confirmation and recovery

`/assets/release.json` contains the build's `CF_PAGES_COMMIT_SHA` and
`CF_PAGES_BRANCH`, supplied by Cloudflare. It is served with `Cache-Control:
no-store` and contains no private data. The portal probes the fixed production
origin without credentials or redirects. Live requires a marker from the `live`
branch containing the approved target or a verified newer descendant. A preview
check or successful git push is insufficient.

The portal checkpoints the target before moving main and each dispatch before
sending it. Metadata stays with the locked draft until Live is verified, then
existing private-upload/draft cleanup runs. The PR, publication check and workflow
retain the audit trail. Retries never merge again. Never-applied merge checkpoints
are cleared only after authoritative reconciliation; ambiguous outcomes are retained.

For GitHub validation/promotion failure, use **Retry publication**. If promotion
succeeds but the production marker stays old, use **Check publication**. A website
maintainer must inspect **Cloudflare → pillarcbc → Deployments → production/live**
and retry the failed deployment there. Redispatching an already-promoted SHA cannot
restart Cloudflare; the portal does not claim that it can. No scheduler or extra
hosting credential is introduced.

## Initial rollout

1. Merge the reviewed website infrastructure PR after checks and preview pass.
2. Publish that exact main revision once through **Publish website**. This code
   release remains manual. Wait for production deployment, then verify
   `https://pillarcbc.org/assets/release.json` names that revision and `live`.
3. Merge the reviewed portal PR after its cross-repository check passes. The
   existing Cloud Run main deployment enables the flow; preserve IAP, App and
   storage configuration. If step 2 is incomplete, publishing fails safely before
   merging an event and retains its draft.
4. Verify the next real approved event through preview, approval and production
   confirmation. Simulate failures with fixtures; do not create fake live events.

## Sunday worship material

The portal's **Sunday Worship Material** tool publishes bulletins and recordings as
separate reviewed updates to the same dated sermon. Keep `schemas/sermon-v1.schema.json`
in sync with the portal's `src/features/worship/sermon-v1.schema.json`. Coordinate
both JSON changes with the portal owner. Pause sends and reconcile outstanding
jobs before the manual website release. Verify the exact `live` production marker,
then deploy the matching portal and subscriber worker before enabling new cover
writes. The old portal's exact contract check can pause event publishing until
its update. On rollback, disable new edits and writes and keep compatible readers.

### Email covers

Omit `bulletin.email_cover` for the default church photo. A custom cover contains
only the lowercase SHA-256 of the finished JPEG in `sha256`, `width` of 1240
and `height` of 530. The website bulletin never renders this field. Keep the
original upload, filename, private storage reference and crop settings out of Git.

Building a website preview makes the cropped JPEG public, even if the editor
discards the preview or publishes without sending email. **Keep every published
cover in Git indefinitely.** Replacement, reset and bulletin removal may change
references only. Never overwrite, rename, delete or expire an older JPEG.

Each published bulletin also generates `/images/bulletins/YYYY-MM-DD/cover.jpg`.
This URL serves the exact approved JPEG or a copy of `/images/bulletins/default.jpg`,
the shaded 1240 × 530 church photo. The subscriber worker compares these
bytes before delivery. Keep this path free of redirects, image transforms
and CDN caching. Removing a bulletin also removes its dated cover on a clean build.

New subscriber emails use the dated URL. Publishing a different crop or
restoring the church photo updates this Sunday's image without sending mail.
Inbox proxies may retain older copies. Earlier messages and custom self-tests
that reference a Git revision keep that image. Private portal uploads and
shared drafts retain their separate expiry policies.

## Publish to both hosts

Manual promotion, approved Portal publication and actual expiry promotion
call the same subscriber-wake workflow. The workflow first checks the exact
live revision on pillarcbc.pages.dev. It requests one website-mirror execution
without overrides. This copy must be able to start while pillarcbc.org still
serves the previous revision. After the independent Google review marker, the public domain and Pages all confirm the revision, the workflow
requests the existing subscriber worker once. The worker still verifies the public
marker, approvals and receipts. A request to start the job does not prove delivery.

The federated identity stays restricted to this reusable workflow on main,
the existing caller workflows and the two job invocations. No credentials,
recipients or content are passed to either job. A check failure after promotion
does not undo a merge. Check the live branch, both uncached release markers
and job history before retrying only a missing copy. For a missed worker wake
use the existing hourly check. Never repeat the promotion or resend to recover.
Content changes outside Portal history still require review.

## Adult Sunday School

The portal and website share a separate [lesson scope](schemas/lesson-publishing.json)
so an update does not invalidate the event or sermon contract. The same bot,
preview checks, two-parent merge, ancestry, full diff, live and production marker
requirements apply. Only a modification to `content/sunday-school.yml` is allowed.
The validation job reads the two immutable Git trees and checks both collections.
Exactly one published row may be appended or edited in place. Renames, private
row edits, deletions and image changes fail. The promotion job rechecks provenance
and the full diff for the same target. Release this infrastructure once through
**Publish website** before deploying portal support.
