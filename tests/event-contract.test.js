import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import nunjucks from "nunjucks";
import ui from "../src/_data/ui.js";
import { eventDetails } from "../lib/event-details.js";
import { locales } from "../lib/locales.js";
import { assertPortalContract, checkEventContract } from "../scripts/check-event-contract.mjs";
import { assertEvent, readEvents } from "../lib/content.js";

const schema = JSON.parse(readFileSync(new URL("../schemas/event-v1.schema.json", import.meta.url), "utf8"));
const lock = JSON.parse(readFileSync(new URL("../schemas/portal-event-contract.json", import.meta.url), "utf8"));
const example = {
  slug: "contract-test", published: true, sample: false,
  title: { zh: "测试活动", en: "Contract test event" },
  summary: { zh: "介绍", en: "Summary" },
  location: { zh: "教会", en: "Church" },
  joining: { zh: "请联系教会参加", en: "Contact the church to participate" },
  details: { zh: "活动详情", en: "Event details" },
  start: "2026-12-04T18:30:00-08:00", end: "2026-12-04T20:30:00-08:00",
};

test("website schema and real event collection remain compatible with the verified portal", () => {
  assert.doesNotThrow(checkEventContract);
  assert.doesNotThrow(() => readEvents());
});

test("making joining optional fails the contract check before event listing can break", () => {
  const changed = structuredClone(schema);
  changed.required = changed.required.filter(field => field !== "joining");
  assert.throws(() => assertPortalContract(changed, lock), /schemaMismatch/);
  const event = structuredClone(example);
  delete event.joining;
  assert.throws(() => assertEvent(event), /joining/);
});

test("schema whitespace is harmless; key reordering is caught like the deployed portal", () => {
  assert.doesNotThrow(() => assertPortalContract(JSON.parse(JSON.stringify(schema, null, 4)), lock));
  assert.throws(() => assertPortalContract(Object.fromEntries(Object.entries(schema).reverse()), lock), /schemaMismatch/);
});

test("damaged or unpinned compatibility metadata fails closed", () => {
  for (const change of [{ version: 2 }, { sha256: "" }, { consumer: {} },
    { consumer: { ...lock.consumer, commit: "main" } }]) {
    assert.throws(() => assertPortalContract(schema, { ...lock, ...change }), /Invalid portal/);
  }
});

test("retaining required participation data preserves the revised public event layout", () => {
  const template = readFileSync(new URL("../src/event.njk", import.meta.url), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  const env = new nunjucks.Environment(null, { autoescape: true });
  const text = (value, code) => value?.[code === "en" ? "en" : "zh"] || "";
  env.addFilter("t", text);
  env.addFilter("eventDetails", (field, lang) => eventDetails(text(field, lang)));
  for (const filter of ["eventDate", "eventTime"]) env.addFilter(filter, () => "Date");
  const event = { ...example, details: { zh: "**活动详情**", en: "<!-- markdown -->\n**Event details**" } };
  for (const language of locales) {
    const code = language.code;
    const html = env.renderString(template, { eventPage: { event, language }, ui });
    assert.ok(html.includes(text(event.title, code)));
    assert.ok(html.includes(code === "en" ? "<p><strong>Event details</strong></p>" : "<p>**活动详情**</p>"));
    assert.ok(!html.includes("<!-- markdown -->"));
    assert.ok(html.includes(ui[code].events.calendar));
    assert.ok(html.includes(`href="/events/${event.slug}/calendar.ics" download="${event.slug}.ics"`));
    assert.ok(!html.includes(text(event.joining, code)));
    assert.ok(!html.includes(ui[code].events.joining));
  }
});
