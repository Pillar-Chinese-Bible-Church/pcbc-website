# Website code releases

The [release profile](google/website_release/__init__.py) is `data`. Ordinary Portal publications save approved changes in Firestore. Only a website code release needs to build a full base. See [data-only publishing and rollback](DATA-PUBLISHING.md).

The [record storage switch](google/COLLECTIONS.md#switch-from-paged-storage)
is a separate operator action. After activation, verify
`X-PCBC-Record-Version: 1` on both origins and keep it through every
recovery or rebuild. Never deploy or restore a pre-switch image that
requires content pages.

A reviewed merge to `main` starts the **production-website** trigger in [Cloud Build](https://console.cloud.google.com/cloud-build/builds?project=pcbc-production). Cloud Build deploys the website to Cloud Run. GitHub Actions runs read-only checks on pull requests and manual requests. The [Portal](PORTAL-PUBLISHING.md) is the publishing authority for public records. The protected historical branch is outside the publishing workflow. The public reader keeps the marker field `branch: "live"` to identify production for existing clients. Its revision identifies the active editorial version. A code deployment can change the build and release ID while preserving this revision.

| Change | Result |
|---|---|
| Code, templates, styles, static YAML or referenced static artwork | Before merging, validate the contract, offline tests, both local site variants and browser flows. On merge, Cloud Build verifies three images, stages the workloads and re-renders the active Firestore content. |
| Tests, workflows, root Markdown or direct children matching `google/*.md` only | If the active reader reports the expected code fingerprint, skip deployment. If an earlier code release was missed, rebuild the current tree. |
| Editorial collections under `content/` or reserved event and bulletin media | No editorial publication from Git. A mixed change that also alters the code fingerprint stops. Keep fixtures separate from release changes. |
| Shared schemas | Stop and coordinate compatibility with the Portal under the [event contract](EVENT-CONTRACT.md). |

## Before merging

Keep independent review, branch protection and the required `check` status. Verify the global `production-website` trigger in `pcbc-production` and confirm no other release or conflicting approval is underway. Record the current release, build and editorial revision. Use the [static file map](README.md#static-content-in-git) for routine copy and images. Inspect the [source inventory](google/source-inventory.mjs) when editing nested documentation. Deeper Markdown paths still count as build inputs. The Docker build excludes the same top-level Google documentation.

The one-time migration is complete. Do not restore the retired publishing workflows or bootstrap the live database from Git. Preserve the historical seed, original media, exact approval history and subscriber decisions.

For a code change, run the [pull request checks](.github/workflows/check.yml) with Node 22 and the locked dependencies. Use a clean checkout of the exact commit under review. The packaged reader tests in `npm run check` compare files with the committed source inventory.

```sh
npm ci
npm run check:contract
python3 -I -B tests/test_website_deploy.py
python3 -I -B tests/publisher-v2/deployment.py
node --test tests/publisher-v2/*.test.mjs
npm run check
npx --no-install playwright install --with-deps chromium
npm run test:browser
```

Run `npm run test:rehearsal` separately for historical Pages, mirror, comparison and Portal PR fixtures. Keep the old mirror adapters out of the publisher.

## Ordinary deployments

The infrastructure-managed trigger checks the push, build and trigger identities, clones the public main branch into an isolated directory and takes a generation-guarded deployment lock. The [release driver](google/website_release/cloud_build.py) checks the origin, clean checkout, commit and [push plan](google/release-plan.mjs) before staging. A superseded build cannot deploy an older commit. Cloud Build uses the short-lived credentials of `website-releaser@pcbc-production.iam.gserviceaccount.com`. It needs registry writes, read/update on the public reader, form and three private services, read/update/run on website-mirror and the existing scoped impersonation permissions for their runtime identities. The public checkout needs no GitHub token. No subscriber job invocation, DNS administration or direct secret access is needed.

For the one-time handoff, drain any existing GitHub release before merging. The trigger skips the old revision while `.github/workflows/main-release.yml` exists and stops if both release drivers are present. Remove that workflow and introduce the Cloud Build driver in the same merge. After verifying activation, retire the old Google identity binding for GitHub. To pause future code deployments, disable the Cloud Build trigger through infrastructure. Keep the GitHub deployment disabled.

1. The deployer checks both public markers, the current contact script, runtime identities, digests, settings and traffic. It builds `canonical-rendered` for the reader, `delivery` for the form and `direct-v2` for all three private services and the `website-mirror` job. The three image builds, offline checks and pushes run concurrently. BuildKit can reuse layers from the verified serving digests. The first build may have a cold cache. Runtime descriptions and language checks run in parallel. The full pull request suites stay off the deployment path. All three packages must pass before any incoming tags move. Traffic changes, rollback checks and the publishing handoff remain serialized. Keep the [four reviewed retention module hashes and image digest](google/website_release/retention-data.json) together. A conflicting `pcbc-retention-source-v2` or legacy `pcbc-retention-source` tag stops its build. Investigate the digest before retrying. Only incoming, live and rollback tags rotate automatically.
2. Before replacing an enabled writer, the deployer temporarily switches the **current** job to `recover`, pins `RECOVERY_RELEASE_ID` and waits for that exact execution. It restores `PUBLISHER_MODE=rebuild` and removes the pin. The latest approved content stays public as a frozen full release. New approvals and expiry writes pause. An existing verified freeze needs no second recovery.
3. The deployer stages the six workloads, recording each verified generation. The reader accepts the current and immediately preceding approved form scripts under the same production policy. The job rebuilds the same editorial revision with the new code and conditionally activates it. This clears the freeze. No mail operation is part of a code deployment.
4. Once activation and public checks pass, the deployer requests the three public homepages once, in sequence. This prepares the responding instance and may populate a nearby CDN cache. Other instances and regions can still have a slower first visit. A timeout or older cached response logs a warning. It never repeats activation or holds publishing. Ordinary Portal edits do not run this step.

Compare `/assets/release.json` at [the apex](https://pillarcbc.org/assets/release.json) and [the Firebase origin](https://pcbc-web-live-562809889891.web.app/assets/release.json) using fresh, uncached requests. Require identical editorial revisions, `X-PCBC-Release` and `X-PCBC-Build`. Check the expected build and these response headers.

| State | X-PCBC-Direct-Version | X-PCBC-Writer-Version | X-PCBC-Publication-Frozen |
|---|---|---|---|
| Paused for deployment | 1 | absent | 1 |
| Rebuild complete, accepting edits | 1 | 2 | absent |
| After a data-only publication | 2 | 2 | absent |

## Recovery

Open [Cloud Build history](https://console.cloud.google.com/cloud-build/builds?project=pcbc-production) in `pcbc-production`. Select the global `production-website` build for the main SHA. Check the push decision, fingerprint, image digests, staging and activation times, and exact `website-mirror` executions. An intentional skip can succeed without deploying. A restored staging failure still fails the build. Inspect cancellations and timeouts separately.

If a build stopped while holding `website-deploy.lock`, pause further deployments. Have the infrastructure operator reconcile the lock owner, running builds, Cloud Run updates, release markers and job executions before releasing that exact lock generation. Never bypass a pending deployment or retry an uncertain execution.

**A healthy public page can coexist with paused publishing.** Check the two markers above before retrying. Compare the editorial revision, private history, latest execution and actual serving digests. A failure after activation can be a failed cleanup or verification. Investigate that step before attempting another release.

Automatic rollback requires an unchanged publication state and verified generations for the entire group, including untouched targets. An interrupted update or missing readback stops rollback. After a rebuild request, only a definitive rejection or confirmed failure or cancellation with the original proof, exact execution state and desired build absent can trigger restoration. Restoring images alone leaves a frozen writer paused.

### If a revision fails to start or rollback stops

1. Hold new approvals and deployments. In Cloud Run, inspect the [six workloads](google/README.md) in `pcbc-production`, `us-west1`. Compare latest created and latest ready revisions, serving traffic, image digest, configuration and generation. An older revision can still serve 100% while the new one failed startup. Both rollback and the next deployment stop in that state.
2. Inspect the failed revision's startup logs and the exact `website-mirror` execution. Wait for any running operation to finish. Resolve unknown submissions and any temporary recovery settings using [failure handling](DATA-PUBLISHING.md#failure-handling). Never resubmit an uncertain execution.
3. After confirming the active release and compatible digests, have the operator repair the failed revision with the reviewed image and matching settings. For an abandoned upgrade, restore the entire matching data-capable group. Preserve the reader's preceding contact script hash and the private workloads' `MIRROR_BUILD` digest. Verify latest created equals latest ready, 100% traffic, the same private image on all four workloads, job mode `rebuild` and no recovery pin.
4. If still frozen, either use a reviewed follow-up main push to rebuild the intended code or, to abandon the upgrade, run the restored matching build's normal rebuild once. Verify the expected enabled marker, localized pages, original media, form readiness without submitting, retention and subscriber reconciliation before resuming.

An active data release requires its matching [data-capable reader and publisher](https://github.com/Pillar-Chinese-Bible-Church/pcbc-website/pull/122). A rollback tag can point to an incompatible image. Use the exact current build for recovery before switching builds. Correct editorial mistakes with a compensating Portal publication. Preserve all receipts, historical images and release pins. Never reset the Firestore pointer by hand.

## Private-service access gate

Before first deployment, before enabling automated releases and after any IAM change, the infrastructure operator must verify the effective invoker policy. Check the three private services with `gcloud run services get-iam-policy SERVICE --project=pcbc-production --region=us-west1`, the job with `gcloud run jobs get-iam-policy website-mirror --project=pcbc-production --region=us-west1`, and inherited project or group grants. Confirm only the intended principals in the [private service table](DIRECT-PUBLISHING.md) have routine invocation rights. Reject public access, broad authenticated-user grants, legacy invokers or unexpected overrides. Check the invoker IAM setting is enabled. Prove allowed callers and denial of unrelated identities with read-only probes. Review expiry and job invocation policy without running a mutation. Record the evidence before proceeding.

The existing release identity has service get/update permissions but lacks getIamPolicy. Keep policy inspection with the operator. During deployment the release driver independently rejects a disabled invoker check in the service description and requires anonymous GET requests to all three private services to return 401 or 403 before and after staging. A public 200, redirect, application 404 or unavailable service blocks release. These checks cannot detect an unintended named or inherited principal.
