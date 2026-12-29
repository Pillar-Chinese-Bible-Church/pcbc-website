# Working on the PCBC website

Use [`$website-development`](.agents/skills/website-development/SKILL.md) to locate the code, content owner and tests for a website task. Read the guides that apply to the change.

| Change | Start here |
| --- | --- |
| Copy, photos or weekly schedule | [Static content in Git](README.md#static-content-in-git) |
| Page, language or interaction | [Page map](README.md#find-a-page) and [UI checklist](docs/BEST_PRACTICES.md#pages-and-interactions) and [component loading rules](docs/BEST_PRACTICES.md#loading-dynamic-content) |
| Load time, image delivery or caching | [Performance guide](docs/PERFORMANCE.md) |
| Published records, previews or approvals | [Portal workflow](PORTAL-PUBLISHING.md) and [Firestore map](google/README.md#trace-a-publication) |
| Build, hosting or recovery | [Release guide](AUTOMATIC-RELEASE.md) and [services](google/README.md) |

Use fictional fixtures and offline services for local tests. Keep private drafts, personal details, message bodies and credentials out of Git and diagnostics.

## Shared website / portal event contract

Read [the event contract](EVENT-CONTRACT.md) before changing event schemas, collection structure, CMS fields, validation or event templates. The [Portal](https://github.com/Pillar-Chinese-Bible-Church/pcbc-dashboard) deploys separately.

- Keep `schemas/event-v1.schema.json` identical to the Portal’s `src/features/website/event-v1.schema.json` after parsing and serializing JSON, including property order. Even making a field optional can hide every event.
- Preserve required data when hiding a field in templates. Keep `joining` even when the public event page omits it.
- Treat a mismatch as an integration failure. Follow the [coordinated rollout](EVENT-CONTRACT.md#changing-the-contract) before changing the compatibility lock.

## Publishing and retention

- Code and layout merges use [automatic releases](AUTOMATIC-RELEASE.md). Coordinate shared schema migrations separately.
- Publish editorial changes only through [explicit Portal approval](PORTAL-PUBLISHING.md). Keep the [publisher contract](schemas/portal-publishing.json) in sync with the Portal. Preserve exact-target, provenance and full-diff checks.
- Scheduled retention removes published events seven complete days after their end time. Published past sermons remain available indefinitely. Preserve samples, drafts, images, required checks and verified production synchronization during cleanup.

## Verification

When adding, changing or removing tests, follow [Writing efficient tests](tests/README.md#writing-efficient-tests).

Run `npm run check:contract` first, then the [focused checks](tests/README.md#choose-a-check). Run `npm run check` before proposing a PR. Use the [full test sequence](tests/README.md#run-the-full-checks) for release verification. Report any checks you could not run. Update the relevant guide when behavior changes.
