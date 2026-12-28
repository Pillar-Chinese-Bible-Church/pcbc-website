import fs from "node:fs";
import path from "node:path";
import { checkEventContract } from "./check-event-contract.mjs";
import { pathToFileURL } from "node:url";
import { readYaml, assertLocalizedContent, assertInterfaceTranslations, isHttpsUrl } from "../lib/content.js";
import { eventData } from "../lib/events.js";
import { gatheringTimePattern, gatheringWeekdays } from "../lib/gatherings.js";
import { assertUpcomingSermonLimit, readSermons } from "../lib/sermons.js";
import { readLessons } from "../lib/sunday-school.js";
import lessonUi from "../src/_data/lessonUi.js";
import sermonUi from "../src/_data/sermonUi.js";
import ui from "../src/_data/ui.js";
import contact from "../src/_data/contact.js";

function inspect(value, location) {
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    const field = `${location}.${key}`;
    if (["image", "qr_image"].includes(key)) {
      if (typeof child !== "string" || !/^\/images\/[a-zA-Z0-9_-]+\.(?:jpe?g|png|webp)$/.test(child) || !fs.existsSync(`src${child}`)) {
        throw new Error(`${field}: image must exist in src/images`);
      }
    }
    if (["map_link", "map_url", "registration_url", "youtube", "wechat", "xiaohongshu"].includes(key) && child && !isHttpsUrl(child)) {
      throw new Error(`${field}: expected a complete HTTPS URL`);
    }
    if (["email", "zelle_email", "office_email"].includes(key) && (typeof child !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(child))) {
      throw new Error(`${field}: expected an email address`);
    }
    inspect(child, field);
  }
}
// Only required copy is constrained here; optional introductions/notes may stay empty.
const required = {
  "weekly.json": ["study.image", "study.text"],
  "site.yml": ["name", "address", "map_link", "email", "sunday.time", "sunday.place", "sunday.note"],
  "homepage.yml": ["life.heading", "hero.title", "hero.subtitle", "hero.button", "hero.about_button", "hero.image", "hero.image_alt", "sunday.heading", "sunday.image", "sunday.image_alt", "week.heading", "verse.text", "verse.reference", "values.heading", "values.button"],
  "about.yml": ["title", "intro", "mission.heading", "mission.text", "mission.welcome", "pastor.name", "pastor.bio", "pastor.email", "pastor.image", "pastor.image_alt"],
  "beliefs.yml": ["title", "question", "button"],
  "events.yml": ["heading"],
  "photos.yml": ["label"],
  "giving.yml": ["title", "intro", "payee", "zelle_email", "office_email", "qr_image", "qr_alt", "methods_heading"],
};
const lists = {
  "weekly.json": { gatherings: ["name", "place"] },
  "homepage.yml": { "week.gatherings": ["name"], "life.rows": ["title", "text", "image", "image_alt"] },
  "beliefs.yml": { items: ["title", "text", "refs"] },
  "values.yml": { items: ["title", "summary", "text", "refs"] },
  "photos.yml": { strip: ["image", "alt"] },
};
const at = (value, key) => key.split(".").reduce((child, part) => child?.[part], value);
export function assertRequiredContent(value, name) {
  function requireField(parent, key, location) {
    const field = at(parent, key);
    const plain = /(?:^|\.)(?:address|map_link|email|image|zelle_email|office_email|qr_image|payee)$/.test(key) || (name === "site.yml" && key === "sunday.place");
    const text = plain ? [field] : [field?.zh, field?.en];
    if (!text.every(item => typeof item === "string" && item.trim())) throw new Error(`${location}.${key}: required text is missing or empty`);
    // Localized fields must not silently become untranslated strings.
    if (typeof field === "object") assertLocalizedContent(field, `${location}.${key}`);
  }
  for (const key of required[name] || []) requireField(value, key, name);
  for (const [key, fields] of Object.entries(lists[name] || {})) {
    const items = at(value, key);
    if (!Array.isArray(items)) throw new Error(`${name}.${key}: expected a list`);
    items.forEach((item, index) => fields.forEach(field => requireField(item, field, `${name}.${key}[${index}]`)));
  }
  if (name === "homepage.yml" || name === "weekly.json") {
    const key = name === "weekly.json" ? "gatherings" : "week.gatherings";
    at(value, key).forEach(({ weekday, time }, index) => {
      const location = `${name}.${key}[${index}]`;
      if (!gatheringWeekdays.includes(weekday)) throw new Error(`${location}.weekday: expected a weekday from mon through sun`);
      if (typeof time !== "string" || time.length !== 5 || !gatheringTimePattern.test(time)) throw new Error(`${location}.time: expected a 24-hour start time (HH:mm)`);
    });
  }
}
export function validateContent() {
  const items = checkEventContract();
  console.log(`Portal compatibility passed for ${items.length} event records.`);
  for (const name of new Set([...Object.keys(required), ...Object.keys(lists), ...fs.readdirSync("src/_data").filter(name => name.endsWith(".yml"))])) {
    const file = path.join("src/_data", name);
    const value = name.endsWith(".json") ? JSON.parse(fs.readFileSync(file, "utf8")) : readYaml(file);
    assertRequiredContent(value, name);
    assertLocalizedContent(value, name);
    inspect(value, name);
    if (name === "weekly.json") {
      // The frozen homepage rows have no IDs. Fail if the study section can no longer be identified.
      const { life } = readYaml("src/_data/homepage.yml");
      if (life.rows.filter(row => row.image === value.study.image).length !== 1) {
        throw new Error("weekly.json: study.image must identify exactly one Church Life row");
      }
    }
  }
  readLessons();
  assertInterfaceTranslations(lessonUi, "lessonUi");
  assertUpcomingSermonLimit(readSermons(), Number(process.env.PCBC_RENDER_TIME || Date.now()));
  assertInterfaceTranslations(sermonUi, "sermonUi");
  eventData({ items }, { CF_PAGES_BRANCH: "live" }); // Includes duplicates and interval checks, even for drafts.
  for (const event of items) inspect(event, `events.${event.slug}`);
  assertInterfaceTranslations(ui, "ui");
  assertInterfaceTranslations(contact, "contact");
  // Keep CMS collection fields aligned with the shared event schema.
  const cms = readYaml(".pages.yml");
  const collection = cms.content.find(entry => entry.name === "events");
  const schema = JSON.parse(fs.readFileSync("schemas/event-v1.schema.json", "utf8"));
  if (collection?.type !== "file" || collection.path !== "content/events.yml") throw new Error("CMS event collection path is out of sync");
  for (const field of Object.keys(schema.properties)) {
    if (!collection.fields.find(item => item.name === "items")?.fields.some(item => item.name === field)) throw new Error(`CMS is missing event field ${field}`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  validateContent();
  console.log("Content, translations, images and CMS configuration validated.");
}
