import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { locales } from "../../lib/locales.js";
import { documentHeaders } from "../../lib/security-headers.js";
import lessonUi from "../../src/_data/lessonUi.js";
import fixture from "../fixtures/sunday-school.js";

const origin = "https://church.test";
let root;

// Exercise normal rendering, including actual thumbnail URLs, without touching the real collection or _site.
test.beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "pcbc-school-browser-"));
  for (const name of ["src", "lib", "schemas", "scripts", "content", "package.json", ".pages.yml", "eleventy.config.js"]) {
    fs.cpSync(name, path.join(root, name), { recursive: true });
  }
  fs.symlinkSync(fs.realpathSync("node_modules"), path.join(root, "node_modules"));
  fs.writeFileSync(path.join(root, "content/sunday-school.yml"), JSON.stringify(fixture));
  execFileSync(process.execPath, ["scripts/build.mjs"], {
    cwd: root, env: { ...process.env, CF_PAGES_BRANCH: "live", SUNDAY_SCHOOL_PREVIEW: "1" },
  });
  const website = path.join(root, "_site");
  const sitemap = fs.readFileSync(path.join(website, "sitemap.xml"), "utf8");
  for (const { prefix } of locales) {
    const base = path.join(website, prefix, "sunday-school");
    expect(fs.existsSync(path.join(base, "draft-only"))).toBe(false);
    expect(fs.readFileSync(path.join(base, "search.json"), "utf8")).not.toContain("draft-only");
    expect(sitemap).toContain(prefix + "/sunday-school/refuge/");
  }
  expect(sitemap).not.toContain("draft-only");
});
test.afterAll(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (["https://docs.google.com", "https://www.youtube-nocookie.com"].includes(url.origin)) {
      return route.fulfill({ contentType: "text/html", body: "<p>Test player</p>" });
    }
    if (url.origin !== origin) return route.abort();
    const file = path.join(root, "_site", url.pathname, url.pathname.endsWith("/") ? "index.html" : "");
    return route.fulfill({ path: file, headers: {
      ...documentHeaders, "Content-Security-Policy": documentHeaders["Content-Security-Policy-Report-Only"],
    } });
  });
});

for (const { code, prefix } of locales) {
  for (const width of [390, 1280]) {
    test(`${code} at ${width}px — resources, archive, media and neighboring lessons`, async ({ page }) => {
      const s = lessonUi[code];
      const base = prefix + "/sunday-school/";
      await page.setViewportSize({ width, height: 844 });
      await page.addInitScript(lang => localStorage.setItem("pcbc-lang", lang), code);
      await page.goto(origin + prefix + "/sermons/");
      if (width === 390) await page.locator("#menuBtn").click();
      const summary = page.locator(".resources summary");
      await expect(summary).toHaveText(s.resources);
      await summary.focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      const worship = page.locator(".resources a").first();
      await expect(worship).toBeFocused();
      await expect(worship).toHaveAttribute("href", prefix + "/sermons/");
      await expect(worship).toHaveAttribute("aria-current", "page");
      await page.keyboard.press("Escape");
      await expect(summary).toBeFocused();
      await expect(worship).toBeHidden();
      await summary.click();
      await page.locator(".resources a").last().click();
      await expect(page).toHaveURL(origin + base);
      await expect(page.locator("h1")).toHaveText(s.title);
      await expect(page.locator(".lesson-feature .lesson-card")).toBeVisible();
      await expect(page.locator(".lesson-feature img")).toHaveCount(0);
      await expect(page.locator(".lesson-feature .lesson-status")).toHaveText(s.pending);
      await expect(page.locator("#lesson-still-waters .lesson-status")).toHaveText(s.unavailable);
      await expect(page.locator(".sermon-row")).toHaveCount(6);
      const query = page.getByRole("searchbox");
      await query.fill(code === "en" ? "PSALMS" : code === "zh-Hant" ? "詩篇" : "诗篇");
      const results = page.locator("[data-result-title]");
      await expect(results).toHaveCount(3);
      await page.locator("select[name=speaker]").selectOption({ label: code === "en" ? "Grace Chen" : code === "zh-Hant" ? "陳靜怡" : "陈静怡" });
      await expect(results).toHaveCount(1);
      await expect(results.first()).toHaveAttribute("href", base + "lift-my-eyes/");
      await expect(page.locator("[data-result-art] img")).toHaveCount(1);
      await page.locator("button[type=reset]").click();
      await query.fill(code === "en" ? "Grace patience" : code === "zh-Hant" ? "陳 耐" : "陈 耐");
      await expect(results).toHaveCount(1);
      await expect(results.first()).toHaveAttribute("href", base + "patience/");
      await expect(page.locator("[data-result-slides]")).toBeHidden();
      await query.fill("no results here");
      await expect(page.locator("[data-search-status]")).toHaveText(s.search.empty);
      await page.locator("button[type=reset]").click();
      await page.locator(".sermon-pagination [rel=next]").click();
      await expect(page).toHaveURL(origin + base + "page/2/#past-lessons");
      await page.locator("#lesson-refuge h3 a").click();
      await expect(page.locator(".sermon-back")).toHaveAttribute("href", base + "page/2/#lesson-refuge");
      await expect(page.locator("link[hreflang]")).toHaveCount(3);
      await expect(page.locator('link[rel=canonical]')).toHaveAttribute("href", new RegExp(base + "refuge/$"));
      await expect(page.locator(".sample-label")).toHaveCount(0);
      await expect(page.locator("#recording iframe")).toHaveCount(0);
      await expect(page.locator("#recording img")).toHaveAttribute("src", "https://i.ytimg.com/vi/preview0001/hqdefault.jpg");
      await expect(page.frameLocator("#slides iframe").locator("p")).toHaveText("Test player");
      await expect(page.locator("#slides a")).toHaveAttribute("href", fixture.items[0].slides_url.split("?")[0]);
      const video = await page.locator("#recording").boundingBox();
      const slides = await page.locator("#slides").boundingBox();
      if (width === 390) expect(slides.y).toBeGreaterThan(video.y + video.height);
      else expect(slides.x).toBeGreaterThan(video.x + video.width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      await page.locator("[data-video-load]").click();
      await expect(page.locator("#recording iframe")).toHaveAttribute("src", "https://www.youtube-nocookie.com/embed/preview0001?autoplay=1");
      await expect(page.frameLocator("#recording iframe").locator("p")).toHaveText("Test player");
      await page.goto(origin + base + "hospitality/");
      await page.locator(".sermon-neighbors [rel=next]").click();
      await expect(page).toHaveURL(origin + base + "prayer/");
      await expect(page.locator("#slides")).toHaveCount(0);
      if (width === 1280) expect((await page.locator("#recording").boundingBox()).width).toBeGreaterThan(video.width);
      await page.goto(origin + base + "good-shepherd/");
      await expect(page.locator("#recording")).toHaveCount(0);
      await expect(page.locator("#slides .lesson-status")).toHaveText(s.pending);
      if (width === 1280) expect((await page.locator("#slides").boundingBox()).width).toBeGreaterThan(slides.width);
    });
  }
}

test.describe("static Sunday resources", () => {
  test.use({ javaScriptEnabled: false });
  test("disclosure, pagination and direct media links work without scripts", async ({ page }) => {
    await page.goto(origin + "/en/");
    await page.locator(".resources summary").click();
    await page.locator('.resources a[href="/en/sunday-school/"]').click();
    await expect(page.locator(".sermon-search")).toBeHidden();
    await page.locator(".sermon-pagination [rel=next]").click();
    await page.locator("#lesson-refuge h3 a").click();
    await expect(page.locator("#recording a")).toBeVisible();
    await expect(page.locator("#slides a")).toBeVisible();
    await expect(page.locator("h1")).toHaveText("Our Refuge & Strength");
  });
});

test("Sunday Worship still searches sermon scripture and links to dated bulletins", async ({ page }) => {
  const archive = "/en/sermons/";
  const entries = JSON.parse(fs.readFileSync(path.join(root, "_site", archive, "search.json"), "utf8"));
  const sermon = entries.find(entry => entry.scripture && entry.bulletin);
  test.skip(!sermon, "No past sermon with scripture and bulletin");
  await page.goto(origin + archive);
  await page.getByRole("searchbox").fill(sermon.scripture);
  const link = page.locator(`[data-result-bulletin][href="${archive}${sermon.date}/bulletin/"]`);
  await link.click();
  await expect(page.locator(".bulletin-page")).toBeVisible();
});
