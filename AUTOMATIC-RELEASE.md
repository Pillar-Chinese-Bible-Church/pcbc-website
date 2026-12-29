# Website code releases

See [data-only publishing and rollback](DATA-PUBLISHING.md) for the staged reader and writer changes. The full profile remains the starting point.

A checked pull request merged to main starts **Release website code**. GitHub builds and deploys code. The [Portal](PORTAL-PUBLISHING.md) is the publishing authority for public records. The protected historical branch is outside the publishing workflow. The public reader keeps the marker field `branch: "live"` to identify production for existing clients. Its revision identifies the active editorial version. A code deployment can change the build and release ID while preserving this revision.

| Change | Result |
|---|---|
| Code, templates, styles, static YAML or referenced static artwork | Validate the contract, offline tests, both local site variants and browser flows. Build and verify three images, stage the workloads and re-render the active Firestore content. |
| Tests, workflows, root Markdown or direct children matching `google/*.md` only | If the active reader reports the expected code fingerprint, skip deployment. If an earlier code release was missed, rebuild the current tree. |
| Editorial collections under `content/` or reserved event and bulletin media | No editorial publication from Git. A mixed change that also alters the code fingerprint stops. Keep fixtures separate from release changes. |
| Shared schemas | Stop and coordinate compatibility with the Portal under the [event contract](EVENT-CONTRACT.md). |

## Before merging

Keep the required `check` status, independent review, protected `production-release` environment and `WEBSITE_DIRECT_RELEASE=enabled`. Confirm the GitHub workflow is active and no other release or conflicting approval is underway. Record the current release, build and editorial revision. Use the [static file map](README.md#static-content-in-git) for routine copy and images. Inspect the [source inventory](google/source-inventory.mjs) when editing nested documentation. Deeper Markdown paths still count as build inputs. The Docker build excludes the same top-level Google documentation.

The one-time migration is complete. Do not restore the retired publishing workflows or bootstrap the live database from Git. Preserve the historical seed, original media, exact approval history and subscriber decisions.

The required production suite runs `npm run check:contract`, `python3 -I -B tests/test_website_deploy.py`, `npm run check` and `npm run test:browser`. Run `npm run test:rehearsal` separately for historical Pages, mirror, comparison and Portal PR fixtures. Keep the mirror adapters out of the direct image.

## Ordinary deployments

Only the main push workflow in the protected environment can request the short-lived Google identity. It needs registry writes, read/update on the public reader, form and three private services, read/update/run on website-mirror and the existing scoped impersonation permissions for their runtime identities. Its repository permission is read-only. No subscriber job invocation, DNS administration or direct secret access is needed.

The deployer reads the **current** production marker and contact JS, pins the deployed digests and checks runtime identity, invocation mode and traffic. It builds canonical-active, delivery and direct. The private services and job must use the same direct digest. Keep the protected retention-source tag and four checksummed infrastructure modules. The job name website-mirror is retained for deployment continuity. Its new entry point only re-renders Firestore content, without downloading editorial content from Git.

A new reader accepts only the current and immediately preceding approved form scripts under the same production policy. The deployment verifies the old content before executing the job. Only the fully staged release can replace the original pointer, with a Firestore update-time condition. A concurrent Portal publish can invalidate the job. After execution the apex and the production alias must agree on the original editorial revision, new build fingerprint and release ID. No mail operation is part of a code deployment.

## Recovery

Open **Actions → Release website code** for the main commit. Validation or deployment failure produces a **Website release needs attention** annotation and run summary, even if restoration succeeded. The summary has no credentials and sends no external notification. Review the original failed step first. Check cancelled runs separately. A disabled release gate or an intentional planner skip does not report a deployment failure.

A rejected launch or a confirmed failed or cancelled execution can restore the old images only while the recorded proof, exact execution and staged workloads still match and the desired build is absent. Ambiguous submissions, changed generations or a changed pointer require operator inspection.

Before execution, a staging failure attempts to restore the previous images only if the same active proof and expected settings still hold. If current state is unclear, stop and inspect the exact pending release and traffic. A failure after requesting a rebuild can represent a successful activation followed by a failed check. Verify both markers, history, the active build, all deployment digests and retention status before retrying the latest main workflow.

If the new images are staged but activation did not occur, old pages may still load while private preview, publishing and expiry reject the different build. Hold competing writers. Match the execution to the intended release and compare its result with the active pointer, both public markers and current traffic. Never infer that activation failed from a failed verification step alone. Recover forward with reviewed compatible images and verify all three private services and the rebuild job together. Check localized pages, original media, public form readiness without submitting, and subscriber reconciliation before reopening changes.

Do not deploy a publisher or history reader older than [the v2 compatibility release](https://github.com/Pillar-Chinese-Bible-Church/pcbc-website/pull/117) against modern content. The rollback tag can point to an incompatible version. Recover a code regression with a compatible reviewed change. Correct editorial mistakes with a compensating Portal publication. Preserve all receipts, historical images and release pins. A Git revert alone cannot restore editorial data.

## Private-service access gate

Before first deployment, before enabling automated releases and after any IAM change, the infrastructure operator must verify the effective invoker policy. Check the three private services with `gcloud run services get-iam-policy SERVICE --project=pcbc-production --region=us-west1`, the job with `gcloud run jobs get-iam-policy website-mirror --project=pcbc-production --region=us-west1`, and inherited project or group grants. Confirm only the intended principals in the [private service table](DIRECT-PUBLISHING.md) have routine invocation rights. Reject public access, broad authenticated-user grants, legacy invokers or unexpected overrides. Check the invoker IAM setting is enabled. Prove allowed callers and denial of unrelated identities with read-only probes. Review expiry and job invocation policy without running a mutation. Record the evidence before proceeding.

The existing release identity has service get/update permissions but lacks getIamPolicy. Keep policy inspection with the operator. During deployment the workflow independently rejects a disabled invoker check in the service description and requires anonymous GET requests to all three private services to return 401 or 403 before and after staging. A public 200, redirect, application 404 or unavailable service blocks release. These checks cannot detect an unintended named or inherited principal.
