# Adult Sunday School

The website reads `content/sunday-school.yml` independently of sermons, bulletins
and events. The local portal rehearsal models updates to this file by lesson ID. The current event publisher has no
permission to publish lessons.

## Version 1 contract

The file contains exactly `version: 1` and an `items` array, initially empty.
Validate each record against [lesson v1](schemas/lesson-v1.schema.json) with
draft-07 and date format checking. Also enforce unique IDs across the entire file,
including drafts. Unknown keys fail validation. Quote ambiguous YAML strings.

| Field | Meaning |
| --- | --- |
| `id` | Immutable slug, up to 80 lowercase ASCII letters and digits with single hyphens between groups. Generate once, independently of date and translations. |
| `date` | Calendar date in YYYY-MM-DD format. Any weekday and multiple lessons per date are allowed. |
| `published` | Boolean. True makes the lesson public on the next website build, including future dates. A draft is excluded from pages, search, navigation between lessons and the sitemap. |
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
is for local review only. Normal builds and all Cloudflare branches exclude the
fixtures. Use `npm run dev` for the actual collection.

Run `npm run check:contract`, `npm run check` and `npm run test:browser`.
Browser tests build an isolated copy with synthetic content and mock external
players. The public repository can expose draft source text even though drafts
are absent from the built website. Keep private material out of the file.

## Local portal rehearsal

The portal and website rehearse lesson updates against fictional data. The
[lesson policy](lib/lesson-publication.js) accepts a single published row
replacement in place or one append. It validates the entire file on each side
and rejects deletions, renames, edits to private rows and unrelated changes.

Run `node --test tests/portal-publication.test.js` to check the isolated
scope against the same preview and full diff rules as the other publishers.
The deployed contract excludes lessons. The rehearsal never sends a dispatch,
writes content or changes how events and sermons are published.
