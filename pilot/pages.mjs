// Compile trusted Git templates with separate contexts for each snapshot and time window.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { posterMetadata } from "./media.mjs";
import { load } from "js-yaml";
import nunjucks from "nunjucks";
import { imageTransform } from "./image-transform.mjs";
import { registerPages, registerFilters, imageOptions } from "../eleventy.config.js";
import { eventData, eventRoutes } from "../lib/events.js";
import { lessonData, lessonRoutes, assertLessons } from "../lib/sunday-school.js";
import { assertEvent } from "../lib/content.js";
import { assertSermon, sermonData, sermonRoutes, assertUpcomingSermonLimit, sermonArchiveWeeks } from "../lib/sermons.js";
import { locales as langs } from "../lib/locales.js";
import { digest, settings } from "../google/release.mjs";
import { validateShape } from "../google/workspace.mjs";
import assets from "../src/_data/assets.js";
import contact from "../src/_data/contact.js";
import { deliveryPolicy, directEndpoint } from "../lib/security-headers.js";
import lessonUi from "../src/_data/lessonUi.js";
import sermonUi from "../src/_data/sermonUi.js";
import ui from "../src/_data/ui.js";

const read = path => readFileSync("src/" + path, "utf8");
const eventBatch = 3;
const eventPath = start => start ? "/events/page/" + (1 + start / eventBatch) + "/" : "/events/";

async function eventList(records, events, prefix, start, sourceSha, listing, full) {
  const end = start + eventBatch;
  const slice = events.upcoming.slice(start, end);
  const revision = digest(JSON.stringify([sourceSha, events.upcoming.map(e => e.slug)]));
  const info = { ...events, listing, revision, upcoming: [],
    morePath: end < events.upcoming.length ? prefix + eventPath(end) + "#events" : undefined };
  if (info.morePath) info.nextCount = Math.min(eventBatch, events.upcoming.length - end);
  if (!full && slice.length) return { ...info, pending: true, placeholders: slice,
    pendingPath: prefix + eventPath(start) };
  const upcoming = await Promise.all(slice.map(async ref => assertEvent(await records.row("events", ref))));
  return { ...info, upcoming };
}

// Resolve only the selected page. Never mutate shared template inputs while
// requests for different languages and archive pages are running concurrently.
async function resolveRow(records, item, path, data, content, v1, now, full) {
  // Use only approved routing projections to size the destination page.
  // The browser requests the populated component independently of the shell.
  if (!full && (item.sermonArchivePage || (item.lessonPage && !item.lessonPage.lesson))) {
    const archive = item.sermonArchivePage || item.lessonPage;
    if (archive.current || archive.latest || archive.items.length) return { ...item, archivePending: true };
  }
  const sermon = async ref => ref && assertSermon(await records.row("sermons", ref));
  async function lesson(ref) {
    if (!ref) return ref;
    const row = await records.row("lessons", ref);
    assertLessons({version: 1, items: [row]});
    const entry = lessonRoutes({ items: [row] }).pages[0].latest;
    return { ...entry, back: ref.back };
  }
  if (item.sermonPage) {
    const row = item.sermonPage;
    return { sermonPage: { ...row, sermon: await sermon(row.sermon) } };
  }
  if (item.sermonArchivePage) {
    const row = item.sermonArchivePage;
    const [current, items] = await Promise.all([sermon(row.current), Promise.all(row.items.map(sermon))]);
    return { sermonArchivePage: { ...row, current, items } };
  }
  if (item.lessonPage) {
    const row = item.lessonPage;
    if (row.lesson) return { lessonPage: { ...row, lesson: await lesson(row.lesson) } };
    const [latest, items] = await Promise.all([lesson(row.latest), Promise.all(row.items.map(lesson))]);
    return { lessonPage: { ...row, latest, items } };
  }
  if (item.calendarEvent) return { calendarEvent: assertEvent(await records.row("events", item.calendarEvent)) };
  if (item.eventPage) return { eventPage: { ...item.eventPage,
    event: assertEvent(await records.row("events", item.eventPage.event)) } };
  if (item.L && path === item.L.prefix + "/index.html") return { ...item,
    eventData: await eventList(records, data.eventData, item.L.prefix, 0, content.sourceSha, false, full) };
  if (item.lessonSearchPage || item.sermonSearchPage) {
    const lessons = item.lessonSearchPage && lessonRoutes({ items: await records.search("lessons") });
    const sermons = item.sermonSearchPage && sermonRoutes({ items: await records.search("sermons") }, v1?.weekAt ?? now);
    const key = lessons ? "lessonSearchPage" : "sermonSearchPage";
    let selected;
    registerPages({ addGlobalData(name, rows) {
      if (name === key + "s") selected = rows().find(entry => entry.path === path);
    } }, { getLessons: () => lessons, lessonPreview: false, getSermons: () => sermons, deferSearch: true,
      getArchiveWeeks: () => v1 ? sermonArchiveWeeks(sermons) : [{ prefix: "", data: sermons }],
      getSermonPreviews: () => [] });
    assert(selected);
    return { [key]: selected };
  }
  return item;
}
const fixed = { langs, ui, contact, lessonUi, sermonUi, assets: assets(),
  deployment: { url: "https://pillarcbc.org" },
  ...Object.fromEntries(settings.map(key => [key, load(read("_data/" + key + ".yml"))])) };
const names = ["sunday-school", "lesson-search-index", "event", "event-calendar", "index",
  "sermons", "sermon-entry", "sermon-search-index", "bulletin", "sermon-archive-manifest",
  "bulletin-manifest", "sitemap", "404", "about", "teach", "giving", "contact"];

function templates(calendarAt) {
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader("src/_includes"), { autoescape: true });
  registerFilters({
    addFilter: (name, fn) => env.addFilter(name, fn),
    addShortcode(name, fn) {
      env.addExtension(name, {
        tags: [name],
        parse(parser, nodes) {
          parser.nextToken();
          const args = parser.parseSignature(null, true);
          parser.advanceAfterBlockEnd(name);
          return new nodes.CallExtension(this, "run", args);
        },
        run: (_, ...args) => new nunjucks.runtime.SafeString(fn(...args)),
      });
    },
  }, calendarAt, calendarAt);
  function compile(name) {
    const [, header, body] = read(name + ".njk").match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
    const { pagination, permalink, layout, eleventyComputed, ...defaults } = load(header);
    const url = nunjucks.compile(permalink, env);
    const page = nunjucks.compile(body, env);
    const computed = Object.entries(eleventyComputed ?? {}).map(([field, value]) => [field, nunjucks.compile(value, env)]);
    return { pagination, url, render(data, item) {
      const context = { ...data, ...defaults, ...item };
      for (const [field, template] of computed) context[field] = template.render(context);
      const content = page.render(context);
      return layout ? env.render(layout, { ...context, content }) : content;
    } };
  }
  function listing(data, L, pagePath) {
    const ctx = { ...data, L, pagePath, c: L.code, u: ui[L.code], pageTitle: ui[L.code].nav.events };
    const cards = env.render("events.njk", ctx);
    return env.render("base.njk", { ...ctx, content: '<main id="main">' + cards + '</main>' });
  }
  return { listing, pages: names.map(compile), lang: compile("lang").render({ langs }, {}), css: compile("styles").render({}, {}) };
}

export function renderer(calendarAt, contactKey, input = "src", transform = imageTransform(input, imageOptions())) {
  assert.match(contactKey, /^[A-Za-z0-9_-]{1,128}$/);
  const contactConfig = { mode: "production", key: contactKey, policy: deliveryPolicy(directEndpoint).contactPolicy };
  assert(Number.isFinite(calendarAt));
  const { pages, css, lang, listing } = templates(calendarAt);
  return { css, lang, views(content, now, poster, v1, posterPaths, transforms, records) {
    validateShape(content);
    assertUpcomingSermonLimit(content.sermons, now);
    // Recreate the v1 source context, not the HTML. The existing response
    // layer selects the current week and removes expired cards from it.
    const sermons = (records ? sermonRoutes : sermonData)(content.sermons, v1?.weekAt ?? now);
    const archive = v1 ? sermonArchiveWeeks(sermons) : [{ week: sermons.bulletinSunday, prefix: "", data: sermons }];
    const lessons = (records ? lessonRoutes : lessonData)(content.lessons);
    const source = v1 ? { ...content.events,
      items: content.events.items.filter(row => Object.hasOwn(v1.eventEnds, row.slug)) } : content.events;
    const eventAt = v1 ? Math.min(now, ...Object.values(v1.eventEnds)) - 1 : now;
    const events = records ? eventRoutes(source.items, now) : eventData(source, { CF_PAGES_BRANCH: "live" }, eventAt);
    // Keep the original route inventory until the next code rebuild, even
    // when an event is no longer visible. The HTTP layer enforces the end.
    if (records && v1) events.items = eventRoutes(source.items, eventAt).items;
    const data = { ...fixed, contactConfig };
    registerPages({ addGlobalData(name, value) {
      data[name] = typeof value === "function" ? value() : value;
    } }, {
      getEvents: () => events, getLessons: () => lessons, lessonPreview: false, deferSearch: true,
      getSermons: () => sermons, getArchiveWeeks: () => archive,
      getSermonPreviews: () => [], sermonPreviewEnabled: () => false,
    });
    data.sermonArchiveManifest.weeks = sermonArchiveWeeks(sermons).map(row => row.week);
    const metadata = poster && posterMetadata(poster, posterPaths);
    const routes = new Map();
    for (const page of pages) {
      const spec = page.pagination;
      const rows = spec ? spec.data.split(".").reduce((obj, key) => obj[key], data) : [null];
      for (const row of rows) {
        const item = spec ? { [spec.alias]: row } : {};
        const path = page.url.render(item);
        assert(!routes.has(path), "Duplicate route");
        routes.set(path, records ? async full => page.render(data,
          await resolveRow(records, item, path, data, content, v1, now, full)) : () => page.render(data, item));
      }
    }
    const paths = [...routes.keys()], listings = [];
    if (records) for (const L of langs) {
      for (let start = 0; start < Math.max(1, events.upcoming.length); start += eventBatch) {
        const pagePath = eventPath(start);
        const path = L.prefix + pagePath + "index.html";
        assert(!routes.has(path));
        listings.push(path);
        routes.set(path, async full => listing({ ...data,
          eventData: await eventList(records, events, L.prefix, start, content.sourceSha, true, full) }, L, pagePath));
      }
    }
    return {
      paths, listings,
      async render(path, full = true) {
        const page = routes.get(path);
        if (!page) return undefined;
        const body = await page(full);
        if (!path.endsWith(".html")) return body;
        const images = events.items.filter(e => e.image && body.includes('src="' + e.image + '"'));
        if (!poster || !images.length) return transform(body, path);
        const stats = await metadata(images.map(event => event.image));
        if (!transforms) return transform(body, path, stats);
        // Share only identical public transform inputs within this build.
        // Always regenerate the raw template and recheck its approved sizes.
        const key = digest(JSON.stringify([path, body, [...stats]]));
        const hit = transforms.get(key);
        if (hit) return hit.toString();
        const html = await transform(body, path, stats);
        transforms.save(key, Buffer.from(html));
        return html;
      },
    };
  } };
}
