# Pillar Chinese Bible Church website · 柱石华人圣经教会

[Live website](https://pillarcbc.org/) · [同工编辑指南](EDITING.md) · [Staff Portal](https://portal.pillarcbc.org/)

The church website is available in Simplified Chinese, Traditional Chinese and English. Firebase Hosting and Cloud Run serve the approved release. Cloudflare currently provides authoritative DNS. The former hosting project and comparison site are retired.

## How changes go live

| Task | Where to edit | How it reaches visitors |
| --- | --- | --- |
| Publish an event, sermon, bulletin or Sunday School lesson | [Portal](PORTAL-PUBLISHING.md) | Save privately, review the exact preview, then approve. Google activates the verified release and records the approval in Firestore. |
| Change a fellowship time, photo, translation, template or style | Git, using a reviewed pull request | A qualifying merge to `main` starts [production-website in Cloud Build](AUTOMATIC-RELEASE.md). It rebuilds with the current approved editorial content. |
| Change a shared schema | Both website and Dashboard maintainers | [Coordinate compatible readers, tests and rollout](EVENT-CONTRACT.md) before switching. |
| Check form delivery | [Contact form guide](CONTACT-SETUP.md) | Google reCAPTCHA, a separate Firestore rate limiter and Resend protect delivery to the church inbox. |

A Portal approval does not require a Git commit. A code merge does not send subscriber mail. After a release, compare the [public marker](https://pillarcbc.org/assets/release.json) and its build and release headers with the expected values. The marker revision tracks editorial content. It can stay unchanged across code deployments.

## Find a page

Start with the path after the language prefix. [Eleventy](eleventy.config.js) builds local pages. The [production renderer](pilot/pages.mjs) uses the shared filters, data registration and Nunjucks templates. It also has an explicit list of pages.

| Page or feature | Template and behavior |
| --- | --- |
| Homepage and weekly schedule | [Home](src/index.njk) → [sections](src/_includes/home-content.njk) and [shared footer](src/_includes/base.njk) use [weeklySchedule](lib/gatherings.js) |
| Navigation, language and layout | [Base](src/_includes/base.njk), [languages](lib/locales.js), [language selection](src/lang.njk), [styles](src/styles.njk) and [site interactions](src/assets/site.js) |
| About, beliefs and giving | [About](src/about.njk), [Teach](src/teach.njk) and [Giving](src/giving.njk). The [copy button](src/assets/giving.js) reports only the latest attempt. Keep the email selectable if clipboard access fails. |
| Events and calendar downloads | [Home cards](src/_includes/events.njk), [event details](src/event.njk), [calendar](src/event-calendar.njk) and [event rules](lib/events.js) |
| Sermons and bulletins | [Archive](src/sermons.njk), [dated entry](src/sermon-entry.njk), [bulletin shortcut](src/bulletin.njk) and [weekly selection](lib/weekly-bulletin.js) |
| Sunday School | [Archive and lesson](src/sunday-school.njk), [partials](src/_includes/sunday-school) and [lesson rules](lib/sunday-school.js) |
| Contact | [Form](src/contact.njk), [browser behavior](src/assets/contact.js) and [delivery guide](CONTACT-SETUP.md) |

## Static content in Git

All eight YAML sections below and the static artwork they reference are production inputs. Edit them in a short-lived branch, run local checks, obtain an independent review and confirm the deployment after the merge.

| File | What it controls |
| --- | --- |
| [homepage.yml](src/_data/homepage.yml) | Welcome, Sunday section, weekly gatherings, Church Life, verse and values heading |
| [site.yml](src/_data/site.yml) | Church name, address, email, Sunday hours and public links |
| [about.yml](src/_data/about.yml) | Introduction, mission and pastor details |
| [beliefs.yml](src/_data/beliefs.yml) | Statement of faith |
| [values.yml](src/_data/values.yml) | Core values |
| [photos.yml](src/_data/photos.yml) | Photo strip |
| [giving.yml](src/_data/giving.yml) | Giving methods, instructions, contact information and QR image |
| [events.yml](src/_data/events.yml) | Section heading only. Edit actual events in the Portal. |

For a fellowship time, edit `week.gatherings` in [homepage.yml](src/_data/homepage.yml). Use a weekday key and quoted 24-hour time in the church’s Pacific time zone. Check the homepage and footer in all languages.

Use the localized `zh` and `en` values. Where supported, `hant` overrides the automatic OpenCC conversion. Update existing overrides whenever the Simplified Chinese copy changes. Interface copy lives in [ui.js](src/_data/ui.js), [contact.js](src/_data/contact.js), [lessonUi.js](src/_data/lessonUi.js) and [sermonUi.js](src/_data/sermonUi.js).

Store approved static photos under [src/images](src/images/). Include accessible descriptions. Remove sensitive metadata and obtain permission before committing photos to this public repository. Reserve `event-` and `bulletin-` filenames for editorial media. Verify giving instructions and the original QR together. Keep the QR intact without recompression.

## Public links and retention

- Unprefixed links, including `/bulletin/`, open in Simplified Chinese unless the visitor has saved a different language on the site. Browser language settings have no effect. Use `/en/` or `/zh-hant/` for a specific translation, or `?lang=zh-Hans` for Simplified Chinese.
- An event uses `/events/<slug>/`. Keep its slug stable. The daily Google expiry service removes public events seven complete days after their end. Previously issued poster URLs need to keep working for existing email.
- Each Sunday uses one stable date for the [sermon archive](https://pillarcbc.org/sermons/), `/sermons/YYYY-MM-DD/` and its `bulletin/` page. Share [the weekly bulletin](https://pillarcbc.org/bulletin/) for reusable signs and dated links for a specific service. The shortcut chooses the latest eligible bulletin through the current Sunday in Pacific time. The week starts Monday. Both the shortcut and archive can roll over without a rebuild.
- In **Sunday Worship Material**, publish the service and bulletin together, then add the recording to that service when ready. Past sermons remain available. Review [email covers](PORTAL-PUBLISHING.md#email-covers) separately from the on-page bulletin.
- [Adult Sunday School](SUNDAY-SCHOOL.md) uses permanent lesson IDs. Slides and recordings can be published at different times for the same lesson.

## Run it on your computer

Use Node 22.12 or newer in the Node 22 series with the committed package lock. The local `content/` files are fixtures. No local build reads live Portal drafts or replaces production collections. Keep private data out of Git.

```sh
npm ci
npm run check:contract
npm run dev
```

Open [the local site](http://localhost:8080/). Use `npm run dev:school` for lesson examples and `npm run dev:sermons` for [weekly sermon scenarios](http://localhost:8088/_preview/sermons/bulletin/home/). Check small screens, all three languages, media, internal links and loading or error states. Private editorial previews are available in the Portal.

## Browsing published records

Sermons and Sunday School use ordinary links and six past items per archive page. The featured item is separate. Search loads its index on first use. Visitors can continue browsing and retry if search is unavailable. The shared bulletin shortcut still resolves to a dated page on the server. The archive page shows its heading and navigation immediately. Placeholders match the featured record and rows until their content arrives. A failed request leaves a retry button and a full-page link.

With direct reads, the homepage renders without waiting for any event records. As Events approaches the viewport, or when a visitor jumps there, the browser loads up to three cards. **More events** opens the next server-rendered page without JavaScript. With JavaScript, the carousel loads the next batch in place. If the schedule changed, it reloads the first batch. Slow initial requests leave a link to the event listing and the rest of the homepage available.

## Engineering checks and content contracts

- [AI development skill](.agents/skills/website-development/SKILL.md) and [repository instructions](AGENTS.md)
- [Engineering and design checklist](docs/BEST_PRACTICES.md) and [performance measurements](docs/PERFORMANCE.md)
- [Choose a check](tests/README.md#choose-a-check) or [run the full checks](tests/README.md#run-the-full-checks)
- [Shared event contract](EVENT-CONTRACT.md) and [publication records](google/README.md#trace-a-publication)

Keep the required GitHub `check` status on `main`. Verify the [release](AUTOMATIC-RELEASE.md) separately after a merge.

## Operations and recovery

See the [Google components](google/README.md), [private publisher contract](DIRECT-PUBLISHING.md) and [release recovery guide](AUTOMATIC-RELEASE.md#recovery). Keep the verified historical settings fixture, original media, release pins, approval history and subscriber receipts. Recover a publishing error with the original approval record. Correct a published editorial mistake through a new reviewed Portal change. Use a compatible code release for an application regression. Never restore the retired hosting configuration or rely on its released hostname.
