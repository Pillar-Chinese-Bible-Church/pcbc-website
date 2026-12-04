# Event contract shared with the church portal

The canonical event schema lives at `schemas/event-v1.schema.json` in this public
website repository. The portal vendors an exact copy at
`Pillar-Chinese-Bible-Church/pcbc-dashboard/src/features/website/event-v1.schema.json`.
Its GitHub adapter compares `JSON.stringify(JSON.parse(schema))` before reading any
event. A different required-field list or even reordered keys blocks the entire
listing with `schemaMismatch`. This guard also protects preview and apply actions.

## Checks

- `npm run check:contract` compares the schema against
  `schemas/portal-event-contract.json`, a digest verified against the portal commit
  named in that lock. It runs offline and needs no access to the private portal.
- `npm run validate`, `npm test`, and `npm run check` also enforce compatibility.
  Content validation rejects missing required event fields, including `joining`.
  Both PR checks and the manual publish workflow run `npm run check`.
- The portal's `npm run check:contract` reads one immutable website-main revision
  through the public GitHub API and compares the actual schema with its local copy
  and this lock. API/read failures fail the check, with no silent skip.

The lock is a verified consumer baseline, not a live query of the private portal
or proof of the currently deployed Cloud Run revision. Confirm deployment during
any coordinated schema rollout. This avoids adding private credentials to public
website PR workflows.

## Changing the contract

1. Prefer template-only changes when the goal is presentation. Required stored
   data may remain hidden; the participation text is intentionally retained.
2. For a contract change, prepare linked PRs in both repositories. Update portal
   parsing/types, field validation, forms/previews, fixtures and regression tests,
   including existing drafts. Merely replacing its JSON schema is insufficient.
3. Deploy portal support for both the old and proposed contracts first, keeping
   exact checks for each explicitly supported version. Verify the deployed
   revision can still list/edit existing events. Do not introduce a mismatch
   window by switching one strict schema copy first.
4. Update the website schema and content, and update the compatibility lock from
   the reviewed portal schema at an immutable commit. Its `sha256` is calculated
   over `JSON.stringify(JSON.parse(schemaText))`. Record the portal repository,
   commit and schema path. Never refresh the lock from the website schema alone.
5. Run both repositories' contract commands against the paired local schema
   (`node scripts/check-website-contract.mjs --website-dir ../pcbc-website` in the
   portal), then their normal checks. Merge the website PR, rerun the portal's
   remote check against website main, and complete the portal rollout. Remove old
   contract support only after saved drafts and deployed readers are compatible.

Keep the existing GitHub `check` status required by main branch protection.
Repository owners must retain that setting; adding a script alone does not prevent
someone bypassing checks with direct/admin writes.
