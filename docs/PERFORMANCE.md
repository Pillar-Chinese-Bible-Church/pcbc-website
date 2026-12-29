# Website performance

## Measure the homepage

After [local setup](../README.md#run-it-on-your-computer), install Chromium with `npx --no-install playwright install chromium`. Start `npm run dev`. In another terminal run the [measurement script](../scripts/measure-homepages.mjs) against the local server.

```sh
npm run measure:homepages -- http://localhost:8080
```

Omitting the origin targets the live website. Use the same origin, browser and fixtures for both versions. The script runs three fresh Pixel 7 contexts per Chinese locale with network and CPU throttling. Compare the median largest contentful paint (`lcpMs`), transferred font bytes and font responses for each locale. Inspect English separately at `/en/`.

A fresh browser context can hit a warm server. For a repeat visit, reload in the same context with caching enabled. Record the URL, language, build and cache conditions with the results. Local Eleventy timings exclude production hosting and Firestore.

## Locate the delay

| Observation | Inspect | Verify |
| --- | --- | --- |
| Text or hero appears late after HTML arrives | Browser waterfall, LCP element, font requests, [layout](../src/_includes/base.njk) and [responsive photos](../pilot/static-photos.mjs) | Compare the selected image size, transferred bytes and layout at mobile and desktop widths |
| First HTML response is slow | [Reader](../pilot/reader.mjs), [snapshot](../pilot/snapshot.mjs) and [page renderer](../pilot/pages.mjs) | Run the [reader checks](../tests/README.md#choose-a-check) for concurrent reads, cache reuse and invalidation |
| Page still shows an earlier edit | [Release and approval identifiers](../google/README.md#trace-a-publication) and response cache headers | Compare the same localized path after the [shared cache interval](../DATA-PUBLISHING.md#publishing-a-change) |

Preserve isolation between releases and private previews. Check a changed revision, an expired event and a Sunday rollover before extending cache lifetimes.
