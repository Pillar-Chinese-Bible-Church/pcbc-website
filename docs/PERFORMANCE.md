# Website performance

## Archive loading

Sermons and Sunday School preload only the current page’s full HTML in parallel with styles and fonts. The asynchronous loader prioritizes the first recording thumbnail and fills the [matching placeholders](BEST_PRACTICES.md#loading-dynamic-content) when the page is ready. Keep the preload and fetch on the same URL and credential mode. Check the network panel for a single `?view=full` request and no search index until interaction. Run [the archive browser tests](../tests/browser/archive-loading.spec.js) with the font response held open.

## Measure the homepage

After [local setup](../README.md#run-it-on-your-computer), install Chromium with `npx --no-install playwright install chromium`. Start `npm run dev`. In another terminal run the [measurement script](../scripts/measure-homepages.mjs) against the local server.

```sh
npm run measure:homepages -- http://localhost:8080
```

Omitting the origin targets the live website. Set `PLAYWRIGHT_CHANNEL=msedge` to use an installed Microsoft Edge browser. Use the same origin, browser and fixtures for both versions. The script runs three fresh Pixel 7 contexts for Simplified Chinese, Traditional Chinese and English with 150 ms latency, 200,000 bytes per second download, 93,750 bytes per second upload and 4× CPU throttling. Loopback runs block external requests, including fonts. Compare local runs against local runs and check again on the deployed site.

Add `--journeys` on a server with working weekly routes to include Sermons, Sunday School and direct bulletin navigation. Verify that the weekly link resolves to a real dated bulletin before comparing bulletin timings. Static Eleventy output alone serves the empty fallback there.

| Route | Mobile LCP target |
| --- | --- |
| Homepage | Under 2.5 seconds |
| Sermons and Sunday School | Under 2 seconds each |
| Weekly bulletin including the redirect | Under 1.5 seconds |

The summary flags a median largest contentful paint (LCP) above the budget, any cumulative layout shift (CLS) of 0.1 or more, or an initial search index request. Three laboratory runs help identify regressions. Use a representative sample for field percentiles. Check time to first byte (TTFB), hero and total image bytes, and font responses separately. Inspect a desktop viewport too.

The [homepage](../src/_includes/home-content.njk) flags the hero, entrance and ministry photos for [mobile sources](../lib/mobile-photos.js). The static build and public renderer offer candidates up to 640 pixels wide on phones up to 640 CSS pixels. Wider screens retain the full responsive set. Only the hero should be eager and high priority. Keep the original photo dimensions, localized captions and the uncapped gallery viewer.

A fresh browser context can hit a warm server. For a repeat visit, reload in the same context with caching enabled. Record the URL, language, build and cache conditions with the results. Local Eleventy timings exclude production hosting and Firestore.

## Locate the delay

| Observation | Inspect | Verify |
| --- | --- | --- |
| Text or hero appears late after HTML arrives | Browser waterfall, LCP element, font requests, [layout](../src/_includes/base.njk) and [responsive photos](../pilot/static-photos.mjs) | Compare the selected image size, transferred bytes and layout at mobile and desktop widths |
| First HTML response is slow | [Reader](../pilot/reader.mjs), [snapshot](../pilot/snapshot.mjs) and [page renderer](../pilot/pages.mjs) | Run the [reader checks](../tests/README.md#choose-a-check) for concurrent reads, cache reuse and invalidation |
| Page still shows an earlier edit | [Release and approval identifiers](../google/README.md#trace-a-publication) and response cache headers | Compare the same localized path after the [shared cache interval](../DATA-PUBLISHING.md#publishing-a-change) |

Preserve isolation between releases and private previews. Check a changed revision, an expired event and a Sunday rollover before extending cache lifetimes.
