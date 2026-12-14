import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkPortalEvents } from "../scripts/check-portal-events.mjs";
import { readEvents } from "../lib/content.js";

const text = { zh: "活动", en: "Event" };
const event = {
  slug: "event", published: true, sample: false,
  title: text, summary: text, location: text, joining: text, details: text,
  start: "2026-01-01T10:00:00-08:00", end: "2026-01-01T11:00:00-08:00",
};
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), "pcbc-portal-events-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, "content"));
  fs.mkdirSync(join(root, "src/images"), { recursive: true });
  const file = join(root, "content/events.yml");
  const write = items => fs.writeFileSync(file, JSON.stringify({ version: 1, items }));
  return { root, file, write, check: () => checkPortalEvents(root) };
}

test("the required website check rejects a portal-incompatible collection before building", t => {
  const { root, write } = fixture(t);
  write([{ ...event, slug: "a".repeat(81) }]);
  const run = spawnSync(process.execPath, [resolve("scripts/check.mjs")], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /content\/events\.yml items\[0\].*\.slug: portal limit is 80/);
});

test("portal field limits accept the boundary and reject one extra UTF-16 code unit", t => {
  const { root, file, write, check } = fixture(t);
  const instant = (day, length) => `2026-01-0${day}T00:00:00.${"0".repeat(length - 21)}Z`;
  const image = length => "/images/" + "a".repeat(length - 12) + ".jpg";
  const link = length => "https://example.org/".padEnd(length, "a");
  const cases = [
    ["slug", 80, n => ({ slug: "a".repeat(n) })],
    ["address", 500, n => ({ address: "位".repeat(n) })],
    ["start", 40, n => ({ start: instant(1, n) })],
    ["end", 40, n => ({ end: instant(2, n) })],
    ["map_url", 2000, n => ({ map_url: link(n) })],
    ["registration_url", 2000, n => ({ registration_url: link(n) })],
    ["image", 200, n => ({ image: image(n), image_alt: text })],
  ];
  fs.writeFileSync(join(root, "src", image(200)), Buffer.from("ffd8ff", "hex"));
  for (const [key, limit, fields] of cases) {
    write([{ ...event, ...fields(limit) }]);
    assert.doesNotThrow(check, key);
    write([{ ...event, ...fields(limit + 1) }]);
    assert.doesNotThrow(() => readEvents(file), "shared schema alone accepts this record");
    assert.throws(check, new RegExp(key + ": portal limit is " + limit));
  }
});

test("all translations including optional alt text are checked even on drafts and samples", t => {
  const { check, write } = fixture(t);
  for (const field of ["title", "summary", "location", "joining", "details", "image_alt"]) {
    for (const language of ["zh", "en", "hant"]) {
      const copy = { ...text, [language]: "🎵".repeat(6000) };
      const entry = { ...event, slug: "second", published: false, sample: true, [field]: copy };
      write([event, entry]);
      assert.doesNotThrow(check);
      copy[language] += "a";
      write([event, entry]);
      assert.throws(check, error => error.message.includes(`items[1] (second).${field}.${language}: portal limit is 12000`));
    }
  }
});

test("ambiguous YAML scalars cannot change type when the portal loads an event", t => {
  const { file, check } = fixture(t);
  const yaml = `version: 1\nitems:\n  - address: 001\n` +
    Object.entries(event).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}\n`).join("");
  fs.writeFileSync(file, yaml);
  assert.equal(readEvents(file)[0].address, "001");
  assert.throws(check, /items\[0\].*interpret YAML differently/);
  fs.writeFileSync(file, yaml.replace("001", '"001"'));
  assert.equal(check()[0].address, "001");
});

test("portal collection cap counts UTF-8 bytes and permits an empty collection", t => {
  const { file, write, check } = fixture(t);
  write([]);
  assert.deepEqual(check(), []);
  const remaining = 8 * 1024 * 1024 - fs.statSync(file).size - 2;
  fs.appendFileSync(file, "\n#" + "字".repeat(Math.floor(remaining / 3)) + " ".repeat(remaining % 3));
  assert.deepEqual(check(), []);
  fs.appendFileSync(file, "a");
  assert.throws(check, /8 MiB/);
});

test("the portal must be able to load each referenced event image", t => {
  const { root, check, write } = fixture(t);
  write([{ ...event, image: "/images/poster.jpg", image_alt: text }]);
  const image = join(root, "src/images/poster.jpg");
  assert.throws(check, /missing or empty/);
  fs.writeFileSync(image, "not a photo");
  assert.throws(check, /JPEG, PNG or WebP/);
  for (const signature of ["ffd8ff", "89504e470d0a1a0a", "524946460000000057454250"]) {
    fs.writeFileSync(image, Buffer.from(signature, "hex"));
    assert.doesNotThrow(check);
  }
  fs.truncateSync(image, 5 * 1024 * 1024);
  assert.doesNotThrow(check);
  fs.truncateSync(image, 5 * 1024 * 1024 + 1);
  assert.throws(check, /5 MiB/);
});
