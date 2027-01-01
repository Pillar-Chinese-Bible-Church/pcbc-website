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

Run `npm run test:browser -- tests/browser/archive-loading.spec.js tests/browser/sunday-school.spec.js tests/browser/event-pages.spec.js` for archive placeholders, lazy loading, deferred search, retry, event continuation, changed schedules and no-script links. Both suites use fictional data and intercept network requests.

## Writing efficient tests

- **Name the regression.** Find the closest existing test. Extend it with a labeled input when only the data changes. Give independent failures distinct assertions and names.
- **Choose the smallest test that can catch it.** Check data rules in Node and generated links and metadata against real rendered output. Keep complete browser journeys for critical paths and interactions such as keyboard navigation, focus and responsive menus. Test content variations against the built pages when no interaction changes.
- **Keep tests independent.** Share a starting render only for identical inputs. Copy mutable files, buffers and records for each test, as in the [publisher fixture](publisher-v2/fixture.mjs). Keep workers independent and verify cache misses still reach the [real renderer](direct-fallback.test.js).
- **Control time.** Use a fixed clock for date boundaries. For application retries, record the requested delays and assert their sequence and final outcome as in the [storage tests](release-store.test.js). After navigating, wait for the expected page or focus change. Avoid fixed sleeps. Never mask a race with test retries or longer timeouts. Never skip cases or weaken assertions for speed.
- **Prove coverage.** Before moving or deleting a case, name the surviving test and assertion that catch the same regression for each affected language, viewport, render mode and publishing path. Keep the original until the replacement can detect the failure.
- **Measure the cost.** For substantial changes, report test counts by layer and before-and-after timings with the same workers and cache conditions. Look for repeated setup and slow waits. When CI changes, include elapsed time and total runner minutes. Keep private data out of diagnostics.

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

## Collection migration

Run the publisher suite for conversion, corruption, large archives and recovery.
For a local conditional-write rehearsal, start a disposable Firestore emulator
bound only to loopback with project `demo-pcbc-collections`. Set
`FIRESTORE_EMULATOR_HOST=127.0.0.1:18762` to match its port and run
`node tests/publisher-v2/collections-emulator.mjs`. The script creates a unique
database in that emulator. It uses synthetic content and in-memory object storage.
See [the production procedure](../google/COLLECTIONS.md) separately.
