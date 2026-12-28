# Main website release

A reviewed merge to main starts **Release website code**. It shares the publish queue with Portal, expiry and manual content publishing. The workflow compares the whole unpublished Git range and requires a fast-forward from live. A stale run stops or defers to the latest push. Inspect the Actions result for the exact merged SHA.

| Change | Result |
|---|---|
| Code or templates | Check the contract, tests, both builds and browser flows. Build the production reader, form and mirror together from the same tree. Deploy by digest before promoting live. |
| Tests, workflows or root documentation alone | Reuse the verified Google build, keep live in sync and check the copy. |
| Editorial collections, settings or photos | Leave publication to Portal, scheduled expiry or the existing reviewed CMS release. |
| Unreleased editorial content combined with code | Stop before deployment. Publish approved content separately. |
| Shared schema changes | Coordinate contract compatibility with the Portal before release. |

## Release order

The deploy job runs only for the main push workflow in the production-release environment. The separate website-releaser identity uses short-lived Google federation. The release App remains responsible for the non-forced live branch update. The deployer has no subscriber worker permission, form credentials or authority over DNS. Firebase Hosting keeps its fixed rewrite to pcbc-website-live. Routing, IAM, origins, schema migrations and infrastructure changes require separate review.

The runner reuses the four hash-checked retention modules from the pinned private mirror image. Protect its pcbc-retention-source tag. Review a new retention source and its file hashes together when changing that infrastructure. No private checkout token is needed. The runner builds using Dockerfile.google and its allowlist. It tests the image entry points offline and protects incoming, rollback and live tags. The reader package uses the pcbc-production- prefix so that review tags remain independent.

The new reader accepts the exact preceding and incoming contact script digests under the same production key and policy. It must pass against the currently active release before promotion. For an incompatible change, ship backwards compatibility first. The Google copy records its own build fingerprint on the active pointer. The production reader exposes it as X-PCBC-Build on its uncached marker. Content publishers require a matching fingerprint from the Google production alias even while the public domain serves Pages. PCBC_GOOGLE_BUILD is obsolete.

After promotion the workflow waits for the correct Pages revision, executes only website-mirror, then checks execution success, both Google markers, build fingerprint, localized form readiness, Pages and public apex. It never submits a form or triggers mail. Ordinary subscriber processing retains its existing schedule and approvals.

## Recovery

If a build fails, inspect the failing step and confirm the active release. A staging failure before live moves attempts to restore changed images only while the original head and expected runtime settings still match. Check both services, traffic and job after an interruption. Never run an unverified older image against a new release. Keep the previous compatible release and its retained media available.

If live has moved, correct a temporary copy error by rerunning **all jobs** on the same main release. The workflow reclassifies the range and skips image deployment and branch promotion when that revision is already live. Never replay an approval or a send. If the new build itself is wrong, hold publishing, inspect the exact failed generation and recover compatibility before continuing. Preserve the current Cloudflare deployment during Google diagnosis.
