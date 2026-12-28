# Adult Sunday School

IT editors use **Adult Sunday School** in the [Portal](https://portal.pillarcbc.org/apps/sunday-school) to save a private draft. A reviewed lesson is published under one immutable ID in the website's Firestore collection of lessons. The Git copy in `content/sunday-school.yml` is a development fixture.

## Version 1 contract

The lessons collection contains `version: 1` and an `items` array.
Validate each record against [lesson v1](schemas/lesson-v1.schema.json) with
draft-07 and date format checking. Also enforce unique IDs across the entire collection,
including drafts. Unknown keys fail validation. Quote ambiguous YAML strings.

| Field | Meaning |
| --- | --- |
| `id` | Immutable slug, up to 80 lowercase ASCII letters and digits with single hyphens between groups. Generate once, independently of date and translations. |
| `date` | Calendar date in YYYY-MM-DD format. Any weekday and multiple lessons per date are allowed. |
| `published` | Boolean. An approved lesson is public upon activation, including future dates. A draft is excluded from pages, search, navigation between lessons and the sitemap. |
| `title`, `speaker` | Required localized plain text objects. |
| `series` | Optional localized free text. Omit when absent. A future editor can suggest existing series while allowing new values. |
| `recording` | Required. Use `pending` for an expected recording, `ready` for a playable one and `unavailable` when none will be provided. |
| `youtube_id` | Required only for `ready` and forbidden otherwise. Use the 11-character video ID. |
| `slides_url` | Optional published Google Slides URL, up to 2,000 characters. |

Localized objects require nonblank `zh` and `en` strings. An optional nonblank
`hant` overrides the site's Simplified-to-Traditional conversion for that field.
Each translation allows up to 12,000 characters. Omit unused optional fields.

## Publishing and updates

- A published lesson needs slides, a ready recording, or both. For slides first,
  set `slides_url` and `recording: pending`. When the recording arrives, set
  `recording: ready` and add `youtube_id` on the same item. Keep its ID and slides.
- Use the Google Slides **Publish to the web** link in the form
  `https://docs.google.com/presentation/d/e/<published-id>/pub` or the equivalent
  `/embed` URL. The website derives both links from that ID and discards playback
  options. Keep automatic republishing enabled for subsequent edits. Verify
  access in a signed-out browser. Validation checks URL structure only.
- The site embeds the hosted presentation. It displays a YouTube thumbnail or a
  branded title card made from the lesson text. No file or image upload is needed.
- Keep lessons indefinitely. The newest published date is featured. Ties sort by
  ID in ascending ASCII order. Past lessons are searchable by translated title,
  speaker or series and paginated six per page. No weekly rollover applies.
- The archive is `/sunday-school/` and each lesson is `/sunday-school/<id>/`.
  Prefix either path with `/zh-hant` or `/en` for other languages. Use
  `#recording` and `#slides` only when that medium exists.

## Local review

Run `npm run dev:school` and open [the local archive](http://localhost:8089/en/sunday-school/).
It uses fictional lessons in `tests/fixtures/sunday-school.js`, placeholder videos
and an illustrative public deck. The separate output in `.cache/school-preview`
is for local review only. The standard local build reads the repository fixture. Keep private material out of this public repository.

Run `npm run check:contract`, `npm run check` and `npm run test:browser`. Browser tests build an isolated copy with synthetic content and mock external players.

## Portal publication

1. Save a draft, verify the video and published Slides link, then generate a private preview. Check all three languages and both players when present. External media has its own visibility settings.
2. Use **Update preview** after a code release or intervening publication. A private preview is tied to the reviewed release and build. Only approve after checking the refreshed pages.
3. Approve once. The Portal records the decision and calls Google's private publisher. Confirm the status and check the [public archive](https://pillarcbc.org/sunday-school/) and the lesson's permanent link. A lesson does not request subscriber email.
4. If a result is unclear, check the existing approval first. Follow [publication and recovery](PORTAL-PUBLISHING.md). Keep the original ID for corrections and later recording updates.
