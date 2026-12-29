# Test the website

Use Node 22.12 or later in the 22 series. Run commands from the repository root. Install locked dependencies with `npm ci` and start with `npm run check:contract`. This checks the event schema against the pinned Portal contract and validates records and images. For a coordinated change, follow the [cross-repository procedure](../EVENT-CONTRACT.md).

## Choose a check

| Change | Focused command |
| --- | --- |
| Weekly schedule, localized fields or static photos | `node --test tests/content-quality.test.js tests/static-settings.test.js` |
| Event records, detail page or calendar | `node --test tests/event-contract.test.js tests/events.test.js tests/event-calendar.test.js` |
| Sermons and bulletin rollover | `node --test tests/sermons.test.js tests/weekly-sermons.test.js tests/weekly-bulletin.test.js` |
| Lesson data or links | `node --test tests/sunday-school.test.js` |
| Contact form and delivery handling | `node --test tests/google-form-flow.test.js tests/contact-delivery.test.js` |
| Rendering and caching | `node --test tests/google-cold-reads.test.js tests/rendering-pilot/reader.test.mjs` |
| Direct publisher rules, rendering, preview cache and packaging | `node --test tests/direct*.test.js` |
| Storage retries and write conflicts | `node --test tests/release-store.test.js` |
| Approval, media or publication | `node --test tests/publisher-v2/*.test.mjs` |
| Release decisions and packaged inputs | `node --test tests/main-release.test.js tests/source-inventory.test.js` |

Browser tests serve built files from `_site/` through Playwright. Generate a fresh build with `npm run check` and install Chromium as below. For example, check the weekly schedule in all three languages with `npm run test:browser -- tests/browser/site.spec.js -g "weekly schedule"`. For lessons use `npm run test:browser -- tests/browser/sunday-school.spec.js`.

## Run the full checks

The required `check` status depends on two parallel jobs. The site job runs contract, generated-site and browser checks. The publisher job runs both Python suites and the publisher Node tests. Both must succeed.

Run the [GitHub checks](../.github/workflows/check.yml) on the commit under review. Packaged reader tests use committed files. Check the working tree for uncommitted changes before relying on their result.

```sh
npm ci
npm run check:contract
python3 -I -B tests/test_website_deploy.py
python3 -I -B tests/publisher-v2/deployment.py
node --test tests/publisher-v2/*.test.mjs
npm run check
npx --no-install playwright install chromium
npm run test:browser
```

CI also installs Chromium system dependencies on Linux with `--with-deps`. [The check script](../scripts/check.mjs) validates content, runs the top-level Node tests and selected rendering tests, then builds and checks preview and production variants. It replaces `_site/` on each build. Run browser tests after it finishes.

Use `npm run test:rehearsal` separately for historical publishing fixtures. For a release, verify the [deployment workflow and public pages](../AUTOMATIC-RELEASE.md#ordinary-deployments) after the merge.
