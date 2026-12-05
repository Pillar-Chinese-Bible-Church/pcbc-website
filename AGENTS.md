# Shared website / portal event contract

Read `EVENT-CONTRACT.md` before changing event schemas, collection structure, CMS
fields, validation or event templates. The church portal is a separate deployed
consumer in `Pillar-Chinese-Bible-Church/pcbc-dashboard`.

- `schemas/event-v1.schema.json` must match the portal's
  `src/features/website/event-v1.schema.json` exactly after JSON parsing/stringifying,
  including property order. Even making a field optional can break portal listing.
- Keep required data when hiding a field in templates. Do not remove `joining`
  merely because the public event page does not display it.
- Run `npm run check:contract` first and `npm run check` before proposing a PR.
  A schema mismatch is an integration failure; do not update the compatibility
  lock merely to silence it. Follow the coordinated rollout in `EVENT-CONTRACT.md`.
- Code/layout/schema publication stays manual through Publish website. Portal event
  content may publish only through explicit reviewed approval and the guarded flow
  in `PORTAL-PUBLISHING.md`. Keep its contract in sync with the portal and preserve
  exact-target, provenance and full-diff checks.
- Scheduled content retention removes published events seven days after their
  end time and published sermons outside the existing 52-week Pacific window.
  Preserve samples, drafts, images, required checks, and verified production
  synchronization before applying a cleanup.
