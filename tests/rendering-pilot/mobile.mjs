// Loopback timing only. No third-party fonts, slides, thumbnails or players.
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { websiteFromRelease } from "../../google/reader.mjs";
import { canonicalHandler } from "../../google/canonical-reader.mjs";
import { listen } from "../../pilot/listen.mjs";
import { start } from "./local.mjs";

const app = await start({ port: Number(process.env.PCBC_PILOT_PORT || 18876) });
let server, browser;
try {
  const { base, config, store, connection } = app;
  const render = websiteFromRelease(async () => base, config.clock, { RECAPTCHA_SITE_KEY: config.contactKey });
  server = await listen(canonicalHandler(async () => {
    assert.equal((await store.doc("website/active")).fields.releaseId.stringValue, base.manifest.releaseId);
    return { manifest: base.manifest, render };
  }), "https://pillarcbc.org");
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true,
    javaScriptEnabled: false, serviceWorkers: "block" });
  await context.route("**/*", route => [server.origin, connection.web].includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort());
  const page = await context.newPage();
  const median = times => {
    const sorted = times.toSorted((a,b) => a-b);
    return ((sorted[9] + sorted[10]) / 2).toFixed(2);
  };
  for (const prefix of ["", "/zh-hant", "/en"]) {
    for (const suffix of ["/sunday-school/", "/sunday-school/lift-my-eyes/"]) {
      const path = prefix + suffix;
      const stats = [[], []];
      for (let pair = 0; pair <= 20; pair++) {
        for (const which of pair % 2 ? [1, 0] : [0, 1]) {
          const response = await page.goto([server.origin, connection.web][which] + path);
          assert.equal(response.status(), 200);
          const { width, title, ttfb } = await page.evaluate(() => {
            const timing = performance.getEntriesByType("navigation")[0];
            return { width: document.documentElement.scrollWidth, title: document.querySelector("h1").innerText,
              ttfb: timing.responseStart - timing.requestStart };
          });
          assert(width <= 390 && title && ttfb >= 0);
          if (pair) stats[which].push(ttfb);
        }
      }
      console.log(JSON.stringify({ path, staticMs: median(stats[0]), selectedMs: median(stats[1]) }));
    }
  }
} finally {
  await browser?.close();
  server?.close();
  await app.close();
}
