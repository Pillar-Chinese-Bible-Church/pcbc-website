import test from "node:test";
import assert from "node:assert/strict";
import { assertLessons, lessonData, lessonPreviewAllowed } from "../lib/sunday-school.js";
import nunjucks from "nunjucks";
import lessonUi from "../src/_data/lessonUi.js";
import fixture from "./fixtures/sunday-school.js";

const [pending, both, , video, unavailable] = fixture.items;
const collection = (...items) => ({ version: 1, items });

test("lesson contract checks every item, allows weekdays and duplicate dates, and rejects duplicate IDs", () => {
  assertLessons(fixture);
  assertLessons(collection());
  assertLessons(collection({ ...pending, published: false, slides_url: undefined }));
  for (const bad of [null, {}, { ...fixture, version: 2 }, { ...fixture, extra: false },
    collection(both, { ...both, published: false, date: "2022-01-01" })]) {
    assert.throws(() => assertLessons(bad));
  }
  for (const id of ["", "Two", "../day", "day/", "two words", "-day", "day-", "a".repeat(81)]) {
    assert.throws(() => assertLessons(collection({ ...pending, id })), /Invalid lesson/);
  }
  for (const change of [{ date: "2026-02-29" }, { published: 1 }, { title: { en: "Title" } },
    { speaker: { zh: "名字", en: " " } }, { series: "Series" }, { series: { zh: "系列" } },
    { sample: true }, { image: "other.jpg" }, { recording: "unknown" }, { recording: "ready" },
    { youtube_id: "abcdefghijk" }, { slides_url: undefined }]) {
    assert.throws(() => assertLessons(collection({ ...pending, ...change })), /Invalid lesson/);
  }
  for (const change of [{ recording: "unavailable" }, { youtube_id: "invalid" }, { youtube_id: "abcdefghij!" }]) {
    assert.throws(() => assertLessons(collection({ ...video, ...change })), /Invalid lesson/);
  }
  assert.throws(() => assertLessons(collection({ ...unavailable, slides_url: undefined })));
});

test("only published Google Slides paths generate frame and open URLs, with viewer options reset", () => {
  const root = "https://docs.google.com/presentation/d/e/2PACX-test_1/";
  for (const suffix of ["pub", "embed?start=true&loop=true#slide=id.1"]) {
    const { pages } = lessonData(collection({ ...pending, slides_url: root + suffix }));
    assert.deepEqual(pages[0].latest.slides, { open: root + "pub", embed: root + "embed?start=false&loop=false&delayms=3000" });
  }
  for (const slides_url of ["", "javascript:alert(1)", root + "edit", root + "pub/../../other",
    root.replace("/d/e/", "/d/") + "pub", root.replace("https:", "http:") + "pub",
    root.replace(".com", ".com.example.com") + "embed", root.replace(".com", ".com@evil.test") + "pub",
    root.replace("2PACX-test_1", "..") + "embed", root + 'pub?bad="']) {
    assert.throws(() => assertLessons(collection({ ...both, slides_url })), /slides_url/);
  }
});

test("publishing the recording or correcting a date keeps the same lesson URL", () => {
  for (const item of [pending, { ...pending, date: "2026-12-21", recording: "ready", youtube_id: video.youtube_id }]) {
    const { pages } = lessonData(collection(item));
    assert.equal(pages.length, 2);
    assert.equal(pages[0].latest.id, pending.id);
    assert.equal(pages[0].items.length, 0);
    assert.equal(pages[1].path, "/sunday-school/good-shepherd/");
    assert.equal(pages[1].lesson.youtube_id, item.youtube_id);
    assert.ok(pages[1].lesson.slides);
  }
  const empty = lessonData(collection({ ...pending, published: false }));
  assert.equal(empty.pages.length, 1);
  assert.equal(empty.pages[0].latest, undefined);
});

test("same-day order, neighbors and archive anchors agree across pages and old lessons are retained", () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ ...both, id: "lesson-" + String(i).padStart(2, "0") }));
  items.at(-1).date = "1995-05-04";
  const { pages, past } = lessonData(collection(...items.toReversed(), { ...pending, published: false }));
  const archives = pages.filter(page => !page.lesson);
  assert.equal(archives[0].latest.id, "lesson-00");
  assert.deepEqual(archives.map(page => page.items.length), [6, 6, 2]);
  assert.deepEqual(past.map(item => item.id), items.slice(1).map(item => item.id));
  assert.deepEqual(archives.flatMap(page => page.items), past);
  pages.filter(page => page.lesson).forEach(({ lesson, newer, older }, index) => {
    assert.equal(newer?.id, items[index - 1]?.id);
    assert.equal(older?.id, items[index + 1]?.id);
    const archive = archives.find(page => page.items.includes(lesson));
    assert.equal(lesson.back, index ? archive.path + "#lesson-" + lesson.id : "/sunday-school/");
  });
});

test("preview is opt-in and excluded from every Cloudflare branch and production", () => {
  const local = { SUNDAY_SCHOOL_PREVIEW: "1" };
  assert.equal(lessonPreviewAllowed({}), false);
  assert.equal(lessonPreviewAllowed(local), true);
  assert.equal(lessonPreviewAllowed({ ...local, NODE_ENV: "production" }), false);
  for (const CF_PAGES_BRANCH of ["main", "live", "codex/preview"]) {
    assert.equal(lessonPreviewAllowed({ ...local, CF_PAGES_BRANCH }), false);
  }
});

test("empty and first-lesson views omit controls with no destinations", () => {
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader("src/_includes"));
  env.addFilter("t", field => field.en);
  env.addFilter("sermonDate", date => date);
  const context = { L: { code: "en", prefix: "/en" }, s: lessonUi.en };
  const empty = env.render("sunday-school/archive.njk", { ...context, lessonPage: lessonData(collection()).pages[0] });
  assert.ok(empty.includes(lessonUi.en.empty));
  assert.doesNotMatch(empty, /<form|<nav|lesson-feature/);
  const lessonPage = lessonData(collection(pending)).pages[1];
  const first = env.render("sunday-school/detail.njk", { ...context, lessonPage, e: lessonPage.lesson });
  assert.match(first, /id="slides"/);
  assert.doesNotMatch(first, /<nav|id="recording"/);
});
