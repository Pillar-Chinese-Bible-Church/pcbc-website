import { stat } from "node:fs/promises";
import { readYaml } from "../../lib/content.js";
import { weeklySchedule } from "../../lib/gatherings.js";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { documentHeaders } from "../../lib/security-headers.js";

const origin = "https://church.test";
const output = path.resolve("_site");

test.beforeEach(async ({ page }) => {
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const pathname = url.pathname.endsWith("/") ? url.pathname + "index.html" : url.pathname;
    const file = path.join(output, pathname);
    if ((await stat(file).catch(() => null))?.isFile()) {
      return route.fulfill({ path: file, headers: documentHeaders });
    }
    const prefix = ["/en/", "/zh-hant/"].find(locale => pathname.startsWith(locale)) || "/";
    return route.fulfill({ status: 404, path: path.join(output, prefix, "404.html"), headers: documentHeaders });
  });
});

test("the homepage and footer follow the Git weekly schedule in all languages", async ({ page }) => {
  const { week, life } = readYaml("src/_data/homepage.yml");
  for (const [url, locale] of [["/?lang=zh-Hans", "zh-Hans"], ["/zh-hant/", "zh-Hant"], ["/en/", "en"]]) {
    await page.goto(origin + url);
    const days = weeklySchedule(week.gatherings, locale);
    await expect(page.locator(".week-day h3")).toHaveText(days.map(day => day.label));
    for (const day of days) {
      for (const slot of day.slots) {
        const meeting = page.locator(".week-day").filter({ hasText: day.label })
          .locator('.week-slot').filter({ has: page.locator('time[datetime="' + slot.time + '"]') });
        const names = await meeting.locator("h4").allTextContents();
        expect(names).toHaveLength(slot.gatherings.length);
        for (const name of names) {
          const suffix = locale === "en" ? ": " + day.label + ", " : "：" + day.label + " ";
          await expect(page.locator("footer")).toContainText(name + suffix + slot.label);
        }
      }
    }
    if (locale === "en") await expect(page.locator("#church-life .row p")).toHaveText(life.rows.map(row => row.text.en));
  }
});

test("mobile navigation, photo dialog, focus, and language switching", async ({ page }) => {
  await page.goto(origin + "/en/");
  const menu = page.locator("#menuBtn");
  await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");

  const photo = page.locator(".photo-open").first();
  await photo.click();
  await expect(page.locator("#photo-viewer")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(photo).toBeFocused();

  await menu.click();
  await page.locator('#nav [data-lang="zh-Hant"]').click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
  await expect(page).toHaveURL(origin + "/zh-hant/");
});

test("a shared link follows the phone language and remembers a manual switch", async ({ page }) => {
  await page.goto(origin + "/about/?from=qr#main", { waitUntil: "commit" });
  await expect(page).toHaveURL(origin + "/en/about/?from=qr#main");
  await page.locator("#menuBtn").click();
  await page.locator('#nav [data-lang="zh-Hans"]').click();
  await expect(page).toHaveURL(origin + "/about/");
  await page.goto(origin + "/teach/");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hans");
  await page.goto(origin + "/en/teach/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("the Simplified Chinese menu link works without local storage", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } });
  });
  await page.goto(origin + "/en/about/");
  await page.locator("#menuBtn").click();
  await page.locator('#nav [data-lang="zh-Hans"]').click();
  await expect(page).toHaveURL(origin + "/about/?lang=zh-Hans");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hans");
});

test("contact renders an accepted submission using mocked Turnstile and delivery", async ({ page }) => {
  await page.route("https://challenges.cloudflare.com/turnstile/v0/api.js**", route =>
    route.fulfill({
      contentType: "application/javascript",
      body: "window.turnstile = { render: (_, options) => { queueMicrotask(() => options.callback('fixture-token')); return 'fixture-widget'; }, remove: () => {} };",
    }));
  await page.route(origin + "/api/contact", route => {
    if (route.request().method() === "GET") return route.fulfill({ json: { code: "ready", siteKey: "fixture" } });
    expect(route.request().postDataJSON()).toMatchObject({ language: "en", topic: "visit", token: "fixture-token" });
    return route.fulfill({ json: { code: "accepted" } });
  });
  await page.goto(origin + "/en/contact/");
  const form = page.locator("#contact-form");
  const send = form.locator('button[type="submit"]');
  const success = await form.getAttribute("data-success");
  await form.locator('[name="name"]').fill("A Visitor");
  await form.locator('[name="email"]').fill("visitor@example.org");
  await form.locator('[name="topic"]').selectOption("visit");
  await form.locator('[name="message"]').fill("I would like to visit on Sunday.");
  await send.click();
  await expect(form.getByText(success, { exact: true })).toBeVisible();
  await expect(form.locator('[name="message"]')).toHaveValue("");
});

test("weekly bulletin and localized missing-page recovery render without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await page.route(origin + "/en/bulletin/", route => route.fulfill({ path: path.join(output, "en/bulletin/index.html"), headers: documentHeaders }));
    await page.route(origin + "/zh-hant/events/expired/", route => route.fulfill({ status: 404, path: path.join(output, "zh-hant/404.html"), headers: documentHeaders }));
    const bulletin = await page.goto(origin + "/en/bulletin/");
    expect(bulletin.headers()["content-security-policy-report-only"]).toContain("object-src 'none'");
    await expect(page.locator("[data-bulletin-week]")).toBeVisible();
    await expect(page.locator(".bulletin-sermon")).toHaveCount(0);

    const missing = await page.goto(origin + "/zh-hant/events/expired/");
    expect(missing.status()).toBe(404);
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-Hant");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("找不到這個頁面");
    await expect(page.locator('main a[href="/zh-hant/"]')).toBeVisible();
  } finally {
    await context.close();
  }
});

test("short bulletins fill tall screens and the footer follows longer content", async ({ page }) => {
  for (const prefix of ["", "/en", "/zh-hant"]) {
    await page.goto(origin + prefix + "/bulletin/");
    await expect(page.locator(".bulletin-page .sermon-empty")).toBeVisible();
    for (const viewport of [{ width: 2442, height: 1288 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const footer = await page.locator("footer").boundingBox();
      const main = await page.locator(".bulletin-page").boundingBox();
      expect(footer.y).toBeCloseTo(main.y + main.height, 0);
      expect(footer.y + footer.height).toBeCloseTo(Math.max(viewport.height, await page.evaluate(() => document.documentElement.scrollHeight)), 0);
      if (viewport.width > 1000) expect(footer.y + footer.height).toBeCloseTo(viewport.height, 0);
    }
  }
  await page.emulateMedia({ media: "print" });
  await expect(page.locator("footer")).toBeHidden();
});

test("expanding Sunday Resources keeps the other mobile links tappable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/en/sunday-school/");
  await page.locator("#menuBtn").tap();
  await page.locator(".resources summary").tap();
  await expect(page.locator(".resources a").first()).toBeVisible();
  await page.locator('#nav a[href="/en/about/"]').tap();
  await expect(page).toHaveURL(origin + "/en/about/");
  await page.locator("#menuBtn").click();
  await page.locator(".resources summary").click();
  await page.locator('#nav [data-lang="zh-Hant"]').click();
  await expect(page).toHaveURL(origin + "/zh-hant/about/");
});
