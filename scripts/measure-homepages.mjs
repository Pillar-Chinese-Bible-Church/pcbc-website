import { chromium, devices } from "@playwright/test";
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({ options: { journeys: { type: "boolean" } }, allowPositionals: true });
const url = new URL(positionals[0] || "https://pillarcbc.org");
const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const results = [];

async function measure(language, path) {
  const context = await browser.newContext({ ...devices["Pixel 7"], locale: language, serviceWorkers: "block" });
  try {
    if (loopback) {
      await context.route("**/*", route =>
        new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
    }
    const page = await context.newPage();
    const session = await context.newCDPSession(page);
    await session.send("Network.enable");
    await session.send("Network.emulateNetworkConditions", {
      offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 93_750,
    });
    await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const fonts = new Set();
    let fontBytes = 0;
    let fontResponses = 0;
    session.on("Network.responseReceived", ({ requestId, response }) => {
      if (["fonts.gstatic.com", "fonts.googleapis.com"].includes(new URL(response.url).hostname) && response.status < 400) {
        fonts.add(requestId);
      }
    });
    session.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
      if (fonts.has(requestId)) {
        fontBytes += encodedDataLength;
        fontResponses++;
      }
    });
    await page.addInitScript(() => {
      window.lastLcp = 0;
      new PerformanceObserver(entries => {
        window.lastLcp = entries.getEntries().at(-1)?.startTime || window.lastLcp;
      }).observe({ type: "largest-contentful-paint", buffered: true });
      // CLS uses the largest session window of unexpected layout shifts.
      let start, last, sum;
      window.cls = 0;
      new PerformanceObserver(entries => {
        for (const entry of entries.getEntries()) {
          if (entry.hadRecentInput) continue;
          const now = entry.startTime;
          if (last === undefined || now - last >= 1000 || now - start >= 5000) {
            start = now;
            sum = 0;
          }
          last = now;
          sum += entry.value;
          window.cls = Math.max(window.cls, sum);
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const response = await page.goto(new URL(path, url).href, { waitUntil: "networkidle", timeout: 30_000 });
    if (!response?.ok()) throw new Error(`Unavailable: ${path} (${response?.status()})`);
    if (await page.locator("html").getAttribute("lang") !== language) throw new Error(`Wrong language: ${path}`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => window.lastLcp > 0);
    const timings = await page.evaluate(() => {
      const [nav] = performance.getEntriesByType("navigation");
      const resources = performance.getEntriesByType("resource");
      const hero = document.querySelector(".hero-img");
      if (hero && !hero.naturalWidth) throw new Error("Homepage photo unavailable");
      return {
        ttfbMs: Math.round(nav.responseStart),
        lcpMs: Math.round(window.lastLcp),
        cls: Number(window.cls.toFixed(4)),
        heroBytes: resources.find(r => r.name === hero?.currentSrc)?.encodedBodySize ?? 0,
        imageBytes: resources.filter(r => r.initiatorType === "img").reduce((n, r) => n + r.encodedBodySize, 0),
        searchRequests: resources.filter(r => new URL(r.name).pathname.endsWith("/search.json")).length,
      };
    });
    return { ...timings, fontBytes, fontResponses };
  } finally {
    await context.close();
  }
}

try {
  const routes = values.journeys ? ["/", "/sermons/", "/sunday-school/", "/bulletin/"] : ["/"];
  for (const [language, prefix] of [["zh-Hans", ""], ["zh-Hant", "/zh-hant"], ["en", "/en"]]) {
    for (const route of routes) {
      for (let run = 1; run <= 3; run++) {
        results.push({ language, route, run, ...await measure(language, prefix + route) });
      }
    }
  }
  console.table(results);
  const targets = { "/": 2500, "/sermons/": 2000, "/sunday-school/": 2000, "/bulletin/": 1500 };
  const summaries = [];
  for (const { language, route } of results.filter(row => row.run === 1)) {
    const rows = results.filter(row => row.language === language && row.route === route);
    const median = key => rows.map(row => row[key]).sort((a, b) => a - b)[1];
    const maxCls = Math.max(...rows.map(row => row.cls));
    const searchRequests = rows.reduce((n, row) => n + row.searchRequests, 0);
    summaries.push({ language, route, medianTtfbMs: median("ttfbMs"), medianLcpMs: median("lcpMs"),
      targetLcpMs: targets[route], maxCls, searchRequests,
      review: median("lcpMs") >= targets[route] || maxCls >= 0.1 || searchRequests > 0 });
  }
  console.table(summaries);
} finally {
  await browser.close();
}
