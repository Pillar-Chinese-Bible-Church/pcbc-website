# Working on the PCBC website

<!-- BEGIN PCBC SHARED ENGINEERING STANDARDS -->

## Engineering standards

### Understand before changing

- Read the relevant documentation, existing implementation and tests
  before proposing changes.
- Check dependencies, shared contracts and downstream consumers,
  including other PCBC repositories.
- Distinguish verified facts from assumptions. Ask when a material
  product decision or requirement is unclear.
- Preserve existing user changes and unrelated work.

### Design and planning

- For substantial features, present an engineering design before
  implementation. Include scope, user experience, architecture,
  alternatives, risks, testing, rollout and rollback.
- Obtain explicit approval of the engineering design before preparing
  the detailed execution plan.
- For visible UI changes, present visual mockups for desktop and mobile
  where applicable. Include important loading, empty, error and
  recovery states. Obtain design approval before implementation.
- Break substantial work into independently verifiable phases.
  Identify dependencies, parallel work and acceptance criteria.
- Obtain execution approval before beginning implementation.
- Small, isolated fixes may use a simplified workflow when they have
  no material product, security, contract or deployment impact.

### Implementation

- Prefer simple, maintainable solutions consistent with the existing
  architecture and conventions.
- Reuse existing components, utilities and patterns before introducing
  new abstractions or dependencies.
- Keep changes focused. Avoid unrelated refactoring and formatting.
- Preserve backward compatibility unless a change has been explicitly
  agreed upon.
- Use isolated branches and worktrees for independent concurrent work.
- Update relevant documentation when behavior or architecture changes.

### Privacy and security

- Use fictional data and offline services for local development
  and testing whenever possible.
- Never commit credentials, private keys, authentication tokens,
  personal information or infrastructure state.
- Keep sensitive information out of logs, screenshots, test fixtures
  and AI-generated documentation.
- Preserve authorization boundaries and least-privilege access.
- Obtain explicit authorization before interacting with production
  data, sending real communications or performing destructive actions.

### Testing and review

- Add or update tests for changed behavior, including failure paths
  and regression coverage.
- Run focused checks first, followed by the repository's required
  validation suite.
- Verify cross-repository contracts when shared behavior changes.
- For UI changes, compare the implementation against approved designs
  using actual screenshots.
- Obtain independent review before merging. Resolve findings and
  repeat affected checks after revisions.
- Report failed, skipped and unavailable checks accurately.
- Never bypass branch protections or required checks.

### Approval and release

- Keep design approval, execution approval, merge approval and
  production authorization separate.
- Before requesting merge approval, summarize the changes, exact
  candidate revisions, test results, review findings, deployment
  effects and recovery plan.
- Obtain explicit approval for the identified pull requests and
  any automatic production releases they trigger.
- Revalidate affected approvals when the candidate or scope changes.
- Verify deployment health and expected behavior after release.
- Stop dependent releases when verification fails.
- Never assume a successful merge means a successful deployment.

### Documentation and completion

- Preserve important engineering decisions, approved designs,
  implementation progress and recovery procedures.
- Record what shipped, how it was verified, remaining risks and
  deferred work.
- Review temporary development artifacts and worktrees after completion.
- Confirm work is integrated and inactive before recommending removal.
- Keep local branches by default. Obtain separate authorization
  before cleanup.
- Never interrupt another developer's active work.

<!-- END PCBC SHARED ENGINEERING STANDARDS -->

## Website-specific engineering rules

- Treat this repository as public. Review all committed content,
  documentation, fixtures and images for public disclosure.
- Keep personal details private by default. For public photos and
  biographies, confirm permission for the exact content and follow
  the [static content guidance](README.md#static-content-in-git).
  Remove sensitive metadata from images before committing them.
- Preserve responsive layouts, accessibility, performance and
  multilingual behavior.
- Maintain visual consistency with the established church identity.
- Preserve compatibility with Portal publishing and event contracts.
- Keep editorial approval separate from code release approval.
- Verify representative public pages and publishing behavior after
  deployment.

## Repository guidance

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
