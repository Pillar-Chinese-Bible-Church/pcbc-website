import fs from "node:fs";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { SERMONS_PER_PAGE, archivePath, archivePrefix } from "./sermon-archive.js";
import { readYaml, isHttpsUrl } from "./content.js";
import { sundayWindow, dateNumber, dateString } from "./sermon-calendar.js";
export { sundayWindow, dateNumber, dateString, formatSermonDate } from "./sermon-calendar.js";

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
ajv.addFormat("https-url", isHttpsUrl);
const validate = ajv.compile(JSON.parse(fs.readFileSync(new URL("../schemas/sermon-v1.schema.json", import.meta.url), "utf8")));
export { SERMONS_PER_PAGE };
export const UPCOMING_SERMON_LIMIT = 12;

// Static, shareable archive pages; no browser JavaScript or database query needed.
export function paginatePastSermons(items) {
  const count = Math.max(1, Math.ceil(items.length / SERMONS_PER_PAGE));
  const pages = Array.from({ length: count }, (_, index) => ({
    number: index + 1, path: archivePath(index + 1)
  }));
  return pages.map((page, index) => {
    const first = Math.max(0, Math.min(index - 2, count - 5));
    return {
      ...page, pages: pages.slice(first, first + 5), totalPages: count, totalItems: items.length,
      items: items.slice(index * SERMONS_PER_PAGE, (index + 1) * SERMONS_PER_PAGE),
      previous: pages[index - 1] || null, next: pages[index + 1] || null
    };
  });
}
export function sermonArchiveReturn(data, date) {
  if (!data || !date) return "/sermons/";
  // A dated page can outlive the week and even the archive page it was built for.
  if (!data.preview) return `/sermons/?date=${date}`;
  if (data.current?.date === date) return "/sermons/#current-sunday";
  const index = data.recent.findIndex(item => item.date === date);
  return index < 0 ? "/sermons/" : `${archivePath(Math.floor(index / SERMONS_PER_PAGE) + 1)}#past-sermons`;
}

export function assertSermon(item) {
  if (!validate(item)) throw new Error(`Invalid sermon ${item?.date || "(undated)"}: ${ajv.errorsText(validate.errors)}`);
  if (new Date(dateNumber(item.date)).getUTCDay() !== 0) throw new Error(`Sermon date must be a Sunday: ${item.date}`);
  return item;
}
export function assertSermonCollection(content) {
  if (!content || content.version !== 1 || !Array.isArray(content.items) || Object.keys(content).some(key => !["version", "items"].includes(key))) throw new Error("Invalid sermons collection: expected version and items");
  const dates = new Set();
  for (const item of content.items) {
    assertSermon(item);
    if (dates.has(item.date)) throw new Error(`Duplicate sermon date: ${item.date}`);
    dates.add(item.date);
  }
  return content;
}
export function readSermons(file = "content/sermons.yml") {
  return assertSermonCollection(readYaml(file));
}
export function sermonData(content, now = Date.now()) {
  assertSermonCollection(content);
  const window = sundayWindow(now);
  // Prebuild published future dated pages so the weekly route can roll over without a rebuild.
  const datedItems = content.items.filter(item => item.published && !item.sample)
    .sort((a, b) => b.date.localeCompare(a.date));
  return { ...window, datedItems, ...archiveData(datedItems, window.bulletinSunday) };
}

function archiveData(datedItems, week) {
  const items = datedItems.filter(item => item.date <= week);
  const current = items.find(item => item.date === week) || null;
  const recent = items.filter(item => item !== current);
  return { items, current, recent, hasContent: items.length > 0, preview: false };
}

// Only weeks when a published sermon becomes current or moves into history
// need another archive. The final past-only version works indefinitely.
export function sermonArchiveWeeks(data) {
  const weeks = new Set([data.bulletinSunday]);
  for (const { date } of data.datedItems) {
    if (date < data.bulletinSunday) break;
    weeks.add(date);
    weeks.add(dateString(dateNumber(date) + 7 * 86400000));
  }
  return [...weeks].sort().map((week, index) => ({
    week,
    prefix: archivePrefix(index ? week : ""),
    data: index ? archiveData(data.datedItems, week) : data,
  }));
}

export function assertUpcomingSermonLimit({ items }, now = Date.now()) {
  const { bulletinSunday } = sundayWindow(now);
  const future = items.filter(item => item.published && !item.sample && item.date > bulletinSunday);
  if (future.length > UPCOMING_SERMON_LIMIT) {
    throw new Error(`At most ${UPCOMING_SERMON_LIMIT} services beyond the current bulletin week may be published in advance.`);
  }
}

export function previewAllowed(env = process.env) {
  return !["main", "live"].includes(env.CF_PAGES_BRANCH) && (!!env.CF_PAGES_BRANCH || env.SERMONS_PREVIEW === "1");
}
