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

- **Name the regression.** Look for a test that already exercises the behavior. Add a labeled input to an existing case when the expected rule is the same. Keep separate coverage for independent failures such as a stale approval and a failed upload.
- **Choose the smallest test that can catch it.** Test data rules in Node, generated links and metadata against rendered output, and browser behavior such as focus and navigation in Playwright. Keep a real render when the output itself is under test.
- **Reuse expensive setup safely.** Share a starting render only for identical inputs. Copy mutable files, buffers and records for each test, as in the [publisher fixture](publisher-v2/fixture.mjs). Keep workers independent and verify cache misses still reach the [real renderer](direct-fallback.test.js).
- **Control time.** Use a fixed clock for date boundaries. For retries, record the requested delays and assert their sequence and final outcome without sleeping. See the [storage tests](release-store.test.js).
- **Measure and preserve coverage.** Find the slowest cases in the test output. Repeat the same focused command before and after with comparable cache and worker settings. Report timings and test counts. Before removing a case, identify where the same failure is still caught, including affected languages and publishing paths. Never skip cases or weaken assertions for speed.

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
