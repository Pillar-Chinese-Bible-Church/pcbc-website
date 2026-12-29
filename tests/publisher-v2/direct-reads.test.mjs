import test from "node:test";
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { start } from "./fixture.mjs";
import { fixture, end } from "../rendering-pilot/fixture.mjs";
import { snapshot } from "../../google/workspace.mjs";
import { index } from "./index-fixture.mjs";

test("real public routes select only the requested native rows and fail closed on drift", async t => {
  const { content } = fixture();
  content.events.items = Array.from({ length: 5 }, (_, i) => ({ ...content.events.items[0], slug: "welcome-" + i }));
  const f = await start({ data: snapshot(content) });
  t.after(f.close);
  const root = index(f);
  const count = () => f.reads.splice(0).filter(p => /^(events|sundaySchoolLessons|sermons)\//.test(p));
  async function page(path) {
    const response = await f.read(path);
    assert.equal(response.status, 200, path);
    return parseHTML(await response.text()).document;
  }
  const shell = await page("/");
  assert(shell.querySelector("[data-event-pending]"));
  assert.equal(shell.querySelectorAll("[data-event-end]").length, 0);
  assert.deepEqual(count(), []);
  const home = await page("/?view=full");
  assert.equal(home.querySelectorAll(".event-card").length, 3);
  assert.equal(home.querySelector("[data-event-more]").getAttribute("href"), "/events/page/2/?view=full#events");
  assert.deepEqual(count().sort(), ["events/welcome-0","events/welcome-1","events/welcome-2"]);
  assert((await page("/events/page/2/")).querySelector("[data-event-pending]"));
  assert.deepEqual(count(), []);
  const next = await page("/events/page/2/?view=full");
  assert.equal(next.querySelectorAll(".event-card").length, 2);
  assert.equal(next.querySelector("[data-event-revision]").dataset.eventRevision,
    home.querySelector("[data-event-revision]").dataset.eventRevision);
  assert.deepEqual(count().sort(), ["events/welcome-3","events/welcome-4"]);
  assert.equal((await page("/zh-hant/events/?view=full")).querySelectorAll(".event-card").length, 3);
  count();
  const sermons = await page("/en/sermons/");
  assert(sermons.querySelector("[data-archive-pending]"));
  assert.deepEqual(count(), []);
  const full = await page("/en/sermons/?view=full");
  assert(!full.querySelector("[data-archive-pending]"));
  assert.equal(full.querySelectorAll(".sermon-row").length, 6);
  assert.equal(count().filter(p => p.startsWith("sermons/")).length, 7);
  assert((await page("/sunday-school/")).querySelector("[data-archive-pending]"));
  assert.deepEqual(count(), []);
  await page("/sunday-school/?view=full");
  assert.equal(count().filter(p => p.startsWith("sundaySchoolLessons/")).length, 7);
  const [deep, loaded] = await Promise.all([page("/en/sunday-school/page/2/"),page("/en/sunday-school/page/2/?view=full")]);
  assert(deep.querySelector("[data-archive-pending]"));
  assert(!loaded.querySelector("[data-archive-pending]"));
  assert.equal(count().length, 3);
  const shortcut = await f.read("/en/bulletin/");
  assert.equal(shortcut.status, 302);
  assert.equal(shortcut.headers.get("cache-control"), "no-store");
  const dated = shortcut.headers.get("location");
  assert.match(dated, /^\/en\/sermons\/\d{4}-\d\d-\d\d\/bulletin\/$/);
  assert.deepEqual(count(), []);
  await page(dated);
  assert.deepEqual(count(), ["sermons/" + dated.split("/")[3]]);
  for (const path of ["/sermons/search.json", "/sunday-school/search.json"]) {
    const reply = await f.read(path);
    assert.equal(reply.status, 200);
    assert((await reply.json()).length > 6);
    assert.deepEqual(count(), []);
  }
  const sermon = f.docs.get("sermons/" + dated.split("/")[3]);
  sermon.fields.published.booleanValue = false;
  assert.equal((await f.read(dated.slice(3))).status, 503);
  f.time.now = Date.parse(end) + 1;
  const empty = await page("/en/events/");
  assert(empty.querySelector("[data-event-listing]"));
  assert.equal(empty.querySelectorAll(".event-card").length, 0);
  assert.equal((await f.read("/events/welcome-0/")).status, 404);
  f.docs.get("websiteReadIndexes/" + root).fields.payload.stringValue += " ";
  f.set("website/active", f.docs.get("website/active").fields);
  assert.equal((await f.read("/")).status, 503);
});
