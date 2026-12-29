import fs from "node:fs";
import * as yaml from "js-yaml";
import { createRequire } from "node:module";
import { eventDetails } from "./lib/event-details.js";
import { eventCalendar } from "./lib/event-calendar.js";
import { eventData, formatEventDate } from "./lib/events.js";
import { weeklySchedule } from "./lib/gatherings.js";
import { readLessons, lessonData, lessonPreviewAllowed } from "./lib/sunday-school.js";
import { readEvents } from "./lib/content.js";
import { readSermons, sermonData, sermonArchiveWeeks, formatSermonDate, previewAllowed, paginatePastSermons, sermonArchiveReturn } from "./lib/sermons.js";
import { bulletinFiles, verifyBulletinFiles, writeBulletinCovers } from "./lib/bulletin-images.js";
import { sermonPreviewPages } from "./lib/sermon-previews.js";
import { locales, timeZone } from "./lib/locales.js";
import { mobilePhotos } from "./lib/mobile-photos.js";
import { documentHeaders } from "./lib/security-headers.js";
import { validateContent } from "./scripts/validate-content.mjs";

// 简体 → 繁體 (Taiwan characters) for any text an editor left without a 繁體 version.
// "tw" changes characters only; "twp" also swaps vocabulary and turns 信息 into 資訊, which is wrong for church writing.
const require = createRequire(import.meta.url);
let converter;
function opencc(text) {
  converter ??= require("opencc-js").Converter({ from: "cn", to: "tw" });
  return converter(text);
}
// OpenCC guesses wrong on a few characters that come up a lot in church writing.
const HANT_FIXES = [
  [/(?<![公英千萬鄰故鄉])里(?![程長])/g, "裡"], // 教會里 → 教會裡, 位格里 → 位格裡 (keeps 公里, 鄰里…)
  [/(?<![宿校寒])舍(?![弟下])/g, "捨"],       // 舍命 → 捨命, 舍己 → 捨己 (keeps 宿舍…)
  [/迴轉/g, "回轉"],
  [/講臺/g, "講台"],
  [/瞭解/g, "了解"],                      // keep 了解, as in the menu wording (了解更多)
  [/聯繫我們/g, "聯絡我們"],                // 联系我们 → 聯絡我們, as in the menu and footer
];
const toHant = (s) => HANT_FIXES.reduce((t, [re, to]) => t.replace(re, to), opencc(s));

const escape = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Pick the right language from a { zh, hant, en } text field.
function pick(field, lang) {
  if (field == null) return "";
  if (typeof field === "string") return field;
  if (lang === "en") return field.en || field.zh || "";
  if (lang === "zh-Hant") return field.hant || toHant(field.zh || "");
  return field.zh || "";
}

export default function (eleventyConfig) {
  // One event snapshot per build, shared by cards, navigation, detail pages and sitemap.
  let events;
  let lessons;
  const lessonPreview = lessonPreviewAllowed();
  let sermons;
  let sermonPreviews;
  let archiveWeeks;
  const renderTime = process.env.PCBC_RENDER_TIME ? Number(process.env.PCBC_RENDER_TIME) : undefined;
  const getSermons = () => sermons ||= sermonData(readSermons(), renderTime);
  const getArchiveWeeks = () => archiveWeeks ||= sermonArchiveWeeks(getSermons());
  const getSermonPreviews = () => sermonPreviews ||= previewAllowed() ? sermonPreviewPages() : [];
  const getEvents = () => events ||= eventData({ items: readEvents() }, process.env, renderTime);
  eleventyConfig.on("eleventy.before", async () => {
    events = undefined;
    sermons = undefined;
    archiveWeeks = undefined;
    sermonPreviews = undefined;
    validateContent();
    lessons = lessonData(lessonPreview ? (await import("./tests/fixtures/sunday-school.js")).default : readLessons());
    await verifyBulletinFiles(bulletinFiles(getSermons().datedItems));
  });
  eleventyConfig.on("eleventy.after", async ({ dir }) => {
    await writeBulletinCovers(getSermons().datedItems, dir.output);
  });
  // Copy only images used in public dated bulletins, including the archive.
  for (const file of bulletinFiles(getSermons().datedItems).keys()) {
    eleventyConfig.addPassthroughCopy({ [file]: file.slice(4) });
  }
  eleventyConfig.addWatchTarget("content/");
  eleventyConfig.addWatchTarget("schemas/");
  eleventyConfig.addWatchTarget("src/_includes/styles/");
  registerPages(eleventyConfig, {
    getEvents, getLessons: () => lessons, lessonPreview, getSermons,
    getArchiveWeeks, getSermonPreviews, sermonPreviewEnabled: () => previewAllowed(),
  });
  eleventyConfig.addDataExtension("yml,yaml", (contents) => yaml.load(contents));
  registerFilters(eleventyConfig, renderTime, Number(process.env.PCBC_CALENDAR_STAMP ?? renderTime));

  // Every image is re-encoded to strip metadata and generate responsive variants.
  eleventyConfig.addPlugin(require("@11ty/eleventy-img").eleventyImageTransformPlugin, imageOptions());
  eleventyConfig.htmlTransformer.addPosthtmlPlugin("html", () => mobilePhotos, { priority: -2 });

  eleventyConfig.addPassthroughCopy({ "src/assets": "assets" });
  eleventyConfig.addPassthroughCopy({ "src/_redirects": "_redirects" });
  eleventyConfig.addPassthroughCopy({ "src/_routes.json": "_routes.json" });
  eleventyConfig.addPassthroughCopy({ "src/images/logo-pillar.svg": "images/logo-pillar.svg" });
  // Keep this URL stable for delivered emails, including clients without SVG support.
  eleventyConfig.addPassthroughCopy({ "src/images/church-logo-white.png": "img/church-logo-white.png" });
  eleventyConfig.addPassthroughCopy({ "src/images/favicon.svg": "images/favicon.svg" });
  // Preserve the church's original payment QR image without resizing or recompression.
  eleventyConfig.addPassthroughCopy({ "src/images/giving-zelle.webp": "images/giving-zelle.webp" });

  return {
    dir: { input: "src", output: "_site" },
    templateFormats: ["njk"],
  };
}

export function imageOptions() {
  return {
    formats: ["webp", "jpeg"],
    widths: [480, 960, 1280, 1600],
    htmlOptions: {
      imgAttributes: { loading: "lazy", decoding: "async", sizes: "100vw" },
    },
  };
}

export function registerPages(eleventyConfig, {
  getEvents, getLessons, lessonPreview, getSermons, getArchiveWeeks, getSermonPreviews, sermonPreviewEnabled,
  deferSearch = false,
}) {
  // The reader enumerates paths for all languages before serving a page.
  // Compute the multilingual search payload only for the requested index.
  function searchPage(path, items) {
    return deferSearch ? { path, get items() { return items(); } } : { path, items: items() };
  }
  eleventyConfig.addGlobalData("eventData", getEvents);
  eleventyConfig.addGlobalData("documentHeaders", documentHeaders);
  eleventyConfig.addGlobalData("lessonPreview", lessonPreview);
  eleventyConfig.addGlobalData("lessonPages", () => getLessons().pages.flatMap(page =>
    locales.map(language => ({ ...page, language }))));
  eleventyConfig.addGlobalData("lessonSearchPages", () => locales.map(language => searchPage(
    language.prefix + "/sunday-school/search.json",
    () => getLessons().past.map(item => ({
      id: item.id, date: item.date, title: pick(item.title, language.code),
      speaker: pick(item.speaker, language.code), series: pick(item.series, language.code),
      video: !!item.youtube_id, slides: !!item.slides, youtube_id: lessonPreview ? undefined : item.youtube_id,
    })),
  )));
  eleventyConfig.addGlobalData("sermonData", getSermons);
  eleventyConfig.addGlobalData("sermonArchiveManifest", () => ({
    version: 1, weeks: getArchiveWeeks().map(({ week }) => week),
    dates: getSermons().datedItems.map(item => item.date),
  }));
  eleventyConfig.addGlobalData("sermonArchivePages", () => getArchiveWeeks().flatMap(({ prefix, data }) =>
    paginatePastSermons(data.recent).flatMap(page => locales.map(language => ({
      ...page, language, prefix, current: data.current, hasContent: data.hasContent,
    })))));
  eleventyConfig.addGlobalData("sermonPreviewEnabled", sermonPreviewEnabled);
  eleventyConfig.addGlobalData("sermonPreviewPages", getSermonPreviews);
  eleventyConfig.addGlobalData("sermonSearchPages", () => {
    const indexPage = (language, base, items) => searchPage(
      `${base}/sermons/search.json`,
      () => items.map(item => ({
        date: item.date,
        title: pick(item.title, language.code),
        speaker: pick(item.speaker, language.code),
        scripture: pick(item.bulletin?.scripture, language.code),
        bulletin: !!item.bulletin,
      })),
    );
    const pages = getArchiveWeeks().flatMap(({ prefix, data }) =>
      locales.map(language => indexPage(language, prefix + language.prefix, data.recent)));
    for (const page of getSermonPreviews()) {
      if (page.archivePage?.number === 1 && page.data.recent.length) {
        pages.push(indexPage(page.language, page.language.prefix + page.prefix, page.data.recent));
      }
    }
    return pages;
  });
  eleventyConfig.addGlobalData("bulletinManifest", () => ({ version: 1, preview: sermonPreviewEnabled(), dates: getSermons().datedItems.filter(item => item.bulletin).map(item => item.date) }));
  eleventyConfig.addGlobalData("sermonPages", () => getSermons().datedItems.flatMap((sermon, index, items) => locales.flatMap(language => {
    const page = { sermon, language, newer: items[index - 1], older: items[index + 1] };
    return [{ ...page, view: "sermon", path: `/sermons/${sermon.date}/` }, ...(sermon.bulletin ? [{ ...page, view: "bulletin", path: `/sermons/${sermon.date}/bulletin/` }] : [])];
  })));
  eleventyConfig.addGlobalData("eventPages", () => getEvents().items.flatMap(event => locales.map(language => ({ event, language }))));
}

export function registerFilters(eleventyConfig, renderTime, calendarStamp) {
  eleventyConfig.addFilter("json", value => JSON.stringify(value));
  eleventyConfig.addFilter("absoluteUrl", (value, origin) => new URL(value, origin).href);

  // {{ field | t(lang) }} gives plain text; {{ field | tt(lang) | safe }} also turns line breaks into <br>.
  eleventyConfig.addFilter("t", (field, lang) => pick(field, lang));
  eleventyConfig.addFilter("tt", (field, lang) => escape(pick(field, lang)).replace(/\n/g, "<br>"));
  eleventyConfig.addFilter("hant", (s) => toHant(s || ""));
  eleventyConfig.addFilter("sermonDate", formatSermonDate);
  eleventyConfig.addFilter("sermonArchiveReturn", sermonArchiveReturn);
  eleventyConfig.addFilter("eventDetails", (field, lang) =>
    lang === "zh-Hant" && !field.hant ? eventDetails(field.zh, toHant) : eventDetails(pick(field, lang)));
  // A direct proposal and its fallback rebuild share the same revision
  // timestamp. Only ICS metadata uses it. Visibility still uses renderTime.
  eleventyConfig.addFilter("eventCalendar", renderTime === undefined ? eventCalendar :
    (event, origin) => eventCalendar(event, origin, new Date(calendarStamp)));
  eleventyConfig.addFilter("eventDate", (s, lang) => formatEventDate(s, lang));
  eleventyConfig.addFilter("eventTime", (s, lang) => formatEventDate(s, lang, true));
  eleventyConfig.addFilter("weeklySchedule", weeklySchedule);
  for (const [name, part] of [["eventMonth", "month"], ["eventDay", "day"]]) {
    eleventyConfig.addFilter(name, (s, lang) => new Intl.DateTimeFormat(lang, {
      timeZone, [part]: part === "month" ? "long" : "numeric",
    }).format(new Date(s)));
  }

  // Designer-approved mark, inlined to inherit white in the header and footer.
  const logo = fs.readFileSync("src/images/logo-pillar.svg", "utf8").replace(/<!--[\s\S]*?-->/g, "");
  eleventyConfig.addShortcode("logo", (cls, w, h) =>
    logo.replace("<svg ", `<svg class="${cls}" width="${w}" height="${h}" aria-hidden="true" `));
}
