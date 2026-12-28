// Compile trusted Git templates with separate contexts for each snapshot and time window.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mediaWorkspace } from "./media.mjs";
import { load } from "js-yaml";
import nunjucks from "nunjucks";
import posthtml from "posthtml";
import { eleventyImageTransformPlugin } from "@11ty/eleventy-img";
import { registerPages, registerFilters, imageOptions } from "../eleventy.config.js";
import { eventData } from "../lib/events.js";
import { lessonData } from "../lib/sunday-school.js";
import { sermonData, assertUpcomingSermonLimit, sermonArchiveWeeks } from "../lib/sermons.js";
import { locales as langs } from "../lib/locales.js";
import { settings } from "../google/release.mjs";
import { validateShape } from "../google/workspace.mjs";
import assets from "../src/_data/assets.js";
import contact from "../src/_data/contact.js";
import { deliveryPolicy, directEndpoint } from "../lib/security-headers.js";
import lessonUi from "../src/_data/lessonUi.js";
import sermonUi from "../src/_data/sermonUi.js";
import ui from "../src/_data/ui.js";

const read = path => readFileSync("src/" + path, "utf8");
const fixed = { langs, ui, contact, lessonUi, sermonUi, assets: assets(),
  deployment: { url: "https://pillarcbc.org" },
  ...Object.fromEntries(settings.map(key => [key, load(read("_data/" + key + ".yml"))])) };
const names = ["sunday-school", "lesson-search-index", "event", "event-calendar", "index",
  "sermons", "sermon-entry", "sermon-search-index", "bulletin", "sermon-archive-manifest",
  "bulletin-manifest", "sitemap", "404", "about", "teach", "giving", "contact"];

function imageTransform(input) {
  // Resolve only local files. The static release still owns optimized assets.
  let plugin;
  eleventyImageTransformPlugin({
    directories: { input, output: ".cache/pilot" },
    addJavaScriptFunction() {},
    htmlTransformer: { addPosthtmlPlugin(_, factory) { plugin = factory; } },
  }, {
    ...imageOptions(), statsOnly: true, transformOnRequest: false,
    // The plugin otherwise retains a process-wide entry for every temporary
    // poster directory, including discarded drafts.
    useCache: input === "src",
  });
  return async (html, path) => {
    const result = await posthtml().use(tree => tree.match({ tag: "img" }, node => {
      const attrs = node.attrs;
      if (!Object.hasOwn(attrs, "eleventy:ignore"))
        assert.match(attrs.src, /^\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|webp|png)$/);
      return node;
    })).use(plugin({ page: { url: path, inputPath: input + "/index.njk" } })).process(html);
    return result.html;
  };
}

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
  return { pages: names.map(compile), css: compile("styles").render({}, {}) };
}

export function renderer(calendarAt, contactKey, input = "src") {
  assert.match(contactKey, /^[A-Za-z0-9_-]{1,128}$/);
  const contactConfig = { mode: "production", key: contactKey, policy: deliveryPolicy(directEndpoint).contactPolicy };
  assert(Number.isFinite(calendarAt));
  const { pages, css } = templates(calendarAt);
  const transform = imageTransform(input);
  return { css, views(content, now, poster) {
    validateShape(content);
    assertUpcomingSermonLimit(content.sermons, now);
    const sermons = sermonData(content.sermons, now);
    const lessons = lessonData(content.lessons);
    const events = eventData(content.events, { CF_PAGES_BRANCH: "live" }, now);
    const data = { ...fixed, contactConfig };
    registerPages({ addGlobalData(name, value) {
      data[name] = typeof value === "function" ? value() : value;
    } }, {
      getEvents: () => events, getLessons: () => lessons, lessonPreview: false,
      getSermons: () => sermons, getArchiveWeeks: () => [{ week: sermons.bulletinSunday, prefix: "", data: sermons }],
      getSermonPreviews: () => [], sermonPreviewEnabled: () => false,
    });
    data.sermonArchiveManifest.weeks = sermonArchiveWeeks(sermons).map(row => row.week);
    const routes = new Map();
    for (const page of pages) {
      const spec = page.pagination;
      const rows = spec ? spec.data.split(".").reduce((obj, key) => obj[key], data) : [null];
      for (const row of rows) {
        const item = spec ? { [spec.alias]: row } : {};
        const path = page.url.render(item);
        assert(!routes.has(path), "Duplicate route");
        routes.set(path, () => page.render(data, item));
      }
    }
    return {
      paths: [...routes.keys()],
      async render(path) {
        const page = routes.get(path);
        if (!page) return undefined;
        const body = page();
        if (!path.endsWith(".html")) return body;
        const images = events.items.filter(e => e.image && body.includes('src="' + e.image + '"'));
        if (!poster || !images.length) return transform(body, path);
        // Only the pinned, digest-checked originals for this page are visible
        // to the stats-only transform. Concurrent releases never share paths.
        const media = {};
        for (const event of images) {
          const name = event.image.slice("/images/".length);
          media[name] = await poster(name);
        }
        return mediaWorkspace({ content: { events: { items: images }, sermons: { items: [] } }, media },
          dir => imageTransform(dir)(body, path));
      },
    };
  } };
}
