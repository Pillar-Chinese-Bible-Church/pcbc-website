import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import nunjucks from "nunjucks";
import { registerFilters } from "../../eleventy.config.js";
import ui from "../../src/_data/ui.js";

const env = new nunjucks.Environment(new nunjucks.FileSystemLoader("src/_includes"), { autoescape: false });
registerFilters({ addFilter: env.addFilter.bind(env), addShortcode() {} });
const origin = "https://church.test";
const first = "/en/events/";
const second = first + "page/2/#events";
const full = first + "?view=full";
const fullSecond = second.replace("#events", "?view=full#events");
const css = ["base", "events"].map(name => readFileSync("src/_includes/styles/" + name + ".css", "utf8")).join("\n");
const end = "2099-02-01T20:00:00Z";
const cards = (...names) => names.map(name => ({
  title: { en: name }, location: { en: "Church" }, summary: { en: "Join us" },
  slug: name.toLowerCase(), start: "2099-01-31T20:00:00Z", end,
}));
function render(upcoming, props = {}) {
  const section = env.render("events.njk", {
    c: "en", L: { prefix: "/en" }, events: { heading: { en: "Upcoming events" } }, u: ui.en,
    eventData: { upcoming, latestEnd: end, revision: "same", ...props },
  });
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><body>${section}<script src="/site.js"></script></body></html>`;
}

test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => route.abort());
  await page.route(origin + "/site.js", route => route.fulfill({ path: "src/assets/site.js" }));
});

test("More works by keyboard, retries a failed batch and never mixes revisions", async ({ page }) => {
  let attempts = 0;
  await page.route(origin + "/en/", route => route.fulfill({
    contentType: "text/html", body: render(cards("One", "Two", "Three"), { morePath: second }),
  }));
  await page.route(origin + first + "**", route => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 503 });
    if (attempts === 2) return route.fulfill({
      contentType: "text/html", body: render(cards("Four", "Five", "Six"), { listing: true, morePath: first + "page/3/#events" }),
    });
    const home = new URL(route.request().url()).pathname === first;
    return route.fulfill({
      contentType: "text/html", body: render(cards(home ? "New" : "Old"), { revision: "changed", listing: true }),
    });
  });
  await page.goto(origin + "/en/");
  const more = page.locator("[data-event-more]");
  const titles = page.locator(".event-card[data-event-end] h3");
  await expect(more).toHaveAttribute("href", fullSecond);
  expect(attempts).toBe(0);
  await more.press("Enter");
  await expect(more).toHaveText("Retry");
  await expect(titles).toHaveCount(3);
  await more.press("Enter");
  await expect(titles).toHaveCount(6);
  await expect(more).toBeFocused();
  await more.press("Enter");
  await expect(titles).toHaveText(["New"]);
  await expect(more).toBeHidden();
  await expect(page.locator("[data-event-status]")).toContainText("schedule changed");
  expect(attempts).toBe(4);
});

test("homepage waits for the viewport, then replaces only the pending cards", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const batch = cards("One", "Two", "Three");
  const pending = render([], { pending: true, pendingPath: first, placeholders: batch })
    .replace("<body>", '<body><div style="height:120vh"></div>');
  let attempts = 0;
  const loaded = Promise.withResolvers();
  const more = Promise.withResolvers();
  await page.route(origin + "/en/", route => route.fulfill({ contentType: "text/html", body: pending }));
  await page.route(origin + full, async route => {
    attempts++;
    await loaded.promise;
    await route.fulfill({ contentType: "text/html", body: render(batch, { listing: true, morePath: second, nextCount: 1 }) });
  });
  await page.route(origin + fullSecond.split("#")[0], async route => {
    attempts++;
    await more.promise;
    await route.fulfill({ contentType: "text/html", body: render(cards("Four"), { listing: true }) });
  });
  await page.goto(origin + "/en/");
  const placeholders = page.locator(".event-skeleton");
  const track = page.locator("#event-track");
  const titles = page.locator(".event-card[data-event-end] h3");
  await expect(placeholders).toHaveCount(3);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  await expect(track).not.toHaveAttribute("aria-busy");
  expect(attempts).toBe(0);
  await page.locator("#events").scrollIntoViewIfNeeded();
  await expect(track).toHaveAttribute("aria-busy", "true");
  await expect(placeholders.first()).toHaveCSS("animation-name", "none");
  await expect(page.locator("[data-event-status]")).toHaveText(ui.en.loading.events);
  loaded.resolve();
  await expect(titles).toHaveText(["One", "Two", "Three"]);
  await expect(placeholders).toHaveCount(0);
  await page.locator("[data-event-more]").click();
  await expect(placeholders).toHaveCount(1);
  await expect(titles).toHaveText(["One", "Two", "Three"]);
  more.resolve();
  await expect(titles).toHaveText(["One", "Two", "Three", "Four"]);
  await expect(placeholders).toHaveCount(0);
  expect(attempts).toBe(2);
});

test("Back resumes an interrupted event batch without prompting for retry", async ({ page }) => {
  const body = render([], { pending: true, pendingPath: first, placeholders: cards("One") });
  await page.route(origin + "/en/", route => route.fulfill({ contentType: "text/html", body }));
  const firstRequest = Promise.withResolvers();
  const release = Promise.withResolvers();
  let attempts = 0;
  await page.route(origin + full, async route => {
    if (++attempts === 1) {
      firstRequest.resolve();
      await release.promise;
      return route.abort();
    }
    await route.fulfill({ contentType: "text/html", body: render(cards("One"), { listing: true }) });
  });
  try {
    await page.goto(origin + "/en/#events");
    await firstRequest.promise;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await expect(page.locator(".event-card[data-event-end] h3")).toHaveText("One");
    await expect(page.locator("#event-track")).not.toHaveAttribute("aria-busy");
    expect(attempts).toBe(2);
  } finally { release.resolve(); }
});

test("an events hash loads immediately on arrival and on same-page navigation", async ({ page }) => {
  // Hold automatic observations so only the explicit navigation can trigger a load.
  await page.addInitScript(() => {
    window.IntersectionObserver = class { observe() {} disconnect() {} };
  });
  const body = render([], { pending: true, pendingPath: first, placeholders: cards("One") })
    .replace("<body>", '<body><a href="#events">Jump</a><div style="height:300vh"></div>');
  let attempts = 0;
  await page.route(origin + "/en/", route => route.fulfill({ contentType: "text/html", body }));
  await page.route(origin + full, route => {
    attempts++;
    return route.fulfill({ contentType: "text/html", body: render(cards("One"), { listing: true }) });
  });
  const title = page.locator(".event-card[data-event-end] h3");
  await page.goto(origin + "/en/#events");
  await expect(title).toHaveText("One");
  await page.goto("about:blank");
  await page.goto(origin + "/en/");
  await page.getByText("Jump").click();
  await expect(title).toHaveText("One");
  expect(attempts).toBe(2);
});

test("direct event pages request their own batch and retry without dropping to page one", async ({ page }) => {
  const path = first + "page/2/";
  const body = render([], { pending: true, listing: true, pendingPath: path, placeholders: cards("Four") });
  await page.route(origin + path, route => route.fulfill({ contentType: "text/html", body }));
  let attempts = 0;
  await page.route(origin + path + "?view=full", route => {
    if (++attempts === 1) return route.fulfill({ status: 503 });
    return route.fulfill({ contentType: "text/html", body: render(cards("Four"), { listing: true }) });
  });
  await page.goto(origin + path);
  await expect(page.locator("[data-event-more]")).toHaveText("Retry");
  await expect(page.locator(".event-skeleton")).toHaveCount(0);
  await page.locator("[data-event-more]").click();
  await expect(page.locator(".event-card[data-event-end] h3")).toHaveText("Four");
  expect(attempts).toBe(2);
});

test("a slow homepage has one bounded fallback and hides an empty event list", async ({ page }) => {
  let attempts = 0;
  await page.route(origin + "/en/", route => route.fulfill({
    contentType: "text/html", body: render([], { pending: true }),
  }));
  await page.route(origin + full, route => {
    attempts++;
    return route.fulfill({ contentType: "text/html", body: render([], { listing: true }) });
  });
  await page.goto(origin + "/en/");
  await expect(page.locator("[data-upcoming-events]")).toBeHidden();
  expect(attempts).toBe(1);
});

test("an open carousel refills from the first page as events expire", async ({ page }) => {
  await page.clock.install({ time: new Date("2099-02-01T19:59:30Z") });
  await page.route(origin + "/en/", route => route.fulfill({
    contentType: "text/html", body: render(cards("One", "Two", "Three"), { morePath: second }),
  }));
  const later = [{ ...cards("Four")[0], end: "2099-02-03T20:00:00Z" }];
  await page.route(origin + full, route => route.fulfill({
    contentType: "text/html", body: render(later, { listing: true, revision: "later", latestEnd: later[0].end }),
  }));
  await page.goto(origin + "/en/");
  await expect(page.locator(".event-card")).toHaveCount(3);
  await page.clock.fastForward(61000);
  await expect(page.locator(".event-card h3")).toHaveText(["Four"]);
});

test.describe("event navigation without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("pending and subsequent batches are real links", async ({ page }) => {
    await page.route(origin + "/en/", route => route.fulfill({
      contentType: "text/html", body: render([], { pending: true, placeholders: cards("One", "Two", "Three") }),
    }));
    await page.route(origin + full, route => route.fulfill({
      contentType: "text/html", body: render(cards("One", "Two", "Three"), { listing: true, morePath: second }),
    }));
    await page.route(origin + fullSecond.split("#")[0], route => route.fulfill({
      contentType: "text/html", body: render(cards("Four"), { listing: true }),
    }));
    await page.goto(origin + "/en/");
    await expect(page.locator("#event-track")).toBeHidden();
    await page.getByRole("link", { name: "View events" }).click();
    await expect(page.locator(".event-card")).toHaveCount(3);
    await page.getByRole("link", { name: "More events" }).click();
    await expect(page).toHaveURL(origin + fullSecond);
    await expect(page.locator(".event-card h3")).toHaveText(["Four"]);
  });
});
