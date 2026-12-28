# Event contract shared with the church portal

The canonical event schema lives at `schemas/event-v1.schema.json` in this public
website repository. The portal vendors an exact copy at
`Pillar-Chinese-Bible-Church/pcbc-dashboard/src/features/website/event-v1.schema.json`.
The compatibility checks compare `JSON.stringify(JSON.parse(schema))`. A different required-field list or even reordered keys can break the contract. Retain the exact schema guard across both repositories. The production publisher reads approved events from Firestore.

## Checks

- `npm run check:contract` compares the schema against
  `schemas/portal-event-contract.json`, a digest verified against the portal commit
  named in that lock. It also checks the event collection and referenced images
  against the portal rules below. After `npm ci` it runs offline without portal credentials.
- `npm run validate`, `npm test`, and `npm run check` also enforce compatibility.
  Content validation rejects missing required event fields, including `joining`.
  Both PR checks and qualifying main code builds run `npm run check`.
- The portal's `npm run check:contract` reads one immutable website-main revision
  through the public GitHub API and compares the actual schema with its local copy
  and this lock. API/read failures fail the check, with no silent skip.

The lock is a verified consumer baseline, not a live query of the private portal
or proof of the currently deployed Cloud Run revision. Confirm deployment during
any coordinated schema rollout. This avoids adding private credentials to public
website PR workflows.

## Event content checks

The required **check** job runs `npm run check`, which calls the same event
validation as `npm run check:contract` before building either site. This covers
every entry in the local `content/events.yml` fixture, including drafts, samples and past events. A fixture check cannot attest live data. The private publisher validates editorial input separately. One invalid collection entry can prevent a reader from listing events.

- Keep the Git fixture at or below 8 MiB. The [private API](DIRECT-PUBLISHING.md#json-api) has a separate, smaller production content limit. The website and portal YAML parsers must
  read the same values. Quote ambiguous text such as `"001"` or `"True"`.
- Use a unique slug of up to 80 characters. Start and end timestamps allow 40
  characters each, addresses 500, each URL 2,000 and image paths 200.
- Each translation of title, summary, location, joining, details and image alt
  text allows 12,000 UTF-16 code units. All text limits use JavaScript string length.
- Referenced fixture images must exist under `src/images`, have JPEG, PNG or WebP file
  signatures and be at most 5 MiB.

The shared schema does not encode all of these rules. When the portal changes,
compare `scripts/check-portal-events.mjs`, its tests and the pinned `yaml` version
with the portal's `src/features/website/{model,event-validation,event-collection,github-content,image-data}.ts`
and package lock. These checks were verified against dashboard commit
`764877e8342df4ed1250259200d9cc107aed6ff1`.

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
