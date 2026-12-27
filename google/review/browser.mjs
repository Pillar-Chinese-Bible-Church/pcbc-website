// Anonymous lab runs. One fresh browser context per navigation. No stored
// profiles, request traces, cookies, contact actions, media embeds or analytics.
import { chromium, devices } from "@playwright/test";
import { parseArgs } from "node:util";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import sharp from "sharp";
import { live, review, verify, pin, sourceSha, lesson, hash, quantile } from "./paired.mjs";

const { values: opts } = parseArgs({ options: {
  out: { type:"string" }, rounds: { type:"string" }, baseline: { type:"boolean" }, route: { type:"string" },
  device: { type:"string" }, region: { type:"string" }, window: { type:"string" }, start: { type:"string" },
} });
const paths = { home: "/", traditional: "/zh-hant/", english: "/en/", lesson,
  bulletin: "/en/sermons/2026-12-27/bulletin/", archive: "/sermons/", about: "/en/about/", giving: "/giving/" };
const keys = opts.route ? opts.route.split(",") : ["home","traditional","lesson","bulletin"];
const profiles = opts.device ? [opts.device] : ["desktop","mobile"];
const rounds = Number(opts.rounds || 1), start = Number(opts.start || 0);
assert.ok(opts.out && !existsSync(opts.out) && Number.isInteger(rounds) && rounds >= 1 && rounds <= 10);
assert.ok(keys.every(k => Object.hasOwn(paths,k)) && profiles.every(k => ["desktop","mobile"].includes(k)));
for (const label of [opts.region, opts.window]) assert.match(label, /^[a-zA-Z0-9-]{1,40}$/);
const paired = !opts.baseline;
const began = new Date().toISOString();
await verify(paired);
mkdirSync(opts.out, { recursive:true });
const browser = await chromium.launch({
  ...(existsSync("/Applications/Microsoft Edge.app") ? { channel:"msedge" } : {}),
  headless:true, args:["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run"],
});
const version = browser.version();
const outcomes = [];
const samples = [];
const network = {
  desktop: { latency: 20, downloadThroughput: 5_000_000, uploadThroughput: 1_000_000, cpu: 1 },
  mobile: { latency: 150, downloadThroughput: 200_000, uploadThroughput: 93_750, cpu: 4 },
};

async function measure(origin, device, key, screenshot) {
  const path = paths[key];
  const language = path.startsWith("/en/") ? "en" : path.startsWith("/zh-hant/") ? "zh-Hant" : "zh-Hans";
  const context = await browser.newContext({
    ...(device === "mobile" ? devices["Pixel 7"] : { viewport:{ width:1440, height:900 } }),
    locale: language === "en" ? "en-US" : language === "zh-Hant" ? "zh-TW" : "zh-CN",
    serviceWorkers:"block", timezoneId:"America/Los_Angeles", reducedMotion:"reduce",
  });
  try {
    const page = await context.newPage();
    let blocked = 0, bytes = 0, failures = 0;
    const transport = await context.newCDPSession(page);
    await transport.send("Network.enable");
    const {cpu, ...rate} = network[device];
    await transport.send("Network.emulateNetworkConditions", { offline:false, ...rate });
    await transport.send("Emulation.setCPUThrottlingRate", { rate:cpu });
    transport.on("Network.loadingFinished", value => { bytes += value.encodedDataLength; });
    await context.route("**/*", route => {
      const r = route.request();
      const url = new URL(r.url());
      if (url.origin !== origin || r.method() !== "GET" || url.pathname.startsWith("/api/")) {
        blocked++;
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });
    page.on("response", r => { if (new URL(r.url()).origin === origin && r.status() >= 400) failures++; });
    page.on("pageerror", () => failures++);
    await page.addInitScript(() => {
      window.__metrics = { lcp: 0, cls: 0, first: -1, last: -1, score: 0 };
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) window.__metrics.lcp = e.startTime;
      }).observe({ type:"largest-contentful-paint", buffered:true });
      new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          if (e.hadRecentInput) continue;
          const m = window.__metrics;
          if (m.first < 0 || e.startTime - m.first > 5000 || e.startTime - m.last > 1000) {
            m.first = e.startTime;
            m.score = 0;
          }
          m.last = e.startTime;
          m.score += e.value;
          m.cls = Math.max(m.cls, m.score);
        }
      }).observe({ type:"layout-shift", buffered:true });
    });
    const response = await page.goto(origin + path, { waitUntil:"load", timeout:45000 });
    assert.equal(response?.status(), 200);
    assert.equal(page.url(), origin + path);
    assert.equal(await page.locator("html").getAttribute("lang"), language);
    if (origin === review) {
      assert.match(response.headers()["x-robots-tag"] || "", /noindex/);
      const actual = response.headers()["x-pcbc-release"];
      if (actual && actual !== pin) throw new Error("review release changed");
    }
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() => window.__metrics.lcp > 0, undefined, { timeout:10000 });
    await page.waitForLoadState("networkidle", { timeout:30000 });
    const metrics = await page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const links = [...document.querySelectorAll("a[href^='mailto:']")].map(a => a.getAttribute("href")).sort();
      return {
        lcp: Math.round(window.__metrics.lcp), cls: Math.round(window.__metrics.cls * 10000)/10000,
        ttfb: Math.round(nav.responseStart - nav.startTime), overflow: document.documentElement.scrollWidth > innerWidth + 2,
        text: document.body.innerText.replace(/\s+/g," ").trim(), links: JSON.stringify(links),
        missingImages: [...document.images].filter(i => i.complete && !i.naturalWidth && new URL(i.src).origin === location.origin).length,
        excludedImages: [...document.images].filter(i => i.complete && !i.naturalWidth && new URL(i.src).origin !== location.origin).length,
      };
    });
    const { text, links, ...timing } = metrics;
    const metricsOut = { ...timing, blocked, bytes, failures };
    let image;
    if (screenshot) {
      image = await page.screenshot({ animations:"disabled", scale:"css", timeout:12000 });
      writeFileSync(join(opts.out, key + "-" + device + (origin === live ? "-live.png" : "-review.png")), image);
      if (device === "mobile") {
        const menu = page.locator("#menuBtn");
        await menu.click({timeout:3000});
        assert.equal(await menu.getAttribute("aria-expanded"), "true");
      }
      assert.equal(await page.locator("a[data-lang]").count(), 3);
      assert.equal(await page.locator("a[data-lang][aria-current]").getAttribute("data-lang"), language);
      const next = language === "en" ? "zh-Hant" : "en";
      const change = page.locator('a[data-lang="' + next + '"]');
      const expected = new URL(await change.getAttribute("href"), origin);
      assert.equal(expected.origin, origin);
      await change.click({timeout:12000});
      await page.waitForURL(expected.href, {timeout:25000, waitUntil:"domcontentloaded"});
      assert.equal(await page.locator("html").getAttribute("lang"), next);
      metricsOut.languageSwitch = true;
    }
    return { metrics: metricsOut, text:hash(text), links:hash(links), image };
  } finally { await context.close(); }
}

async function visual(a,b) {
  const pixels = bytes => sharp(bytes).removeAlpha().raw().toBuffer({resolveWithObject:true});
  const x = await pixels(a), y = await pixels(b);
  assert.deepEqual(x.info, y.info);
  let changed = 0;
  for (let i=0; i<x.data.length; i+=3) {
    if ([0,1,2].some(k => Math.abs(x.data[i+k]-y.data[i+k]) > 15)) changed++;
  }
  return { changedPct: Math.round(100000 * changed / (x.info.width * x.info.height))/1000,
    width:x.info.width, height:x.info.height };
}

try {
  for (let i=0; i<rounds; i++) {
    for (const [j,key] of keys.entries()) for (const [k,device] of profiles.entries()) {
      const order = !paired ? [live] : (i+j+k+start)%2 ? [review,live] : [live,review];
      const row = { round:i+start+1, key, device, reviewFirst:order[0]===review };
      const pair = {};
      for (const origin of order) {
        const side = origin === live ? "live" : "review";
        try {
          pair[side] = await measure(origin, device, key, i===0);
          row[side] = pair[side].metrics;
        } catch (err) {
          if (err.message === "review release changed") throw err;
          row[side] = { failed:err.name, at:err.stack?.match(/browser\.mjs:(\d+):/)?.[1] };
        }
        await wait(850);
      }
      if (pair.live && pair.review) {
        row.textMatch = pair.live.text === pair.review.text;
        row.mailLinksMatch = pair.live.links === pair.review.links;
        if (i === 0) row.visual = await visual(pair.live.image,pair.review.image);
      }
      samples.push(row);
      console.error(JSON.stringify(row));
      writeFileSync(join(opts.out,"pending.json"),JSON.stringify(samples));
    }
    await verify(paired);
  }
  for (const key of keys) for (const device of profiles) {
    const rows = samples.filter(r => r.key===key && r.device===device);
    const subset = rows.filter(r => r.live?.lcp && (!paired || r.review?.lcp));
    const summary = side => ({
      lcpP75: quantile(subset.map(r => r[side].lcp), .75), ttfbP50: quantile(subset.map(r => r[side].ttfb),.50),
      ttfbP95: quantile(subset.map(r => r[side].ttfb),.95), bytesP50: quantile(subset.map(r => r[side].bytes),.5),
      clsP75: quantile(subset.map(r => r[side].cls),.75),
    });
    outcomes.push({ path:paths[key], device, n:subset.length, failed:rows.length-subset.length,
      live:summary("live"), review:paired ? summary("review") : null,
      differences:subset.filter(r => r.textMatch === false || r.mailLinksMatch === false || r.visual?.changedPct ||
        [r.live,r.review].some(s=>s && (s.overflow || s.failures || s.missingImages))).length });
  }
  const report = { began, end:new Date().toISOString(), region:opts.region, window:opts.window, version, sourceSha,
    pin:paired ? pin : null, network, thirdParty:"blocked", outcomes, samples };
  writeFileSync(join(opts.out,"verified.json"), JSON.stringify(report,null,2));
  console.log(JSON.stringify(outcomes));
} finally { await browser.close(); }
