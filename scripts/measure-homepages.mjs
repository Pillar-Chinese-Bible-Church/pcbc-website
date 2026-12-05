import { chromium, devices } from "@playwright/test";

const origin = new URL(process.argv[2] || "https://pillarcbc.org").origin;
const browser = await chromium.launch();
const results = [];

try {
  for (const [language, route] of [["zh-Hans", "/"], ["zh-Hant", "/zh-hant/"]]) {
    for (let run = 1; run <= 3; run++) {
      const context = await browser.newContext({ ...devices["Pixel 7"], locale: language });
      try {
        const page = await context.newPage();
        const session = await context.newCDPSession(page);
        await session.send("Network.enable");
        await session.send("Network.emulateNetworkConditions", {
          offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 93_750,
        });
        await session.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        const fontResources = new Set();
        let fontBytes = 0;
        let fontResponses = 0;
        session.on("Network.responseReceived", ({ requestId, response }) => {
          if (["fonts.gstatic.com", "fonts.googleapis.com"].includes(new URL(response.url).hostname) && response.status < 400) {
            fontResources.add(requestId);
          }
        });
        session.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
          if (fontResources.has(requestId)) {
            fontBytes += encodedDataLength;
            fontResponses++;
          }
        });
        await page.addInitScript(() => {
          window.lastLcp = 0;
          new PerformanceObserver(entries => {
            window.lastLcp = entries.getEntries().at(-1)?.startTime || window.lastLcp;
          }).observe({ type: "largest-contentful-paint", buffered: true });
        });
        const response = await page.goto(new URL(route, origin).href, { waitUntil: "networkidle", timeout: 30_000 });
        if (!response?.ok()) throw new Error(`Homepage unavailable: ${language} (${response?.status()})`);
        if (await page.locator("html").getAttribute("lang") !== language) throw new Error(`Wrong homepage language: ${language}`);
        await page.evaluate(() => document.fonts.ready);
        await page.waitForFunction(() => window.lastLcp > 0);
        results.push({ language, run, lcpMs: Math.round(await page.evaluate(() => window.lastLcp)), fontBytes, fontResponses });
      } finally {
        await context.close();
      }
    }
  }
  console.table(results);
} finally {
  await browser.close();
}
