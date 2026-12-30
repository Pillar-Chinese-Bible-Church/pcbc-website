import { test, expect } from "@playwright/test";
import { start } from "../publisher-v2/fixture.mjs";
import { index } from "../publisher-v2/index-fixture.mjs";

const origin = "https://church.test";
let site;
test.beforeAll(async () => {
  site = await start();
  index(site);
});
test.afterAll(() => site?.close());
test.beforeEach(async ({ page }) => {
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const response = await site.read(url.pathname + url.search);
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()) });
  });
});

for (const path of ["/en/sermons/", "/en/sunday-school/"]) {
  test(path + " shows the destination and matching rows before the records arrive", async ({ page }) => {
    const wait = Promise.withResolvers();
    const requests = [];
    page.on("request", request => requests.push(request.url()));
    await page.route(origin + path + "?view=full", async route => {
      await wait.promise;
      await route.fallback();
    });
    const pending = page.locator("[data-archive-pending]");
    const heading = page.locator(".page-heading h1");
    const rows = page.locator("main article.sermon-row");
    try {
      await page.goto(origin + path);
      await expect(pending).toBeVisible();
      await expect(heading).toBeVisible();
      await expect(rows).toHaveCount(6);
      await expect(rows.first().locator(".archive-placeholder")).toBeVisible();
      await expect(page.locator("[data-page-progress]")).toHaveCount(0);
      await page.locator("#menuBtn").click();
      await expect(page.locator("#nav")).toBeVisible();
      await page.locator("#menuBtn").click();
      await heading.evaluate(node => { window.initialHeading = node; });
    } finally {
      wait.resolve();
    }
    await expect(pending).toHaveCount(0);
    expect(await heading.evaluate(node => node === window.initialHeading)).toBe(true);
    await expect(rows).toHaveCount(6);
    await expect(rows.first().locator("h3 a")).toBeVisible();
    await expect(page.locator("[data-sermon-search]")).toBeVisible();
    expect(requests.filter(url => url.endsWith("?view=full"))).toHaveLength(1);
    expect(requests.filter(url => url.endsWith("/search.json"))).toHaveLength(0);
    await page.locator('input[name="query"]').fill("test");
    await expect.poll(() => requests.filter(url => url.endsWith("/search.json")).length).toBe(1);
  });
}

test("start the single archive request while the font stylesheet is still pending", async ({ page }) => {
  const fonts = Promise.withResolvers();
  const requests = [];
  await page.route("https://fonts.googleapis.com/**", async route => {
    await fonts.promise;
    await route.fulfill({ contentType: "text/css", body: "" });
  });
  page.on("request", req => {
    if (req.url().endsWith("?view=full")) requests.push(req.url());
  });
  try {
    await page.goto(origin + "/en/sunday-school/", { waitUntil: "commit" });
    await expect.poll(() => requests.length).toBe(1);
  } finally { fonts.resolve(); }
  await expect(page.locator("[data-sermon-search]")).toBeVisible();
  expect(requests).toEqual([origin + "/en/sunday-school/?view=full"]);
  const thumbnail = page.locator('main img[src^="https://i.ytimg.com/"]').first();
  await expect(thumbnail).toHaveAttribute("fetchpriority", "high");
});

test("an older deferred script tag can still populate a cached archive", async ({ page }) => {
  const path = "/en/sermons/";
  const html = await (await site.read(path)).text();
  const old = html.replace(/ data-archive-loader(?:="")? async(?:="")?/, " defer");
  expect(old).not.toBe(html);
  await page.route(origin + path, route => route.fulfill({ contentType: "text/html", body: old }));
  await page.goto(origin + path);
  await expect(page.locator("[data-sermon-search]")).toBeVisible();
  await expect(page.locator("[data-archive-pending]")).toHaveCount(0);
});

test("archive failure keeps navigation available and retries just the archive", async ({ page }) => {
  await page.route(origin + "/en/sunday-school/?view=full", route => route.fulfill({ status: 503 }), { times: 1 });
  await page.goto(origin + "/en/sunday-school/");
  await expect(page.locator("[data-archive-error]")).toBeVisible();
  await expect(page.locator(".page-heading h1")).toBeVisible();
  await page.locator("[data-archive-retry]").click();
  await expect(page.locator("[data-archive-pending]")).toHaveCount(0);
  await expect(page.locator("[data-sermon-search]")).toBeVisible();
});

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });
  test("the numbered archive opens with real record links", async ({ page }) => {
    const requests = [];
    page.on("request", req => {
      if (req.url().endsWith("?view=full")) requests.push(req.resourceType());
    });
    await page.goto(origin + "/en/sunday-school/page/2/");
    await expect(page.locator("article.sermon-row h3 a").first()).toBeVisible();
    expect(requests).toEqual(["document"]);
    await expect(page.locator("[data-archive-pending]")).toHaveCount(0);
  });
});
