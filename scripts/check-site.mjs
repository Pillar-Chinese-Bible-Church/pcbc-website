import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { locales } from "../lib/locales.js";
import { readEvents } from "../lib/content.js";
import { readSermons, sermonData } from "../lib/sermons.js";
import { lessonData, readLessons } from "../lib/sunday-school.js";
import { documentHeaders } from "../lib/security-headers.js";

export function checkSite(directory = "_site", production = false) {
  const root = path.resolve(directory);
  const now = Number(process.env.PCBC_RENDER_TIME || Date.now());
  assert.ok(fs.readFileSync(path.join(root, "img/church-logo-white.png"))
    .equals(fs.readFileSync("src/images/church-logo-white.png")), "Email logo must be served unchanged");
  const output = fs.readdirSync(root, { recursive: true });
  const files = output.filter(name => name.endsWith(".html"));
  const pages = new Map(files.map(file => [path.join(root, file), parseHTML(fs.readFileSync(path.join(root, file), "utf8")).document]));
  for (const locale of locales) {
    const file = path.join(root, locale.prefix, "404.html");
    const document = pages.get(file);
    assert.equal(document?.documentElement.lang, locale.code, `${file}: localized 404 is missing`);
    assert.equal(document.querySelector('meta[name="robots"]')?.content, "noindex, nofollow", `${file}: 404 should be excluded from indexing`);
  }
  const redirects = fs.readFileSync(path.join(root, "_redirects"), "utf8").trim().split(/\r?\n/);
  for (const route of ["/captions", "/captions/"]) {
    const rule = redirects.map(line => line.trim().split(/\s+/)).find(([from]) => from === route);
    assert.deepEqual(rule, [route, "https://pcbc-translation-562809889891.us-west1.run.app/", "302"],
      `${route} must open the guest caption page`);
  }
  const headers = fs.readFileSync(path.join(root, "_headers"), "utf8");
  assert.ok(headers.includes("/images/bulletins/*\n  Cache-Control: no-store\n  CDN-Cache-Control: no-store\n  Cloudflare-CDN-Cache-Control: no-store\n"));
  const covers = new Set(["images/bulletins/default.jpg"]);
  for (const { date, sample, published, bulletin } of sermonData(readSermons()).datedItems) {
    if (sample || !published || !bulletin) continue;
    const alias = `images/bulletins/${date}/cover.jpg`;
    const source = bulletin.email_cover ? `src/images/bulletin-${bulletin.email_cover.sha256}.jpg` : path.join(root, "images/bulletins/default.jpg");
    assert.ok(fs.readFileSync(path.join(root, alias)).equals(fs.readFileSync(source)), alias);
    covers.add(alias);
  }
  assert.deepEqual(new Set(output.filter(name => name.startsWith("images/bulletins/") && name.endsWith(".jpg"))), covers);
  for (const [name, value] of Object.entries(documentHeaders)) {
    assert.ok(headers.includes(`  ${name}: ${value}\n`), `Missing generated header ${name}`);
  }
  for (const { prefix } of locales) {
    for (const suffix of ["", "/", "/index.html"]) {
      const route = `${prefix}/sermons/:date/bulletin${suffix}`;
      const noStore = ["Cache-Control", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"]
        .map(name => `  ${name}: no-store\n`).join("");
      assert.ok(headers.includes(`\n${route}\n${noStore}`), `${route}: dated bulletins must not be cached after deletion`);
    }
  }
  assert.ok(headers.includes("/events/:slug/calendar.ics\n  Content-Type: text/calendar; charset=utf-8\n"), "Calendar download must use text/calendar");
  // All translations share the email's canonical download. Reject stale or orphaned files.
  const calendarPaths = new Set();
  for (const [file, document] of pages) {
    const relative = path.relative(root, file).replaceAll(path.sep, "/");
    const weekRoot = relative.match(/^assets\/sermon-weeks\/\d{4}-\d{2}-\d{2}\//)?.[0];
    const event = document.querySelector("main.event-page");
    if (event) {
      const slug = path.basename(path.dirname(file));
      const target = `/events/${slug}/calendar.ics`;
      const link = event.querySelector(".event-info a[download]");
      assert.equal(link?.getAttribute("href"), target, `${relative}: missing calendar link`);
      assert.equal(link.getAttribute("data-event-end"), event.querySelector("[data-ended-notice]").getAttribute("data-ended-notice"));
      calendarPaths.add(target.slice(1));
    }
    assert.equal(!!document.querySelector("[data-sermon-preview-controls]"), !production, `${relative}: preview state controls must appear on feature pages only`);
    assert.equal(!!document.querySelector('script[src^="/assets/sermon-preview.js"]'), !production, `${relative}: preview state script must never run in production`);
    const pageUrl = new URL(relative.replace(/index\.html$/, ""), "https://local.invalid/");
    assert.equal(document.querySelectorAll("main#main").length, 1, `${relative}: needs one main landmark`);
    assert.equal(document.querySelectorAll("h1").length, 1, `${relative}: needs one primary heading`);
    assert.ok(document.querySelector("h1")?.textContent.trim(), `${relative}: primary heading is empty`);
    const sermonNavigation = document.querySelector('#nav a[href$="/sermons/"]');
    assert.ok(sermonNavigation, `${relative}: sermon navigation must remain visible even without content`);
    assert.equal(document.querySelector('#nav a[data-nav-section="sunday"]'), null, `${relative}: sermon navigation replaces the Sunday anchor tab`);
    if (relative.endsWith("sermons/index.html") || /sermons\/page\/\d+\/index.html$/.test(relative) || relative.endsWith("bulletin/index.html")) assert.equal(sermonNavigation.getAttribute("aria-current"), "page", `${relative}: sermon navigation should be active`);
    const resources = document.querySelectorAll("#nav .resources a");
    assert.equal(resources[0], sermonNavigation, `${relative}: worship must be first`);
    assert.ok(resources[1]?.getAttribute("href").endsWith("/sunday-school/"), `${relative}: school navigation missing`);
    const archivePagination = document.querySelector(".sermon-pagination");
    if (archivePagination) {
      assert.ok(document.getElementById(relative.includes("sunday-school/") ? "past-lessons" : "past-sermons"), `${relative}: pagination needs a history anchor`);
      assert.equal(archivePagination.querySelectorAll('[aria-current="page"]').length, 1, `${relative}: pagination must mark exactly one current page`);
      assert.ok(document.querySelectorAll(".sermon-row").length <= 6, `${relative}: too many archive entries on one page`);
    }
    for (const link of document.querySelectorAll('a[href^="mailto:"]')) {
      assert.match(link.getAttribute("href"), /^mailto:[^\s@?]+@[^\s@?]+\.[^\s@?]+(?:\?|$)/, `${relative}: invalid email link`);
    }
    const languageScript = [...document.querySelectorAll("script[src]")].find(element =>
      new URL(element.getAttribute("src"), pageUrl).pathname === "/assets/lang.js");
    for (const element of document.querySelectorAll('script[src^="/assets/"], link[rel="stylesheet"][href^="/assets/"]')) {
      const target = new URL(element.getAttribute("src") || element.getAttribute("href"), pageUrl);
      assert.match(target.searchParams.get("v") || "", /^[a-f0-9]{16}$/, `${relative}: unversioned asset ${target.pathname}`);
    }
    const languageEntry = !relative.includes("_preview/") && !relative.endsWith("404.html") &&
      (document.documentElement.lang === "zh-Hans" || /sermons\/\d{4}-\d{2}-\d{2}\/bulletin\/index\.html$/.test(relative));
    assert.equal(!!languageScript, languageEntry, `${relative}: unexpected language script configuration`);
    const ids = [...document.querySelectorAll("[id]")].map(element => element.id);
    assert.equal(new Set(ids).size, ids.length, `${relative}: duplicate IDs`);
    assert.ok(document.querySelector('meta[name="description"]')?.content.trim(), `${relative}: missing description`);
    for (const element of document.querySelectorAll('link[rel="canonical"], link[hreflang]')) {
      assert.match(element.getAttribute("href"), /^https:\/\//, `${relative}: metadata URL must be absolute`);
    }
    for (const card of document.querySelectorAll(".event-card")) {
      assert.ok(card.querySelector(".event-card-header .event-date-badge span")?.textContent.trim(), `${relative}: event month badge missing`);
      assert.ok(card.querySelector(".event-card-header .event-date-badge strong")?.textContent.trim(), `${relative}: event day badge missing`);
    }
    for (const element of document.querySelectorAll("a[href], link[href], script[src], img[src], source[srcset], img[srcset]")) {
      const references = element.getAttribute("srcset") ? element.getAttribute("srcset").split(",").map(item => item.trim().split(/\s+/)[0]) : [element.getAttribute("href") || element.getAttribute("src")];
      for (const reference of references) {
        const target = new URL(reference, pageUrl);
        if (target.origin !== pageUrl.origin) continue;
        // A later week can introduce a new page. Resolve its public archive
        // links against that same week's output, as the Pages Function does.
        const archive = /^\/(?:en\/|zh-hant\/)?sermons\/(?:page\/\d+\/)?$/.test(target.pathname);
        let destination = path.resolve(root, weekRoot && archive ? weekRoot : "", `.${decodeURIComponent(target.pathname)}`);
        assert.ok((destination === root || destination.startsWith(`${root}${path.sep}`)), `${relative}: link escapes output`);
        if (fs.existsSync(destination) && fs.statSync(destination).isDirectory()) destination = path.join(destination, "index.html");
        assert.ok(fs.existsSync(destination), `${relative}: broken link ${reference}`);
        if (target.hash && pages.has(destination)) assert.ok(pages.get(destination).getElementById(decodeURIComponent(target.hash.slice(1))), `${relative}: missing anchor ${reference}`);
      }
    }
  }
  assert.deepEqual(new Set(output.filter(name => name.endsWith(".ics")).map(name => name.replaceAll(path.sep, "/"))), calendarPaths);
  for (const file of calendarPaths) {
    const calendar = fs.readFileSync(path.join(root, file), "utf8");
    assert.ok(calendar.startsWith("BEGIN:VCALENDAR\r\n") && calendar.endsWith("END:VCALENDAR\r\n"), `Invalid calendar: ${file}`);
  }
  if (production) {
    const lessons = lessonData(readLessons());
    for (const { prefix } of locales) {
      const folder = path.join(root, prefix, "sunday-school");
      const actual = [...pages.keys()].filter(file => file.startsWith(folder + path.sep));
      const expected = lessons.pages.map(page => path.join(root, prefix, page.path, "index.html"));
      assert.deepEqual(actual.sort(), expected.sort(), "Unexpected or missing lesson pages");
      const index = JSON.parse(fs.readFileSync(path.join(folder, "search.json"), "utf8"));
      assert.deepEqual(index.map(item => item.id), lessons.past.map(item => item.id), "Unexpected lesson search results");
    }
    assert.ok(!files.some(file => file.replaceAll(path.sep, "/").includes("_preview/sermons/")), "Sermon preview routes leaked into production");
    const retained = new Set(sermonData(readSermons()).datedItems.map(entry => entry.date));
    for (const entry of readSermons().items.filter(entry => !retained.has(entry.date))) {
      for (const locale of locales) assert.ok(!fs.existsSync(path.join(root, locale.prefix, "sermons", entry.date)), `Excluded sermon leaked into production: ${entry.date}`);
    }
    for (const event of readEvents().filter(event => event.sample || !event.published || Date.parse(event.end) <= now)) {
      for (const locale of locales) assert.ok(!fs.existsSync(path.join(root, locale.prefix, "events", event.slug, "index.html")), `Excluded event leaked into production: ${event.slug}`);
    }
    for (const document of pages.values()) assert.equal(document.querySelectorAll(".sample-label").length, 0, "Sample copy leaked into production");
  }
  const sitemap = fs.readFileSync(path.join(root, "sitemap.xml"), "utf8");
  assert.ok(sitemap.includes("<urlset"), "Sitemap missing");
  for (const match of sitemap.matchAll(/<loc>(.*?)<\/loc>/g)) {
    const destination = path.join(root, new URL(match[1]).pathname, "index.html");
    assert.ok(fs.existsSync(destination), `Sitemap points at a missing page: ${match[1]}`);
  }
  console.log(`Checked ${pages.size} pages: links, images, anchors, metadata${production ? ", production exclusions" : ""}.`);
}
