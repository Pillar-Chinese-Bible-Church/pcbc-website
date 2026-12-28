import test from "node:test";
import assert from "node:assert/strict";
import { assertRequiredContent } from "../scripts/validate-content.mjs";
import { readYaml } from "../lib/content.js";
import { weeklySchedule } from "../lib/gatherings.js";

test("required content rejects deleted fields, empty translations and malformed lists", () => {
  const homepage = readYaml("src/_data/homepage.yml");
  const site = readYaml("src/_data/site.yml");
  for (const value of [undefined, null, "Untranslated title", { zh: "标题", en: "  " }, {}]) {
    const changed = structuredClone(homepage);
    changed.hero.title = value;
    assert.throws(() => assertRequiredContent(changed, "homepage.yml"), /hero.title/);
  }
  delete site.email;
  assert.throws(() => assertRequiredContent(site, "site.yml"), /email/);
  homepage.week.gatherings = {};
  assert.throws(() => assertRequiredContent(homepage, "homepage.yml"), /expected a list/);
  const optional = readYaml("src/_data/homepage.yml");
  optional.week.intro = { zh: "", en: "" };
  assert.doesNotThrow(() => assertRequiredContent(optional, "homepage.yml"));
});

test("weekly gatherings validate weekdays and 24-hour start times", () => {
  const homepage = readYaml("src/_data/homepage.yml");
  const weekly = readYaml("src/_data/weekly.json");
  for (const [field, invalid] of [
    ["weekday", [undefined, "Friday"]],
    ["time", [undefined, "6:30", "24:00", "18:60", "18:30\n", { en: "6:30 PM" }]],
  ]) {
    for (const value of invalid) {
      const changed = structuredClone(homepage);
      changed.week.gatherings[0][field] = value;
      assert.throws(() => assertRequiredContent(changed, "homepage.yml"), new RegExp(`\\.${field}:`));
      const schedule = structuredClone(weekly);
      schedule.gatherings[0][field] = value;
      assert.throws(() => assertRequiredContent(schedule, "weekly.json"), new RegExp(`\\.${field}:`));
    }
  }
});

test("the weekly schedule sorts by day and time and preserves order within a shared time", () => {
  const late = { weekday: "fri", time: "20:00" };
  const first = { weekday: "fri", time: "18:30", name: "Young Adults Fellowship" };
  const second = { weekday: "fri", time: "18:30", name: "Berea Fellowship" };
  const monday = { weekday: "mon", time: "10:45" };
  const gatherings = [late, first, monday, second];
  const weekly = weeklySchedule(gatherings, "en");
  assert.deepEqual(weekly.map(day => day.label), ["Monday", "Friday"]);
  assert.deepEqual(weekly[1].slots, [
    { time: "18:30", label: "6:30 PM", gatherings: [first, second] },
    { time: "20:00", label: "8:00 PM", gatherings: [late] },
  ]);
  for (const locale of ["zh-Hans", "zh-Hant"]) {
    const friday = weeklySchedule(gatherings, locale)[1];
    assert.equal(friday.label, "星期五");
    assert.equal(friday.slots[0].label, "下午6:30");
  }
  assert.deepEqual(weeklySchedule([], "en"), []);
});
