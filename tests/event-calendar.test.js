import assert from "node:assert/strict";
import test from "node:test";
import { eventCalendar } from "../lib/event-calendar.js";

const event = {
  slug: "spring-service", title: { zh: "春季聚会", en: "Spring gathering" },
  summary: { zh: "欢迎", en: "Welcome" }, location: { zh: "教会", en: "Church" },
  address: "211 Church Street, Mountain View", map_url: "https://example.org/map?a=1&b=2",
  start: "2027-03-14T01:30:00-08:00", end: "2027-03-14T03:30:00-07:00",
};
const calendar = (changes = {}) => eventCalendar({ ...event, ...changes }, "https://pillarcbc.org", "2026-12-17T00:01:02.345Z");
const unfold = file => file.replaceAll("\r\n ", "");

test("one calendar event uses UTC across a Pacific daylight saving change and links to its page", () => {
  const file = unfold(calendar());
  assert.ok(file.startsWith("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n"));
  assert.ok(file.endsWith("END:VEVENT\r\nEND:VCALENDAR\r\n"));
  assert.equal(file.match(/BEGIN:VEVENT/g).length, 1);
  assert.ok(file.includes("DTSTAMP:20261217T000102Z\r\nDTSTART:20270314T093000Z\r\nDTEND:20270314T103000Z\r\n"));
  assert.ok(file.includes("SUMMARY:春季聚会 · Spring gathering\r\n"));
  assert.ok(file.includes("LOCATION:211 Church Street\\, Mountain View\r\n"));
  assert.ok(file.includes("教会 · Church\\n\\n路线 · Directions: https://example.org/map?a=1&b=2"));
  assert.ok(file.includes("URL:https://pillarcbc.org/events/spring-service/\r\n"));
  assert.doesNotMatch(file, /ATTENDEE:|ORGANIZER:|METHOD:REQUEST/);
});

test("edits retain a stable UID, samples are distinct, and venue works without an address or map", () => {
  const edited = unfold(calendar({ address: "", map_url: "", start: "2027-03-14T09:00:00Z" }));
  for (const file of [calendar(), edited]) assert.ok(file.includes("UID:spring-service@pillarcbc.org\r\n"));
  assert.ok(edited.includes("LOCATION:教会 · Church\r\n"));
  assert.doesNotMatch(edited, /Directions|undefined/);
  const sample = unfold(calendar({ sample: true }));
  assert.ok(sample.includes("UID:sample.spring-service@pillarcbc.org\r\n"));
  assert.ok(sample.includes("SUMMARY:[示例 · Sample] "));
});

test("UTF-8 folding respects the byte limit and user text cannot introduce calendar properties", () => {
  const title = "跨年🎵".repeat(30);
  const file = calendar({ title: { zh: title, en: title }, summary: {
    zh: "甲;乙,丙\\丁\r\nATTENDEE:bad", en: "line\rBEGIN:VALARM\nend",
  } });
  for (const line of file.split("\r\n")) {
    assert.ok(Buffer.byteLength(line) <= 75);
    assert.doesNotMatch(line, /[\r\n]/);
  }
  assert.ok(unfold(file).includes("SUMMARY:" + title + "\r\n"));
  assert.ok(unfold(file).includes("甲\\;乙\\,丙\\\\丁\\nATTENDEE:bad\\nline\\nBEGIN:VALARM\\nend"));
  assert.doesNotMatch(file, /\r\n(?:ATTENDEE:|BEGIN:VALARM)/);
});
